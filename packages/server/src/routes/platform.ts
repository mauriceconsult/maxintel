import { Hono } from "hono";
import { z } from "zod";
import { generateText, streamText } from "ai";
import {
  isSupportedChatModel,
  resolveChatModel,
  type ResolvedModel,
} from "../lib/models";
import { billingMiddleware, buildUpgradeResponse } from "../middleware/billing";
import type { PlatformVariables } from "../types/context";
import {
  SUPPORTED_CHAT_MODELS,
  type SupportedChatModelId,
} from "@maxintel/shared";
import { checkCreditsForClientId, deductCredits } from "../lib/credits";
import { authenticateClerkSessionRequest } from "../lib/auth";
import {
  ManagerApiError,
  ManagerUnavailableError,
  type CreditReservation,
} from "../lib/manager";
import {
  estimateChatCredits,
  finalizeChatCredits,
  reserveChatCredits,
  resolveChatBillingAccount,
  resolveChatTokenUsage,
} from "../lib/manager-chat-billing";
import { checkChatRateLimit } from "../lib/chat-rate-limit";
import { prepareStreamWithFailover } from "../lib/stream-failover";
import { MODEL_CREDIT_COST } from "../lib/pricing";
import { authenticateProductChatRequest, type ProductChatProduct } from "../lib/product-chat-auth";
import { acquireProductChatSlot } from "../lib/product-chat-rate-limit";
import {
  finalizeProductChatCredits,
  reserveProductChatCredits,
  resolveProductChatBillingAccount,
  resolveSettlement,
} from "../lib/product-chat-billing";

const PLATFORM_DEFAULT_MODEL = "gemini-2.5-flash-lite";
const DEFAULT_TOKENS = 2_048;
const GENERATE_TIMEOUT_MS = 60_000;
const CHAT_MAX_TOKENS = 4_096;
const CHAT_MAX_HISTORY = 40;
const CHAT_MAX_INPUT_CHARS = 100_000;
const CHAT_STREAM_TIMEOUT_MS = 540_000;
const encoder = new TextEncoder();

const platformChatSchema = z
  .object({
    conversationId: z.string().min(1).max(200),
    messageId: z.string().min(1).max(200),
    messages: z
      .array(
        z.object({
          role: z.enum(["user", "assistant"]),
          content: z.string().max(20_000),
        }),
      )
      .min(1)
      .max(CHAT_MAX_HISTORY),
    model: z
      .string()
      .refine(isSupportedChatModel, "Unsupported model")
      .optional(),
    maxOutputTokens: z
      .number()
      .int()
      .positive()
      .max(CHAT_MAX_TOKENS)
      .optional(),
  })
  .superRefine((body, context) => {
    const totalCharacters = body.messages.reduce(
      (total, message) => total + message.content.length,
      0,
    );
    if (totalCharacters > CHAT_MAX_INPUT_CHARS) {
      context.addIssue({
        code: "custom",
        message: "Chat history is too large",
        path: ["messages"],
      });
    }
    if (body.messages.at(-1)?.role !== "user") {
      context.addIssue({
        code: "custom",
        message: "The final message must be from the user",
        path: ["messages"],
      });
    }
  });

function getDefaultModel(): SupportedChatModelId {
  const configured = process.env.PLATFORM_DEFAULT_MODEL;
  return configured && isSupportedChatModel(configured)
    ? configured
    : PLATFORM_DEFAULT_MODEL;
}

function getFailoverModels(modelId: SupportedChatModelId): ResolvedModel[] {
  const selected = resolveChatModel(modelId);
  const seenProviders = new Set([selected.provider]);
  const alternatives: ResolvedModel[] = [selected];

  for (const model of SUPPORTED_CHAT_MODELS) {
    if (seenProviders.has(model.provider)) continue;
    seenProviders.add(model.provider);
    alternatives.push(resolveChatModel(model.id));
  }

  return alternatives;
}

function sseEvent(event: string, value: unknown): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);
}

