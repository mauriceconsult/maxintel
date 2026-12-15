import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import {
  convertToModelMessages,
  streamText,
  validateUIMessages,
  type InferUITools,
  type LanguageModelUsage,
  type UIMessage,
} from "ai";

import { db } from "@maxintel/database";
import type { Prisma } from "@maxintel/database";

import {
  getToolContracts,
  modeSchema,
  type ModeType,
  type ToolContracts,
} from "@maxintel/shared";

import { buildSystemPrompt } from "../system-prompt";
import { isSupportedChatModel, resolveChatModel } from "../lib/models";
import type { AuthenticatedEnv } from "../middleware/require-auth";
import {
  estimateChatCredits,
  finalizeChatCredits,
  reserveChatCredits,
  resolveChatBillingAccount,
} from "../lib/manager-chat-billing";
import { ManagerApiError, ManagerUnavailableError } from "../lib/manager";
import { checkChatRateLimit } from "../lib/chat-rate-limit";

const MAX_CHAT_HISTORY = 40;
const MAX_CHAT_INPUT_CHARS = 100_000;
const CHAT_OUTPUT_TOKENS = 2_048;

type ChatMessageMetaData = {
  mode?: ModeType;
  model?: string;
  durationMs?: number;
  usage?: LanguageModelUsage;
};

type MaxintelUIMessage = UIMessage<
  ChatMessageMetaData,
  never,
  InferUITools<ToolContracts>
>;

const submitSchema = z.object({
  id: z.string().min(1),

  messages: z
    .array(
      z.custom<MaxintelUIMessage>((value) => {
        return (
          value != null &&
          typeof value === "object" &&
          "id" in value &&
          "parts" in value
        );
      }),
    )
    .min(1)
    .max(MAX_CHAT_HISTORY),

  messageId: z.string().min(1).max(200).optional(),

  mode: modeSchema,

  model: z.string().refine(isSupportedChatModel, "Unsupported model"),
});

const submitValidator = zValidator("json", submitSchema, (result, c) => {
  if (!result.success) {
    return c.json(
      {
        error: "Invalid request body",
        details: result.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      },
      400,
    );
  }
});

function hasPendingToolCalls(message: MaxintelUIMessage): boolean {
  return message.parts.some((part) => {
    if (part.type === "dynamic-tool" || part.type.startsWith("tool-")) {
      const state = (part as { state?: string }).state;

      return state !== "output-available" && state !== "output-error";
    }

    return false;
  });
}

