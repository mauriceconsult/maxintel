import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as Sentry from "@sentry/node";
import { finalizeProductChatCredits } from "./product-chat-billing";

const originalFetch = globalThis.fetch;
const originalManagerUrl = process.env.MANAGER_URL;
const originalManagerSecret = process.env.MANAGER_INTERNAL_SECRET;
let restoreConsole = () => {};

afterEach(async () => {
  restoreConsole();
  restoreConsole = () => {};
  globalThis.fetch = originalFetch;
  if (originalManagerUrl === undefined) delete process.env.MANAGER_URL;
  else process.env.MANAGER_URL = originalManagerUrl;
  if (originalManagerSecret === undefined) delete process.env.MANAGER_INTERNAL_SECRET;
  else process.env.MANAGER_INTERNAL_SECRET = originalManagerSecret;
  await Sentry.close();
});

const input = {
  product: "maxnovate",
  ownerId: "a4c4131e-b0c1-4f90-bd7f-4f642a0ed0f0",
  conversationId: "conversation-private",
  messageId: "message-private",
  reservationId: "reservation-1",
  amount: 3,
  outputProduced: true,
  usageBasis: "estimated",
} satisfies Parameters<typeof finalizeProductChatCredits>[0];

function configure(implementation: (...args: Parameters<typeof fetch>) => Promise<Response>) {
  process.env.MANAGER_URL = "https://manager.example";
  process.env.MANAGER_INTERNAL_SECRET = "secret-for-test";
  globalThis.fetch = Object.assign(implementation, { preconnect: () => {} });
}

function parseKey(body: unknown): string {
  if (typeof body !== "string") throw new Error("Missing Manager request body");
  const parsed: unknown = JSON.parse(body);
  if (!parsed || typeof parsed !== "object" || !("idempotencyKey" in parsed) || typeof parsed.idempotencyKey !== "string") {
    throw new Error("Missing idempotency key");
  }
  return parsed.idempotencyKey;
}

describe("product chat finalization", () => {
  for (const action of ["settle", "release"]) {
    it("retries " + action + " with the same key and stops after success", async () => {
      const requests: { url: string; key: string; body: string }[] = [];
      configure(async (url, init) => {
        if (typeof init?.body !== "string") throw new Error("Missing request body");
        requests.push({ url: String(url), key: parseKey(init.body), body: init.body });
        if (requests.length === 1) throw new Error("network unavailable");
        return requests.length === 2
          ? Response.json({ error: "unavailable" }, { status: 503 })
          : Response.json({ reservationId: input.reservationId });
      });
      expect(await finalizeProductChatCredits({ ...input, outputProduced: action === "settle" })).toBe(true);
      expect(requests).toHaveLength(3);
      expect(requests.every((item) => item.url.endsWith("/" + action))).toBe(true);
      expect(new Set(requests.map((item) => item.key)).size).toBe(1);
      if (action === "settle") {
        const lastRequest = requests[2];
        if (!lastRequest) throw new Error("Missing last request");
        expect(JSON.parse(lastRequest.body)).toMatchObject({
          actualAmount: 3, meta: { product: "maxnovate", usage_basis: "estimated" },
        });
      }
    });

    it("reports failed " + action + " without leaking secrets or switching actions", async () => {
      const requests: { url: string; key: string }[] = [];
      configure(async (url, init) => {
        requests.push({ url: String(url), key: parseKey(init?.body) });
        return Response.json({ error: "unavailable" }, { status: 503 });
      });
      const logs = [
        spyOn(console, "log").mockImplementation(() => {}),
        spyOn(console, "info").mockImplementation(() => {}),
        spyOn(console, "warn").mockImplementation(() => {}),
        spyOn(console, "error").mockImplementation(() => {}),
        spyOn(console, "debug").mockImplementation(() => {}),
      ];
      restoreConsole = () => { for (const log of logs) log.mockRestore(); };
      const envelopes: unknown[] = [];
      Sentry.init({
        dsn: "https://public@example.invalid/1",
        transport: () => ({
          send: async (envelope) => { envelopes.push(envelope); return { statusCode: 200 }; },
          flush: async () => true,
        }),
      });
      await Sentry.withScope(async (scope) => {
        scope.setExtra("x-product-secret", "secret-for-test");
        expect(await finalizeProductChatCredits({ ...input, outputProduced: action === "settle" })).toBe(false);
      });
      expect(requests).toHaveLength(3);
      expect(requests.every((item) => item.url.endsWith("/" + action))).toBe(true);
      expect(new Set(requests.map((item) => item.key)).size).toBe(1);
      expect(logs[3]).toHaveBeenCalledWith("[product-chat] Reservation finalization failed", expect.objectContaining({
        reservationId: input.reservationId, ownerId: input.ownerId, product: "maxnovate", action,
        amount: action === "settle" ? 3 : 0, usage_basis: "estimated",
      }));
      expect(await Sentry.flush(2_000)).toBe(true);
      const captured = JSON.stringify(envelopes);
      expect(captured).toContain("Product chat reservation finalization failed");
      for (const secret of ["secret-for-test", "conversation-private", "message-private"]) {
        expect(captured).not.toContain(secret);
        for (const log of logs) expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
      }
    });
  }
});