export function managerErrorResponse(error: unknown) {
  if (
    error instanceof ManagerApiError &&
    error.code === "INSUFFICIENT_CREDIT"
  ) {
    return Response.json(
      {
        error: "Insufficient credits",
        code: "insufficient_credit",
        reason: "insufficient_credit",
      },
      { status: 402 },
    );
  }
  if (error instanceof ManagerUnavailableError) {
    return Response.json(
      { error: "Billing service is unavailable", code: "manager_unavailable" },
      { status: 503 },
    );
  }
  if (error instanceof ManagerApiError && error.status === 409) {
    return Response.json(
      { error: error.message, code: error.code ?? "reservation_conflict" },
      { status: 409 },
    );
  }
  console.error("[platform/chat] Manager reservation failed", error);
  return Response.json(
    { error: "Billing service is unavailable", code: "manager_unavailable" },
    { status: 503 },
  );
}

type ProductUsage = { inputTokens?: number; outputTokens?: number };
type StreamInput = {
  models: ResolvedModel[];
  messages: { role: "user" | "assistant"; content: string }[];
  maxOutputTokens: number;
  signal: AbortSignal;
  safeLogging?: boolean;
};
type StreamPreparation = {
  resolved: ResolvedModel;
  result: {
    totalUsage: Awaited<ReturnType<typeof streamText>>["totalUsage"];
    steps: PromiseLike<readonly { usage: ProductUsage }[]>;
  };
  iterator: AsyncIterator<string>;
  firstText: string;
};

async function prepareStream(input: StreamInput): Promise<StreamPreparation> {
  const prepared = await prepareStreamWithFailover(
    input.models,
    (resolved) => {
      const result = streamText({
        model: resolved.model,
        messages: input.messages,
        maxOutputTokens: input.maxOutputTokens,
        providerOptions: resolved.providerOptions,
        abortSignal: input.signal,
      });
      return { stream: result.textStream, value: result };
    },
    input.signal,
    (resolved, error) =>
      console.warn("[platform/chat] Provider failed before first token", {
        provider: resolved.provider,
        model: resolved.modelId,
        ...(input.safeLogging ? {} : { error }),
      }),
  );

  return {
    resolved: prepared.candidate,
    result: prepared.value,
    iterator: prepared.iterator,
    firstText: prepared.firstText,
  };
}

const generateSchema = z.object({
  prompt: z.string().min(1),
  type: z.string().optional(),
  model: z
    .string()
    .refine(isSupportedChatModel, "Unsupported model")
    .optional(),
  system: z.string().optional(),
  maxTokens: z.number().int().positive().max(8_192).optional(),
  requestId: z.string().optional(),
});

type ProductChatBody = {
  conversationId: string;
  messageId: string;
  messages: { role: "user" | "assistant"; content: string }[];
  model?: string;
  maxOutputTokens?: number;
};

export type ProductChatPreparation =
  | { kind: "error"; response: Response }
  | {
      kind: "ready";
      ownerUserId: string;
      productId: ProductChatProduct;
      body: ProductChatBody;
      modelId: SupportedChatModelId;
      models: ResolvedModel[];
      maxOutputTokens: number;
      estimatedInputTokens: number;
      estimatedCredits: number;
      releaseSlot: () => void;
    };

type PlatformChatAuthentication =
  | { kind: "error"; response: Response }
  | { kind: "clerk"; clerkUserId: string }
  | { kind: "product"; productId: ProductChatProduct };

export async function authenticatePlatformChatRequest(
  request: Request,
  authenticateSession: (request: Request) => Promise<{ userId: string } | null> =
    authenticateClerkSessionRequest,
): Promise<PlatformChatAuthentication> {
  const productAuth = authenticateProductChatRequest(request);
  if (productAuth.kind !== "none") {
    if (request.headers.has("authorization") || request.headers.has("cookie")) {
      try {
        if (await authenticateSession(request)) {
          return { kind: "error", response: Response.json(
            { error: "Product headers are not allowed with a Clerk session", code: "mixed_auth" },
            { status: 400 },
          ) };
        }
      } catch {
        return { kind: "error", response: Response.json(
          { error: "Authentication required", code: "invalid_product_auth" }, { status: 401 },
        ) };
      }
    }
    if (productAuth.kind === "invalid") {
      return { kind: "error", response: Response.json(
        { error: "Authentication required", code: "invalid_product_auth" }, { status: 401 },
      ) };
    }
    return { kind: "product", productId: productAuth.product };
  }

  let session: { userId: string } | null;
  try {
    session = await authenticateSession(request);
  } catch {
    return { kind: "error", response: Response.json(
      { error: "Authentication required", code: "signed_out" }, { status: 401 },
    ) };
  }
  if (!session) {
    return { kind: "error", response: Response.json(
      { error: "Authentication required", code: "signed_out" }, { status: 401 },
    ) };
  }
  if (request.headers.has("x-manager-user-id")) {
    return { kind: "error", response: Response.json(
      { error: "Manager user ID is not allowed with a Clerk session", code: "mixed_auth" },
      { status: 400 },
    ) };
  }
  return { kind: "clerk", clerkUserId: session.userId };
}

