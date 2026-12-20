import { createHash } from "node:crypto";
import type { SupportedChatModelId } from "@maxintel/shared";
import { calculateCreditsUsed } from "./pricing";
import {
  ManagerApiError,
  ManagerUnavailableError,
  releaseManagerCredits,
  resolveManagerIdentity,
  reserveManagerCredits,
  settleManagerCredits,
} from "./manager";

export type ChatAccessResult =
  | { ok: true; userId: string; balance: number }
  | {
      ok: false;
      status: 402 | 503;
      body: { error: string; code: string; reason?: string };
    };

export async function resolveChatBillingAccount(
  clerkUserId: string,
): Promise<ChatAccessResult> {
  try {
    const identity = await resolveManagerIdentity(clerkUserId);
    if (!identity.subscriptionActive) {
      return {
        ok: false,
        status: 402,
        body: {
          error: "An active Maxintel subscription is required",
          code: "billing_required",
          reason: "billing_required",
        },
      };
    }
    return { ok: true, userId: identity.userId, balance: identity.balance };
  } catch (error) {
    if (error instanceof ManagerApiError && error.status === 404) {
      return {
        ok: false,
        status: 402,
        body: {
          error: "Link your Maxintel account to continue",
          code: "not_linked",
          reason: "not_linked",
        },
      };
    }
    if (error instanceof ManagerUnavailableError) {
      return {
        ok: false,
        status: 503,
        body: {
          error: "Billing service is unavailable",
          code: "manager_unavailable",
        },
      };
    }
    console.error("[manager-billing] identity resolution failed", error);
    return {
      ok: false,
      status: 503,
      body: {
        error: "Billing service is unavailable",
        code: "manager_unavailable",
      },
    };
  }
}

export function makeChatIdempotencyKey(
  conversationId: string,
  messageId: string,
  step: "reserve" | "settle" | "release",
): string {
  const digest = createHash("sha256")
    .update(`${conversationId}\0${messageId}\0${step}`)
    .digest("hex");
  return `mx-${digest}`;
}

export function resolveChatTokenUsage(input: {
  usage?: { inputTokens?: number; outputTokens?: number } | null;
  outputText: string;
  estimatedInputTokens: number;
}): { inputTokens: number; outputTokens: number } {
  const reportedOutput = input.usage?.outputTokens;
  return {
    inputTokens: input.usage?.inputTokens ?? input.estimatedInputTokens,
    outputTokens: Math.max(
      reportedOutput === undefined ? 0 : reportedOutput,
      input.outputText.length > 0
        ? Math.max(1, Math.ceil(input.outputText.length / 3))
        : 0,
    ),
  };
}

export function estimateChatCredits(
  estimatedTokens: number,
  modelId: SupportedChatModelId,
): number {
  return Math.max(1, calculateCreditsUsed(estimatedTokens, modelId));
}

export async function reserveChatCredits(input: {
  managerUserId: string;
  conversationId: string;
  messageId: string;
  amount: number;
}) {
  return reserveManagerCredits(input.managerUserId, {
    idempotencyKey: makeChatIdempotencyKey(
      input.conversationId,
      input.messageId,
      "reserve",
    ),
    amount: input.amount,
    expiresInSeconds: 600,
  });
}

export async function finalizeChatCredits(input: {
  managerUserId: string;
  reservationId: string;
  conversationId: string;
  messageId: string;
  modelId: SupportedChatModelId;
  inputTokens: number;
  outputTokens: number;
  metadata?: Record<string, unknown>;
}) {
  const common = {
    managerUserId: input.managerUserId,
    reservationId: input.reservationId,
  };

  try {
    if (input.outputTokens <= 0) {
      await releaseManagerCredits(
        common.managerUserId,
        common.reservationId,
        makeChatIdempotencyKey(
          input.conversationId,
          input.messageId,
          "release",
        ),
      );
      return;
    }

    const actualAmount = calculateCreditsUsed(
      input.inputTokens + input.outputTokens,
      input.modelId,
    );
    await settleManagerCredits(common.managerUserId, common.reservationId, {
      idempotencyKey: makeChatIdempotencyKey(
        input.conversationId,
        input.messageId,
        "settle",
      ),
      actualAmount,
      meta: input.metadata,
    });
  } catch (error) {
    if (
      error instanceof ManagerApiError &&
      error.code === "RESERVATION_EXPIRED"
    ) {
      console.error(
        "[manager-billing] expired reservation needs reconciliation",
        {
          managerUserId: input.managerUserId,
          reservationId: input.reservationId,
          conversationId: input.conversationId,
          messageId: input.messageId,
        },
      );
      return;
    }
    console.error("[manager-billing] failed to finalize chat credits", {
      error,
      managerUserId: input.managerUserId,
      reservationId: input.reservationId,
      conversationId: input.conversationId,
      messageId: input.messageId,
    });
  }
}
