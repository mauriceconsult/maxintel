export type ManagerIdentity = {
  userId: string;
  subscriptionActive: boolean;
  balance: number;
};

export type CreditReservation = {
  reservationId: string;
  amount: number;
  status: string;
  expiresAt: string;
  balance: number;
  availableBalance: number;
  replayed: boolean;
};

export type CreditSettlement = {
  reservationId: string;
  actualAmount: number;
  balance: number;
  replayed: boolean;
};

export class ManagerUnavailableError extends Error {
  constructor(message = "Manager is unavailable", readonly retryable = false) {
    super(message);
    this.name = "ManagerUnavailableError";
  }
}

export class ManagerApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ManagerApiError";
  }
}

async function managerRequest<T>(path: string, body: unknown): Promise<T> {
  const baseUrl = process.env.MANAGER_URL?.trim().replace(/\/+$/, "");
  const secret = process.env.MANAGER_INTERNAL_SECRET;

  if (!baseUrl || !secret) {
    throw new ManagerUnavailableError("Manager configuration is missing");
  }

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/api${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": secret,
      },
      body: JSON.stringify(body),
    });
  } catch {
    throw new ManagerUnavailableError("Manager is unavailable", true);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new ManagerUnavailableError("Manager returned an invalid response", response.status >= 500);
  }

  if (response.status === 401 || response.status >= 500) {
    throw new ManagerUnavailableError("Manager is unavailable", response.status >= 500);
  }

  if (!response.ok) {
    const error = payload as { error?: unknown; code?: unknown };
    throw new ManagerApiError(
      typeof error.error === "string" ? error.error : "Manager request failed",
      response.status,
      typeof error.code === "string" ? error.code : undefined,
    );
  }

  return payload as T;
}

export function resolveManagerIdentity(
  clerkUserId: string,
): Promise<ManagerIdentity> {
  return managerRequest<ManagerIdentity>("/identities/resolve", {
    clerkUserId,
  });
}

export async function resolveManagerUserIdentity(
  userId: string,
): Promise<ManagerIdentity> {
  const baseUrl = process.env.MANAGER_URL?.trim().replace(/\/+$/, "");
  const secret = process.env.MANAGER_INTERNAL_SECRET;
  if (!baseUrl || !secret) {
    throw new ManagerUnavailableError("Manager configuration is missing");
  }

  let response: Response;
  try {
    response = await fetch(
      baseUrl + "/api/apps/maxintel/users/" + encodeURIComponent(userId) + "/identity",
      { method: "GET", headers: { "x-api-key": secret } },
    );
  } catch {
    throw new ManagerUnavailableError();
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new ManagerUnavailableError("Manager returned an invalid response");
  }
  if (response.status === 404 && typeof payload === "object" && payload !== null &&
      "code" in payload && payload.code === "USER_NOT_FOUND") {
    throw new ManagerApiError("User not found", 404, "USER_NOT_FOUND");
  }
  if (response.status !== 200 || typeof payload !== "object" || payload === null ||
      !("userId" in payload) || payload.userId !== userId ||
      !("subscriptionActive" in payload) || typeof payload.subscriptionActive !== "boolean" ||
      !("balance" in payload) || typeof payload.balance !== "number" ||
      !Number.isFinite(payload.balance)) {
    throw new ManagerUnavailableError("Manager returned an invalid response");
  }
  return {
    userId,
    subscriptionActive: payload.subscriptionActive,
    balance: payload.balance,
  };
}

export function reserveManagerCredits(
  userId: string,
  input: { idempotencyKey: string; amount: number; expiresInSeconds: number },
): Promise<CreditReservation> {
  return managerRequest<CreditReservation>(
    `/apps/maxintel/users/${encodeURIComponent(userId)}/credits/reservations`,
    input,
  );
}

export function settleManagerCredits(
  userId: string,
  reservationId: string,
  input: { idempotencyKey: string; actualAmount: number; meta?: unknown },
): Promise<CreditSettlement> {
  return managerRequest<CreditSettlement>(
    `/apps/maxintel/users/${encodeURIComponent(userId)}/credits/reservations/${encodeURIComponent(reservationId)}/settle`,
    input,
  );
}

export function releaseManagerCredits(
  userId: string,
  reservationId: string,
  idempotencyKey: string,
): Promise<{
  reservationId: string;
  status: string;
  balance: number;
  replayed: boolean;
}> {
  return managerRequest(
    `/apps/maxintel/users/${encodeURIComponent(userId)}/credits/reservations/${encodeURIComponent(reservationId)}/release`,
    { idempotencyKey },
  );
}