export async function prepareProductChatRequest(
  request: Request,
  productId: ProductChatProduct,
): Promise<ProductChatPreparation> {
  const ownerUserId = request.headers.get("x-manager-user-id");
  if (!ownerUserId || !z.string().uuid().safeParse(ownerUserId).success) {
    return { kind: "error", response: Response.json(
      { error: "A valid Manager user ID is required", code: "invalid_manager_user_id" },
      { status: 400 },
    ) };
  }
  const slot = acquireProductChatSlot(productId, ownerUserId);
  if (!slot.allowed) {
    return { kind: "error", response: Response.json(
      { error: "Too many chat requests", code: "rate_limited" },
      { status: 429, headers: { "Retry-After": String(slot.retryAfterSeconds) } },
    ) };
  }

  let keepSlot = false;
  try {
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return { kind: "error", response: Response.json(
        { error: "Request body must be valid JSON" }, { status: 400 },
      ) };
    }
    const parsed = platformChatSchema.safeParse(raw);
    if (!parsed.success) {
      return { kind: "error", response: Response.json({
        error: "Invalid request body",
        details: parsed.error.issues.map((issue) => ({
          path: issue.path.join("."), message: issue.message,
        })),
      }, { status: 400 }) };
    }

    const billing = await resolveProductChatBillingAccount(ownerUserId);
    if (!billing.ok) {
      return { kind: "error", response: Response.json(billing.body, { status: billing.status }) };
    }
    const body = parsed.data;
    const modelId = body.model && isSupportedChatModel(body.model) ? body.model : getDefaultModel();
    const maxOutputTokens = body.maxOutputTokens ?? DEFAULT_TOKENS;
    const models = getFailoverModels(modelId);
    const estimatedInputTokens = Math.ceil(body.messages.reduce(
      (total, message) => total + message.content.length, 0,
    ) / 3);
    const estimatedCredits = Math.max(1, Math.ceil((estimatedInputTokens + maxOutputTokens) / 1_000) *
      Math.max(...models.map((model) => MODEL_CREDIT_COST[model.modelId])));
    if (billing.balance < estimatedCredits) {
      return { kind: "error", response: Response.json({
        error: "Insufficient credits", code: "insufficient_credit", reason: "insufficient_credit",
        balance: billing.balance, required: estimatedCredits,
      }, { status: 402 }) };
    }

    keepSlot = true;
    return {
      kind: "ready", ownerUserId: billing.userId, productId, body, modelId, models,
      maxOutputTokens, estimatedInputTokens, estimatedCredits, releaseSlot: slot.release,
    };
  } finally {
    if (!keepSlot) slot.release();
  }
}

type ProductPreparedStream = {
  resolved: Pick<ResolvedModel, "modelId" | "provider">;
  result: {
    totalUsage: PromiseLike<ProductUsage>;
    steps: PromiseLike<readonly { usage: ProductUsage }[]>;
  };
  iterator: AsyncIterator<string>;
  firstText: string;
};
type ProductPrepareStream = (input: StreamInput) => Promise<ProductPreparedStream>;

function hasReportedUsage(usage: ProductUsage | undefined): usage is ProductUsage & { inputTokens: number; outputTokens: number } {
  return usage !== undefined && typeof usage.inputTokens === "number" &&
    typeof usage.outputTokens === "number";
}

async function availableUsage<T>(value: PromiseLike<T>, signal: AbortSignal, interrupted: boolean): Promise<T | undefined> {
  const promise = Promise.resolve(value);
  if (interrupted || signal.aborted) return Promise.race([promise, Promise.resolve(undefined)]);
  return new Promise<T | undefined>((resolve, reject) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (result) => { signal.removeEventListener("abort", onAbort); resolve(result); },
      (error) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
    if (signal.aborted) onAbort();
  });
}