const app = new Hono<AuthenticatedEnv>().post(
  "/",
  submitValidator,
  async (c) => {
    const userId = c.get("userId");
    const { id, messages, mode, model, messageId } = c.req.valid("json");

    // ── Session ownership ────────────────────────────────────────────────────

    const session = await db.session.findUnique({
      where: {
        id,
        userId,
      },
    });

    if (!session) {
      return c.json({ error: "Session not found" }, 404);
    }

    // ── Resolve model ────────────────────────────────────────────────────────

    const resolvedModel = resolveChatModel(model);

    // ── Prepare messages ─────────────────────────────────────────────────────

    const startTime = Date.now();

    const tools = getToolContracts(mode);

    const previousMessages = Array.isArray(session.messages)
      ? (session.messages as unknown as MaxintelUIMessage[])
      : [];

    const mergedMessages = [...previousMessages.slice(-(MAX_CHAT_HISTORY - 2))];

    for (const message of messages) {
      const incomingMessage = {
        ...message,
        metadata: {
          ...message.metadata,
          mode,
          model,
        },
      } satisfies MaxintelUIMessage;

      const existingMessageIndex = mergedMessages.findIndex(
        (existing) => existing.id === incomingMessage.id,
      );

      if (existingMessageIndex === -1) {
        mergedMessages.push(incomingMessage);
      } else {
        mergedMessages[existingMessageIndex] = incomingMessage;
      }
    }

    const nextMessages = await validateUIMessages<MaxintelUIMessage>({
      messages: mergedMessages.slice(-MAX_CHAT_HISTORY),
      tools,
    });

    const modelMessages = await convertToModelMessages(nextMessages, { tools });

    const serializedInputLength = JSON.stringify(modelMessages).length;
    if (serializedInputLength > MAX_CHAT_INPUT_CHARS) {
      return c.json({ error: "Chat history is too large" }, 413);
    }
    const estimatedInputTokens = Math.ceil(serializedInputLength / 3);

    const billing = await resolveChatBillingAccount(userId);
    if (!billing.ok) return c.json(billing.body, billing.status);

    const rateLimit = checkChatRateLimit(userId);
    if (!rateLimit.allowed) {
      c.header("Retry-After", String(rateLimit.retryAfterSeconds));
      return c.json(
        { error: "Too many chat requests", code: "rate_limited" },
        429,
      );
    }

    const requestMessageId =
      messageId ??
      messages.findLast((message) => message.role === "user")?.id ??
      messages.at(-1)!.id;
    const estimatedCredits = estimateChatCredits(
      estimatedInputTokens + CHAT_OUTPUT_TOKENS,
      resolvedModel.modelId,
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

    let reservation;
    try {
      reservation = await reserveChatCredits({
        managerUserId: billing.userId,
        conversationId: id,
        messageId: requestMessageId,
        amount: estimatedCredits,
      });
    } catch (error) {
      if (
        error instanceof ManagerApiError &&
        error.code === "INSUFFICIENT_CREDIT"
      ) {
        return c.json(
          {
            error: "Insufficient credits",
            code: "insufficient_credit",
            reason: "insufficient_credit",
          },
          402,
        );
      }
      if (error instanceof ManagerUnavailableError) {
        return c.json(
          {
            error: "Billing service is unavailable",
            code: "manager_unavailable",
          },
          503,
        );
      }
      console.error("[chat] Manager reservation failed", error);
      return c.json(
        {
          error: "Billing service is unavailable",
          code: "manager_unavailable",
        },
        503,
      );
    }

    // ── Generate ─────────────────────────────────────────────────────────────

    let completedUsage: LanguageModelUsage | null = null;

    const result = streamText({
      model: resolvedModel.model,
      system: buildSystemPrompt({ mode }),
      messages: modelMessages,
      tools,
      providerOptions: resolvedModel.providerOptions,
      maxOutputTokens: CHAT_OUTPUT_TOKENS,

      onFinish(event) {
        completedUsage = event.totalUsage;
      },
    });

    // ── Return UI stream ─────────────────────────────────────────────────────

    return result.toUIMessageStreamResponse<MaxintelUIMessage>({
      originalMessages: nextMessages,

      messageMetadata({ part }) {
        if (part.type === "start") {
          return {
            mode,
            model,
          };
        }

        if (part.type !== "finish") {
          return undefined;
        }

        return {
          mode,
          model,
          durationMs: Date.now() - startTime,
          ...(completedUsage ? { usage: completedUsage } : {}),
        };
      },

      async onFinish(event) {
        const responseText = event.responseMessage.parts.reduce(
          (text, part) => (part.type === "text" ? text + part.text : text),
          "",
        );
        const promptTokens =
          completedUsage?.inputTokens ?? estimatedInputTokens;
        const completionTokens = Math.max(
          completedUsage?.outputTokens ?? 0,
          responseText ? Math.max(1, Math.ceil(responseText.length / 3)) : 0,
        );

        await finalizeChatCredits({
          managerUserId: billing.userId,
          reservationId: reservation.reservationId,
          conversationId: id,
          messageId: requestMessageId,
          modelId: resolvedModel.modelId,
          inputTokens: promptTokens,
          outputTokens: completionTokens,
          metadata: {
            model: resolvedModel.modelId,
            provider: resolvedModel.provider,
            outcome: event.isAborted ? "aborted" : "finished",
          },
        });

        if (event.isAborted) return;
        if (hasPendingToolCalls(event.responseMessage)) return;

        // ── Persist conversation ────────────────────────────────────────────

        await db.session.update({
          where: {
            id,
            userId,
          },
          data: {
            messages: event.messages as unknown as Prisma.InputJsonValue,
          },
        });
      },

      onError(error) {
        return error instanceof Error ? error.message : String(error);
      },
    });
  },
);

export default app;
