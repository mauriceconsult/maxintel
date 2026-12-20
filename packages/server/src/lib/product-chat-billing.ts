import {
  ManagerApiError,
  ManagerUnavailableError,
  resolveManagerUserIdentity,
} from "./manager";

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