export async function handleProductChatRequest(
  request: Request,
  preparation: Extract<ProductChatPreparation, { kind: "ready" }>,
  prepare: ProductPrepareStream = prepareStream,
): Promise<Response> {
  const { ownerUserId, productId, body, models, maxOutputTokens, estimatedInputTokens, estimatedCredits, releaseSlot } = preparation;
  const identity = { product: productId, ownerId: ownerUserId, conversationId: body.conversationId, messageId: body.messageId };
  let streamOwnsSlot = false;
  try {
    let reservation: CreditReservation;
    try {
      reservation = await reserveProductChatCredits({ ...identity, amount: estimatedCredits });
    } catch (error) {
      if (error instanceof ManagerApiError && error.code === "INSUFFICIENT_CREDIT") {
        return Response.json({ error: "Insufficient credits", code: "insufficient_credit", reason: "insufficient_credit" }, { status: 402 });
      }
      if (error instanceof ManagerApiError && error.status === 409) {
        return Response.json({ error: "Reservation conflict", code: "reservation_conflict" }, { status: 409 });
      }
      console.error("[product-chat] Manager reservation failed");
      return Response.json({ error: "Billing service is unavailable", code: "manager_unavailable" }, { status: 503 });
    }
    if (reservation.replayed !== false || reservation.status !== "reserved") {
      return Response.json({ error: "Reservation already exists", code: "reservation_conflict" }, { status: 409 });
    }

    const streamController = new AbortController();
    let disconnected = false;
    let abortFinalizer: (() => void) | undefined;
    const abortFromRequest = () => {
      disconnected = true;
      streamController.abort(request.signal.reason);
    };
    streamController.signal.addEventListener("abort", () => abortFinalizer?.(), { once: true });
    if (request.signal.aborted) abortFromRequest();
    else request.signal.addEventListener("abort", abortFromRequest, { once: true });
    const timeout = setTimeout(() => streamController.abort(new Error("Chat stream timed out")), CHAT_STREAM_TIMEOUT_MS);

    let active: ProductPreparedStream;
    try {
      active = await prepare({ models, messages: body.messages, maxOutputTokens, signal: streamController.signal, safeLogging: true });
    } catch {
      clearTimeout(timeout);
      request.signal.removeEventListener("abort", abortFromRequest);
      await finalizeProductChatCredits({
        ...identity, reservationId: reservation.reservationId,
        amount: 0, outputProduced: false, usageBasis: "estimated",
      });
      console.error("[product-chat] All providers failed before first token");
      return Response.json({ error: "All chat providers failed", code: "provider_error" }, { status: 502 });
    }

    let outputText = "";
    let interrupted = false;
    let finalizePromise: Promise<boolean> | undefined;
    const finalize = () => {
      if (finalizePromise) return finalizePromise;
      finalizePromise = Promise.resolve().then(async () => {
        try {
          let usage: ProductUsage | undefined;
          if (outputText.length > 0) {
            try {
              usage = await availableUsage(active.result.totalUsage, streamController.signal, interrupted);
            } catch {
              console.warn("[product-chat] Provider usage unavailable");
            }
            if (!hasReportedUsage(usage)) {
              try {
                const steps = await availableUsage(active.result.steps, streamController.signal, interrupted);
                if (steps && steps.length > 0) {
                  let stepInputTokens = 0;
                  let stepOutputTokens = 0;
                  let complete = true;
                  for (const step of steps) {
                    if (typeof step.usage.inputTokens !== "number" || typeof step.usage.outputTokens !== "number") {
                      complete = false;
                      break;
                    }
                    stepInputTokens += step.usage.inputTokens;
                    stepOutputTokens += step.usage.outputTokens;
                  }
                  if (complete) {
                    usage = {
                      inputTokens: typeof usage?.inputTokens === "number" ? usage.inputTokens : stepInputTokens,
                      outputTokens: typeof usage?.outputTokens === "number" ? usage.outputTokens : stepOutputTokens,
                    };
                  }
                }
              } catch {
                console.warn("[product-chat] Completed-step usage unavailable");
              }
            }
          }
          const settlement = resolveSettlement({
            ...identity, usage, outputText, estimatedInputTokens,
            modelId: active.resolved.modelId, reserved: reservation.amount,
          });
          if (outputText.length > 0 && settlement.basis === "estimated") {
            console.warn("[product-chat] Using estimated provider usage");
          }
          return await finalizeProductChatCredits({
            ...identity, reservationId: reservation.reservationId,
            amount: settlement.amount, outputProduced: outputText.length > 0, usageBasis: settlement.basis,
          });
        } finally {
          clearTimeout(timeout);
          request.signal.removeEventListener("abort", abortFromRequest);
          releaseSlot();
        }
      });
      return finalizePromise;
    };
    abortFinalizer = () => { void finalize().catch(() => console.error("[product-chat] Reservation finalization crashed")); };

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        void (async () => {
          try {
            if (streamController.signal.aborted) {
              await finalize();
              if (!disconnected) controller.enqueue(sseEvent("error", { error: "Chat stream aborted" }));
              controller.close();
              return;
            }
            controller.enqueue(sseEvent("start", {
              conversationId: body.conversationId, messageId: body.messageId,
              model: active.resolved.modelId, provider: active.resolved.provider,
            }));
            controller.enqueue(sseEvent("token", { delta: active.firstText }));
            outputText += active.firstText;
            for (;;) {
              const next = await active.iterator.next();
              if (next.done || streamController.signal.aborted) break;
              if (!next.value) continue;
              controller.enqueue(sseEvent("token", { delta: next.value }));
              outputText += next.value;
            }
            const finalized = await finalize();
            if (!disconnected) {
              controller.enqueue(finalized
                ? sseEvent("done", { model: active.resolved.modelId, provider: active.resolved.provider })
                : sseEvent("error", { error: "Billing finalization failed" }));
              controller.close();
            }
          } catch {
            interrupted = true;
            console.error("[product-chat] Stream failed");
            await finalize();
            if (!disconnected) {
              try {
                controller.enqueue(sseEvent("error", { error: "Chat stream failed" }));
                controller.close();
              } catch {
                console.warn("[product-chat] Client stream already closed");
              }
            }
          }
        })();
      },
      async cancel() {
        disconnected = true;
        streamController.abort(new Error("Client disconnected"));
        await finalize();
      },
    });
    streamOwnsSlot = true;
    return new Response(stream, { headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    } });
  } finally {
    if (!streamOwnsSlot) releaseSlot();
  }
}

