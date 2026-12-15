import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { ManagerApiError } from "./manager";
import {
  makeChatIdempotencyKey,
  reserveChatCredits,
  resolveChatBillingAccount,
  finalizeChatCredits,
} from "./manager-chat-billing";

const originalFetch = globalThis.fetch;
const originalManagerUrl = process.env.MANAGER_URL;
const originalManagerSecret = process.env.MANAGER_INTERNAL_SECRET;

function configureManager() {
  process.env.MANAGER_URL = "https://manager.example";
  process.env.MANAGER_INTERNAL_SECRET = "test-secret";
}

function reservationResponse(overrides: Record<string, unknown> = {}) {
  return Response.json(
    {
      reservationId: "reservation-1",
      amount: 8,
      status: "reserved",
      expiresAt: "2026-12-15T00:10:00.000Z",
      balance: 10,
      availableBalance: 2,
      replayed: false,
      ...overrides,
    },
    { status: 201 },
  );
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalManagerUrl === undefined) delete process.env.MANAGER_URL;
  else process.env.MANAGER_URL = originalManagerUrl;
  if (originalManagerSecret === undefined)
    delete process.env.MANAGER_INTERNAL_SECRET;
  else process.env.MANAGER_INTERNAL_SECRET = originalManagerSecret;
});

describe("Manager chat billing", () => {
  it("maps inactive subscriptions, unlinked identities, and Manager outages", async () => {
    configureManager();
    let response: Response = Response.json({
      userId: "manager-user",
      subscriptionActive: false,
      balance: 100,
    });
    globalThis.fetch = (async () => response) as unknown as typeof fetch;

    await expect(
      resolveChatBillingAccount("clerk-user"),
    ).resolves.toMatchObject({
      ok: false,
      status: 402,
      body: { code: "billing_required", reason: "billing_required" },
    });

    response = Response.json({ error: "Identity not linked" }, { status: 404 });
    await expect(
      resolveChatBillingAccount("clerk-user"),
    ).resolves.toMatchObject({
      ok: false,
      status: 402,
      body: { code: "not_linked", reason: "not_linked" },
    });

    response = Response.json({ error: "Unavailable" }, { status: 503 });
    await expect(
      resolveChatBillingAccount("clerk-user"),
    ).resolves.toMatchObject({
      ok: false,
      status: 503,
      body: { code: "manager_unavailable" },
    });
  });

  it("allows only one simultaneous reservation when the balance is low", async () => {
    configureManager();
    let availableBalance = 8;
    globalThis.fetch = (async (
      _input: Request | string | URL,
      init?: RequestInit,
    ) => {
      const request = JSON.parse(String(init?.body)) as {
        idempotencyKey: string;
        amount: number;
      };
      if (request.amount > availableBalance) {
        return Response.json(
          { error: "Insufficient credit", code: "INSUFFICIENT_CREDIT" },
          { status: 402 },
        );
      }
      availableBalance -= request.amount;
      return reservationResponse({
        reservationId: request.idempotencyKey,
        amount: request.amount,
        balance: availableBalance,
        availableBalance,
      });
    }) as unknown as typeof fetch;

    const outcomes = await Promise.allSettled([
      reserveChatCredits({
        managerUserId: "manager-user",
        conversationId: "conversation",
        messageId: "message-a",
        amount: 6,
      }),
      reserveChatCredits({
        managerUserId: "manager-user",
        conversationId: "conversation",
        messageId: "message-b",
        amount: 6,
      }),
    ]);

    expect(
      outcomes.filter((outcome) => outcome.status === "fulfilled"),
    ).toHaveLength(1);
    const rejected = outcomes.find((outcome) => outcome.status === "rejected");
    expect(rejected).toMatchObject({
      status: "rejected",
      reason: expect.objectContaining({
        status: 402,
        code: "INSUFFICIENT_CREDIT",
      }),
    });
    expect(availableBalance).toBe(2);
  });

  it("retries a reservation with the same idempotency key without another debit", async () => {
    configureManager();
    let balance = 20;
    const requests: { key: string; amount: number }[] = [];
    let savedPayload: Record<string, unknown> | null = null;
    globalThis.fetch = (async (
      _input: Request | string | URL,
      init?: RequestInit,
    ) => {
      const request = JSON.parse(String(init?.body)) as {
        idempotencyKey: string;
        amount: number;
      };
      requests.push({ key: request.idempotencyKey, amount: request.amount });
      if (savedPayload) {
        return Response.json(
          { ...savedPayload, replayed: true },
          { status: 200 },
        );
      }
      balance -= request.amount;
      savedPayload = {
        reservationId: request.idempotencyKey,
        amount: request.amount,
        status: "reserved",
        expiresAt: "2026-12-15T00:10:00.000Z",
        balance,
        availableBalance: balance,
        replayed: false,
      };
      return Response.json(savedPayload, { status: 201 });
    }) as unknown as typeof fetch;

    const input = {
      managerUserId: "manager-user",
      conversationId: "conversation",
      messageId: "message",
      amount: 5,
    };
    await reserveChatCredits(input);
    await reserveChatCredits(input);

    expect(requests[0]?.key).toBe(requests[1]?.key);
    expect(balance).toBe(15);
  });

  it("settles partial output on abort and releases when no output was produced", async () => {
    configureManager();
    const requests: { url: string; body: Record<string, unknown> }[] = [];
    globalThis.fetch = (async (
      input: Request | string | URL,
      init?: RequestInit,
    ) => {
      requests.push({
        url: String(input),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return Response.json({ reservationId: "reservation-1", replayed: false });
    }) as unknown as typeof fetch;

    const base = {
      managerUserId: "manager-user",
      reservationId: "reservation-1",
      conversationId: "conversation",
      messageId: "aborted-message",
      modelId: "gemini-2.5-flash-lite" as const,
      inputTokens: 10,
    };
    await finalizeChatCredits({ ...base, outputTokens: 5 });
    await finalizeChatCredits({
      ...base,
      messageId: "empty-message",
      outputTokens: 0,
    });

    expect(requests[0]?.url.endsWith("/settle")).toBe(true);
    expect(requests[0]?.body).toMatchObject({ actualAmount: 1 });
    expect(requests[0]?.body.idempotencyKey).toBe(
      makeChatIdempotencyKey("conversation", "aborted-message", "settle"),
    );
    expect(requests[1]?.url.endsWith("/release")).toBe(true);
    expect(requests[1]?.body.idempotencyKey).toBe(
      makeChatIdempotencyKey("conversation", "empty-message", "release"),
    );
  });

  it("logs an expired settlement for reconciliation without throwing", async () => {
    configureManager();
    globalThis.fetch = (async () =>
      Response.json(
        { error: "Reservation expired", code: "RESERVATION_EXPIRED" },
        { status: 409 },
      )) as unknown as typeof fetch;
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});

    await expect(
      finalizeChatCredits({
        managerUserId: "manager-user",
        reservationId: "reservation-1",
        conversationId: "conversation",
        messageId: "message",
        modelId: "gemini-2.5-flash-lite",
        inputTokens: 1,
        outputTokens: 1,
      }),
    ).resolves.toBeUndefined();

    expect(errorSpy).toHaveBeenCalledWith(
      "[manager-billing] expired reservation needs reconciliation",
      expect.any(Object),
    );
    errorSpy.mockRestore();
  });
});
