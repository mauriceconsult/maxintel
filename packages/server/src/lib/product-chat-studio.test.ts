import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { authenticateProductChatRequest } from "./product-chat-auth";
import { acquireProductChatSlot } from "./product-chat-rate-limit";
import { mockFetch } from "./test-fetch";
import {
  authenticatePlatformChatRequest,
  prepareProductChatRequest,
} from "../routes/platform";

const originalMaxnovate = process.env.MAXNOVATE_PRODUCT_CHAT_SECRET;
const originalStudio = process.env.STUDIO_PRODUCT_CHAT_SECRET;
const originalManagerUrl = process.env.MANAGER_URL;
const originalManagerSecret = process.env.MANAGER_INTERNAL_SECRET;
const originalFetch = globalThis.fetch;
const maxnovateSecret = "synthetic-maxnovate-product-secret";
const studioSecret = "synthetic-studio-product-secret";

function restore(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function request(headers: Record<string, string>) {
  return new Request("https://example.test/chat", { headers });
}

afterEach(() => {
  restore("MAXNOVATE_PRODUCT_CHAT_SECRET", originalMaxnovate);
  restore("STUDIO_PRODUCT_CHAT_SECRET", originalStudio);
  restore("MANAGER_URL", originalManagerUrl);
  restore("MANAGER_INTERNAL_SECRET", originalManagerSecret);
  globalThis.fetch = originalFetch;
});

describe("Studio product chat registration", () => {
  it("accepts each product's own secret and rejects cross-product secrets", () => {
    process.env.MAXNOVATE_PRODUCT_CHAT_SECRET = maxnovateSecret;
    process.env.STUDIO_PRODUCT_CHAT_SECRET = studioSecret;
    for (const [product, secret] of [
      ["maxnovate", maxnovateSecret],
      ["studio", studioSecret],
    ] as const) {
      expect(authenticateProductChatRequest(request({
        "x-product-id": product, "x-product-secret": secret,
      }))).toEqual({ kind: "authenticated", product });
    }
    for (const [product, secret] of [
      ["maxnovate", studioSecret],
      ["studio", maxnovateSecret],
    ] as const) {
      expect(authenticateProductChatRequest(request({
        "x-product-id": product, "x-product-secret": secret,
      }))).toEqual({ kind: "invalid" });
    }
  });

  it("returns identical 401 responses for missing, unknown, and incorrect product credentials without logging", async () => {
    process.env.MAXNOVATE_PRODUCT_CHAT_SECRET = maxnovateSecret;
    process.env.STUDIO_PRODUCT_CHAT_SECRET = studioSecret;
    const spies = [
      spyOn(console, "log").mockImplementation(() => {}),
      spyOn(console, "info").mockImplementation(() => {}),
      spyOn(console, "warn").mockImplementation(() => {}),
      spyOn(console, "error").mockImplementation(() => {}),
      spyOn(console, "debug").mockImplementation(() => {}),
    ];
    try {
      const cases: Record<string, string>[] = [
        { "x-product-id": "studio", "x-product-secret": maxnovateSecret },
        { "x-product-id": "maxnovate", "x-product-secret": studioSecret },
        { "x-product-id": "studio" },
        { "x-product-id": "studio", "x-product-secret": "" },
        { "x-product-secret": studioSecret },
        { "x-product-id": "unknown", "x-product-secret": studioSecret },
      ];
      for (const headers of cases) {
        const result = await authenticatePlatformChatRequest(request(headers), async () => null);
        expect(result.kind).toBe("error");
        if (result.kind !== "error") throw new Error("Expected invalid product auth");
        expect(result.response.status).toBe(401);
        expect(await result.response.json()).toEqual({
          error: "Authentication required", code: "invalid_product_auth",
        });
      }
      delete process.env.STUDIO_PRODUCT_CHAT_SECRET;
      const missingConfig = await authenticatePlatformChatRequest(request({
        "x-product-id": "studio", "x-product-secret": studioSecret,
      }), async () => null);
      expect(missingConfig.kind).toBe("error");
      if (missingConfig.kind !== "error") throw new Error("Expected invalid product auth");
      expect(missingConfig.response.status).toBe(401);
      expect(await missingConfig.response.json()).toEqual({
        error: "Authentication required", code: "invalid_product_auth",
      });
      for (const spy of spies) {
        expect(JSON.stringify(spy.mock.calls)).not.toContain(maxnovateSecret);
        expect(JSON.stringify(spy.mock.calls)).not.toContain(studioSecret);
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("propagates Studio identity through product authentication and billing preparation", async () => {
    process.env.STUDIO_PRODUCT_CHAT_SECRET = studioSecret;
    process.env.MANAGER_URL = "https://manager.example";
    process.env.MANAGER_INTERNAL_SECRET = "synthetic-manager-secret";
    const owner = crypto.randomUUID();
    globalThis.fetch = mockFetch(async () => Response.json({
      userId: owner, subscriptionActive: true, balance: 10000,
    }));
    const headers = {
      "x-product-id": "studio",
      "x-product-secret": studioSecret,
      "x-manager-user-id": owner,
      "content-type": "application/json",
    };
    const auth = await authenticatePlatformChatRequest(request(headers), async () => null);
    expect(auth).toEqual({ kind: "product", productId: "studio" });
    if (auth.kind !== "product") throw new Error("Expected product authentication");
    const prepared = await prepareProductChatRequest(new Request("https://example.test/chat", {
      method: "POST",
      headers,
      body: JSON.stringify({
        conversationId: "conversation", messageId: "message",
        messages: [{ role: "user", content: "hello" }],
      }),
    }), auth.productId);
    expect(prepared.kind).toBe("ready");
    if (prepared.kind !== "ready") throw new Error("Expected prepared request");
    try {
      expect(prepared.productId).toBe("studio");
      expect(prepared.ownerUserId).toBe(owner);
    } finally {
      prepared.releaseSlot();
    }
  });

  it("keeps per-minute request buckets independent by product and owner", () => {
    const owner = crypto.randomUUID();
    const otherOwner = crypto.randomUUID();
    for (let i = 0; i < 60; i++) {
      const slot = acquireProductChatSlot("studio", owner, 100_000);
      if (!slot.allowed) throw new Error("Studio bucket exhausted early");
      slot.release();
    }
    expect(acquireProductChatSlot("studio", owner, 100_000).allowed).toBe(false);
    for (const [product, userId] of [
      ["maxnovate", owner],
      ["studio", otherOwner],
    ]) {
      const slot = acquireProductChatSlot(product!, userId!, 100_000);
      expect(slot.allowed).toBe(true);
      if (slot.allowed) slot.release();
    }
  });
});