export async function handleChatAccessRequest(
  request: Request,
  authenticateSession: (request: Request) => Promise<{ userId: string } | null> =
    authenticateClerkSessionRequest,
): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  if (request.headers.has("x-product-id") || request.headers.has("x-product-secret") ||
      request.headers.has("x-manager-user-id")) {
    return Response.json(
      { error: "Product and Manager headers are not allowed", code: "mixed_auth" },
      { status: 400, headers },
    );
  }
  if (request.body !== null) {
    return Response.json({ error: "Request body is not allowed" }, { status: 400, headers });
  }

  let session: { userId: string } | null;
  try {
    session = await authenticateSession(request);
  } catch {
    return Response.json({ error: "Authentication required", code: "signed_out" }, { status: 401, headers });
  }
  if (!session) {
    return Response.json({ error: "Authentication required", code: "signed_out" }, { status: 401, headers });
  }

  const rateLimit = checkChatRateLimit(session.userId);
  if (!rateLimit.allowed) {
    return Response.json({ error: "Too many chat requests", code: "rate_limited" }, {
      status: 429, headers: { ...headers, "Retry-After": String(rateLimit.retryAfterSeconds) },
    });
  }
  const billing = await resolveChatBillingAccount(session.userId);
  if (!billing.ok) return Response.json(billing.body, { status: billing.status, headers });
  return Response.json({ access: "ok" }, { status: 200, headers });
}

