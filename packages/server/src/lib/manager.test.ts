import { afterEach, describe, expect, it } from "bun:test";
import {
  ManagerUnavailableError,
  releaseManagerCredits,
  reserveManagerCredits,
  resolveManagerIdentity,
  settleManagerCredits,
} from "./manager";

const originalFetch = globalThis.fetch;
const originalManagerUrl = process.env.MANAGER_URL;
const originalManagerSecret = process.env.MANAGER_INTERNAL_SECRET;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalManagerUrl === undefined) delete process.env.MANAGER_URL;
  else process.env.MANAGER_URL = originalManagerUrl;
  if (originalManagerSecret === undefined)
    delete process.env.MANAGER_INTERNAL_SECRET;
  else process.env.MANAGER_INTERNAL_SECRET = originalManagerSecret;
});

describe("Manager client", () => {
  it("sends identity and reservation operations with the internal key", async () => {
    process.env.MANAGER_URL = "https://manager.example/";
    process.env.MANAGER_INTERNAL_SECRET = "server-only-test-secret";

    const requests: { url: string; init?: RequestInit }[] = [];
    globalThis.fetch = (async (input, init) => {
      requests.push({ url: String(input), init });
      return Response.json({
        userId: "manager-user",
        subscriptionActive: true,
        balance: 50,
        reservationId: "reservation-1",
        amount: 12,
        status: "reserved",
        expiresAt: "2026-12-15T00:10:00.000Z",
        availableBalance: 38,
        replayed: false,
        actualAmount: 3,
      });
    }) as typeof fetch;

    await resolveManagerIdentity("clerk-subject");
    await reserveManagerCredits("manager-user", {
      idempotencyKey: "reserve-key",
      amount: 12,
      expiresInSeconds: 600,
    });

    expect(requests[0]?.url).toBe(
      "https://manager.example/api/identities/resolve",
    );
    expect(requests[0]?.init?.headers).toEqual({
      "content-type": "application/json",
      "x-api-key": "server-only-test-secret",
    });
    expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({
      clerkUserId: "clerk-subject",
    });
    expect(requests[1]?.url).toBe(
      "https://manager.example/api/apps/maxintel/users/manager-user/credits/reservations",
    );
    expect(JSON.parse(String(requests[1]?.init?.body))).toEqual({
      idempotencyKey: "reserve-key",
      amount: 12,
      expiresInSeconds: 600,
    });
  });

  it("uses the required settle and release endpoints", async () => {
    process.env.MANAGER_URL = "https://manager.example";
    process.env.MANAGER_INTERNAL_SECRET = "secret";
    const requests: { url: string; body: unknown }[] = [];
    globalThis.fetch = (async (input, init) => {
      requests.push({
        url: String(input),
        body: JSON.parse(String(init?.body)),
      });
      return Response.json({ reservationId: "reservation/1", replayed: true });
    }) as typeof fetch;

    await settleManagerCredits("manager/user", "reservation/1", {
      idempotencyKey: "settle-key",
      actualAmount: 0,
      meta: { model: "test-model" },
    });
    await releaseManagerCredits("manager/user", "reservation/1", "release-key");

    expect(requests.map(({ url }) => url)).toEqual([
      "https://manager.example/api/apps/maxintel/users/manager%2Fuser/credits/reservations/reservation%2F1/settle",
      "https://manager.example/api/apps/maxintel/users/manager%2Fuser/credits/reservations/reservation%2F1/release",
    ]);
    expect(requests[0]?.body).toEqual({
      idempotencyKey: "settle-key",
      actualAmount: 0,
      meta: { model: "test-model" },
    });
    expect(requests[1]?.body).toEqual({ idempotencyKey: "release-key" });
  });

  it("fails closed for missing configuration and invalid Manager credentials", async () => {
    delete process.env.MANAGER_URL;
    process.env.MANAGER_INTERNAL_SECRET = "secret";
    await expect(resolveManagerIdentity("subject")).rejects.toBeInstanceOf(
      ManagerUnavailableError,
    );

    process.env.MANAGER_URL = "https://manager.example";
    globalThis.fetch = (async () =>
      Response.json(
        { error: "Unauthorized" },
        { status: 401 },
      )) as unknown as typeof fetch;
    await expect(resolveManagerIdentity("subject")).rejects.toBeInstanceOf(
      ManagerUnavailableError,
    );
  });

  it("preserves domain error codes", async () => {
    process.env.MANAGER_URL = "https://manager.example";
    process.env.MANAGER_INTERNAL_SECRET = "secret";
    globalThis.fetch = (async () =>
      Response.json(
        { error: "Insufficient credit", code: "INSUFFICIENT_CREDIT" },
        { status: 402 },
      )) as unknown as typeof fetch;

    await expect(
      reserveManagerCredits("manager-user", {
        idempotencyKey: "reserve-key",
        amount: 1,
        expiresInSeconds: 600,
      }),
    ).rejects.toMatchObject({
      status: 402,
      code: "INSUFFICIENT_CREDIT",
    });
  });
});
