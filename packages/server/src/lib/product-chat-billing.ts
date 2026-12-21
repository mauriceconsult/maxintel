import { createHash } from "node:crypto";
import * as Sentry from "@sentry/node";
import type { SupportedChatModelId } from "@maxintel/shared";
import {
  ManagerApiError,
  ManagerUnavailableError,
  releaseManagerCredits,
  reserveManagerCredits,
  resolveManagerUserIdentity,
  settleManagerCredits,
} from "./manager";
import { calculateCreditsUsed } from "./pricing";
import { resolveChatTokenUsage } from "./manager-chat-billing";
import type { ProductChatProduct } from "./product-chat-auth";

export type ProductUsageBasis = "reported" | "estimated";

type ProductRequest = {
  product: ProductChatProduct;
  ownerId: string;
  conversationId: string;
  messageId: string;
};

export async function resolveProductChatBillingAccount(ownerId: string): Promise<
  | { ok: true; userId: string; balance: number }
  | { ok: false; status: 402 | 404 | 503; body: { error: string; code: string; reason?: string } }
> {
  try {
    const identity = await resolveManagerUserIdentity(ownerId);
    if (!identity.subscriptionActive) {
      return { ok: false, status: 402, body: {
        error: "An active Maxintel subscription is required",
        code: "billing_required",
        reason: "billing_required",
      } };
    }
    return { ok: true, userId: identity.userId, balance: identity.balance };
  } catch (error) {
    if (error instanceof ManagerApiError && error.status === 404 && error.code === "USER_NOT_FOUND") {
      return { ok: false, status: 404, body: { error: "User not found", code: "user_not_found" } };
    }
    if (!(error instanceof ManagerUnavailableError)) {
      console.error("[product-chat] Unexpected Manager identity failure");
    }
    return { ok: false, status: 503, body: {
      error: "Billing service is unavailable", code: "manager_unavailable",
    } };
  }
}

export function resolveSettlement(input: {
  usage?: { inputTokens?: number; outputTokens?: number };
  outputText: string;
  estimatedInputTokens: number;
  modelId: SupportedChatModelId;
  reserved: number;
  product: ProductChatProduct;
  ownerId: string;
}): { amount: number; basis: ProductUsageBasis } {
  const basis: ProductUsageBasis = typeof input.usage?.inputTokens === "number" &&
    typeof input.usage.outputTokens === "number" ? "reported" : "estimated";
  if (input.outputText.length === 0) return { amount: 0, basis };
  const tokens = resolveChatTokenUsage(input);
  const computedAmount = calculateCreditsUsed(tokens.inputTokens + tokens.outputTokens, input.modelId);
  if (computedAmount > input.reserved) {
    console.warn("[product-chat] Settlement capped", {
      product: input.product,
      ownerId: input.ownerId,
      computedAmount,
      reservedAmount: input.reserved,
    });
    return { amount: input.reserved, basis };
  }
  return { amount: computedAmount, basis };
}

function productIdempotencyKey(input: ProductRequest, action: "reserve" | "settle" | "release") {
  const value = JSON.stringify([input.product, input.ownerId, input.conversationId, input.messageId, action]);
  return "mxp-" + createHash("sha256").update(value).digest("hex");
}

export async function reserveProductChatCredits(input: ProductRequest & { amount: number }) {
  return reserveManagerCredits(input.ownerId, {
    idempotencyKey: productIdempotencyKey(input, "reserve"),
    amount: input.amount,
    expiresInSeconds: 600,
  });
}

type FinalizationFailure = {
  reservationId: string;
  product: ProductChatProduct;
  ownerId: string;
  action: "settle" | "release";
  amount: number;
  usage_basis: ProductUsageBasis;
};

function reportFinalizationFailure(details: FinalizationFailure) {
  console.error("[product-chat] Reservation finalization failed", details);
  Sentry.withIsolationScope((isolationScope) => {
    isolationScope.clear();
    Sentry.withScope((scope) => {
      scope.clear();
      scope.addEventProcessor((event) => ({
        event_id: event.event_id,
        timestamp: event.timestamp,
        message: "Product chat reservation finalization failed",
        level: "error",
        extra: details,
      }));
      Sentry.captureMessage("Product chat reservation finalization failed", "error");
    });
  });
}

export async function finalizeProductChatCredits(input: ProductRequest & {
  reservationId: string;
  amount: number;
  outputProduced: boolean;
  usageBasis: ProductUsageBasis;
}): Promise<boolean> {
  const action = input.outputProduced ? "settle" : "release";
  const amount = input.outputProduced ? input.amount : 0;
  const key = productIdempotencyKey(input, action);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (action === "settle") {
        await settleManagerCredits(input.ownerId, input.reservationId, {
          idempotencyKey: key,
          actualAmount: amount,
          meta: { product: input.product, usage_basis: input.usageBasis },
        });
      } else {
        await releaseManagerCredits(input.ownerId, input.reservationId, key);
      }
      return true;
    } catch (error) {
      if (error instanceof ManagerUnavailableError && error.retryable && attempt < 2) {
        await new Promise<void>((resolve) => setTimeout(resolve, 100 * 2 ** attempt));
        continue;
      }
      reportFinalizationFailure({
        reservationId: input.reservationId,
        product: input.product,
        ownerId: input.ownerId,
        action,
        amount,
        usage_basis: input.usageBasis,
      });
      return false;
    }
  }
  return false;
}