const app = new Hono<PlatformVariables>()
  .use("/generate", billingMiddleware)
  .use("/health", billingMiddleware)
  .get("/chat/access", (c) => handleChatAccessRequest(c.req.raw))
  .post("/chat", async (c) => {
    const chatAuth = await authenticatePlatformChatRequest(c.req.raw);
    if (chatAuth.kind === "error") return chatAuth.response;
    if (chatAuth.kind === "product") {
      const preparation = await prepareProductChatRequest(c.req.raw, chatAuth.productId);
      if (preparation.kind === "error") return preparation.response;
      return handleProductChatRequest(c.req.raw, preparation);
    }
    const clerkUserId = chatAuth.clerkUserId;

    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ error: "Request body must be valid JSON" }, 400);
    }
    const parsed = platformChatSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        {
          error: "Invalid request body",
          details: parsed.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        },
        400,
      );
    }

    const billing = await resolveChatBillingAccount(clerkUserId);
    if (!billing.ok) return c.json(billing.body, billing.status);

    const rateLimit = checkChatRateLimit(clerkUserId);
    if (!rateLimit.allowed) {
      c.header("Retry-After", String(rateLimit.retryAfterSeconds));
      return c.json(
        { error: "Too many chat requests", code: "rate_limited" },
        429,
      );
    }

    const body = parsed.data;
    const modelId = (body.model ?? getDefaultModel()) as SupportedChatModelId;
    const maxOutputTokens = body.maxOutputTokens ?? DEFAULT_TOKENS;
    const models = getFailoverModels(modelId);
    const totalCharacters = body.messages.reduce(
      (total, message) => total + message.content.length,
      0,
    );
    const estimatedInputTokens = Math.ceil(totalCharacters / 3);
    const maxModelCost = Math.max(
      ...models.map((model) => MODEL_CREDIT_COST[model.modelId]),
    );
    const estimatedCredits = Math.max(
      1,
      Math.ceil((estimatedInputTokens + maxOutputTokens) / 1_000) *
        maxModelCost,
    );

    if (billing.balance < estimatedCredits) {
      return c.json(
        {
          error: "Insufficient credits",
          code: "insufficient_credit",
          reason: "insufficient_credit",
          balance: billing.balance,
          required: estimatedCredits,
        },
        402,
      );
    }

    let reservation: CreditReservation;
    try {
      reservation = await reserveChatCredits({
        managerUserId: billing.userId,
        conversationId: body.conversationId,
        messageId: body.messageId,
        amount: estimatedCredits,
      });
    } catch (error) {
      return managerErrorResponse(error);
    }

    const streamController = new AbortController();
    let clientDisconnected = false;
    const abortFromRequest = () => {
      clientDisconnected = true;
      streamController.abort(c.req.raw.signal.reason);
    };
    if (c.req.raw.signal.aborted) abortFromRequest();
    else
      c.req.raw.signal.addEventListener("abort", abortFromRequest, {
        once: true,
      });
    const timeout = setTimeout(
      () => streamController.abort(new Error("Chat stream timed out")),
      CHAT_STREAM_TIMEOUT_MS,
    );

    let active: Awaited<ReturnType<typeof prepareStream>>;
    try {
      active = await prepareStream({
        models,
        messages: body.messages,
        maxOutputTokens,
        signal: streamController.signal,
      });
    } catch (error) {
      clearTimeout(timeout);
      c.req.raw.signal.removeEventListener("abort", abortFromRequest);
      await finalizeChatCredits({
        managerUserId: billing.userId,
        reservationId: reservation.reservationId,
        conversationId: body.conversationId,
        messageId: body.messageId,
        modelId,
        inputTokens: 0,
        outputTokens: 0,
        metadata: { outcome: "provider_failure" },
      });
      console.error(
        "[platform/chat] All providers failed before first token",
        error,
      );
      return c.json(
        { error: "All chat providers failed", code: "provider_error" },
        502,
      );
    }

    let outputText = active.firstText;

    let finalizePromise: Promise<void> | null = null;
    const finalize = () => {
      if (finalizePromise) return finalizePromise;
      finalizePromise = (async () => {
        clearTimeout(timeout);
        c.req.raw.signal.removeEventListener("abort", abortFromRequest);
        let usage: Awaited<typeof active.result.totalUsage> | null = null;
        try {
          usage = await active.result.totalUsage;
        } catch {
          usage = null;
        }
        const tokenUsage = resolveChatTokenUsage({ usage, outputText, estimatedInputTokens });
        await finalizeChatCredits({
          managerUserId: billing.userId,
          reservationId: reservation.reservationId,
          conversationId: body.conversationId,
          messageId: body.messageId,
          modelId: active.resolved.modelId,
          ...tokenUsage,
          metadata: {
            model: active.resolved.modelId,
            provider: active.resolved.provider,
            outcome: streamController.signal.aborted ? "aborted" : "finished",
          },
        });
      })();
      return finalizePromise;
    };

    return new Response(
      new ReadableStream<Uint8Array>({
        async start(controller) {
          try {
            controller.enqueue(
              sseEvent("start", {
                conversationId: body.conversationId,
                messageId: body.messageId,
                model: active.resolved.modelId,
                provider: active.resolved.provider,
              }),
            );
            controller.enqueue(sseEvent("token", { delta: active.firstText }));

            for (;;) {
              const next = await active.iterator.next();
              if (next.done) break;
              if (!next.value) continue;
              outputText += next.value;
              controller.enqueue(sseEvent("token", { delta: next.value }));
            }

            await finalize();
            controller.enqueue(
              sseEvent("done", {
                model: active.resolved.modelId,
                provider: active.resolved.provider,
              }),
            );
            controller.close();
          } catch (error) {
            await finalize();
            if (!clientDisconnected) {
              console.error(
                "[platform/chat] Stream failed after first token",
                error,
              );
              try {
                controller.enqueue(
                  sseEvent("error", { error: "Chat stream failed" }),
                );
                controller.close();
              } catch {
                // The client may have closed the stream while the provider failed.
              }
            }
          }
        },
        async cancel() {
          clientDisconnected = true;
          streamController.abort(new Error("Client disconnected"));
          await finalize();
        },
      }),
      {
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        },
      },
    );
  })

  .post("/generate", async (c) => {
    // Client is already resolved and zero-balance checked by middleware
    const client = c.get("client");

    const raw = await c.req.text().catch(() => "");
    if (!raw.trim()) return c.json({ error: "Request body is empty" }, 400);

    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return c.json({ error: "Request body must be valid JSON" }, 400);
    }

    const parsed = generateSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: "Invalid request body",
          details: parsed.error.issues.map((i) => ({
            path: i.path.join("."),
            message: i.message,
          })),
        },
        400,
      );
    }

    const {
      prompt,
      type,
      system,
      maxTokens = DEFAULT_TOKENS,
      requestId,
    } = parsed.data;

    const envDefault = process.env.PLATFORM_DEFAULT_MODEL;
    const modelId = (parsed.data.model ??
      (envDefault && isSupportedChatModel(envDefault)
        ? envDefault
        : PLATFORM_DEFAULT_MODEL)) as SupportedChatModelId;

    // ── Model-specific credit check (middleware can't do this — needs modelId) ─
    const creditCheck = await checkCreditsForClientId(
      client.id,
      modelId,
      maxTokens,
    );

    if (!creditCheck.ok && creditCheck.reason !== "inactive_client") {
      // Return structured upgrade nudge — calling app renders the top-up modal
      return c.json(
        buildUpgradeResponse(
          client,
          creditCheck.balance,
          creditCheck.required,
          modelId,
        ),
        402,
      );
    }

    const resolved = resolveChatModel(modelId);
    const requestKey = requestId ?? crypto.randomUUID();
    const startMs = Date.now();

    try {
      const result = await generateText({
        model: resolved.model,
        system: system ?? "You are a helpful assistant.",
        messages: [{ role: "user", content: prompt }],
        maxOutputTokens: maxTokens,
        abortSignal: AbortSignal.timeout(GENERATE_TIMEOUT_MS),
      });

      const durationMs = Date.now() - startMs;
      const promptTokens = result.usage.inputTokens ?? 0;
      const completionTokens = result.usage.outputTokens ?? 0;

      const { creditsUsed, balanceAfter } = await deductCredits({
        clientId: client.id,
        requestId: requestKey,
        model: modelId,
        provider: resolved.provider,
        promptTokens,
        completionTokens,
        generationType: type,
        durationMs,
      });

      return c.json({
        output: result.text,
        provider: resolved.provider,
        model: modelId,
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
        creditsUsed,
        creditsRemaining: balanceAfter,
        // Low-balance warning — calling app can show a top-up reminder proactively
        ...(balanceAfter < 100 && {
          warning: {
            code: "LOW_BALANCE",
            balance: balanceAfter,
            message: `Only ${balanceAfter} credits remaining`,
            topUpUrl: "/billing/topup",
          },
        }),
      });
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        return c.json({ error: "Generation timed out" }, 504);
      }
      console.error("[platform/generate]", err);
      return c.json({ error: "Generation failed" }, 500);
    }
  })

  .get("/health", (c) => {
    const client = c.get("client");
    return c.json({
      ok: true,
      service: "maxintel-platform",
      client: client.name,
      creditBalance: client.creditBalance,
      defaultModel:
        process.env.PLATFORM_DEFAULT_MODEL ?? PLATFORM_DEFAULT_MODEL,
    });
  });

export default app;
