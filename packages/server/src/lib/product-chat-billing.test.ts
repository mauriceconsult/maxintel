import { afterEach, describe, expect, it } from "bun:test";
import { acquireProductChatSlot } from "./product-chat-rate-limit";
import app, { authenticatePlatformChatRequest, prepareProductChatRequest } from "../routes/platform";

const originalFetch = globalThis.fetch;
const originalManagerUrl = process.env.MANAGER_URL;
const originalManagerSecret = process.env.MANAGER_INTERNAL_SECRET;
const originalProductSecret = process.env.MAXNOVATE_PRODUCT_CHAT_SECRET;

function restoreEnv(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  restoreEnv("MANAGER_URL", originalManagerUrl);
  restoreEnv("MANAGER_INTERNAL_SECRET", originalManagerSecret);
  restoreEnv("MAXNOVATE_PRODUCT_CHAT_SECRET", originalProductSecret);
});

const body = {
  conversationId: "conversation-1",
  messageId: "message-1",
  messages: [{ role: "user", content: "hello" }],
  model: "gemini-2.5-flash-lite",
  maxOutputTokens: 10,
};

function configureManager(reply: () => Response) {
  process.env.MANAGER_URL = "https://manager.example";
  process.env.MANAGER_INTERNAL_SECRET = "manager-test-secret";
  process.env.MAXNOVATE_PRODUCT_CHAT_SECRET = "product-test-secret";
  const calls: { url: string; method: string | undefined }[] = [];
  const implementation = async (...args: Parameters<typeof fetch>): Promise<Response> => {
    calls.push({ url: String(args[0]), method: args[1]?.method });
    return reply();
  };
  globalThis.fetch = Object.assign(implementation, { preconnect: () => {} });
  return calls;
}

function productHeaders(ownerUserId: string): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-product-id": "maxnovate",
    "x-product-secret": "product-test-secret",
    "x-manager-user-id": ownerUserId,
  };
}

function productRequest(ownerUserId: string, requestBody = JSON.stringify(body)) {
  return new Request("https://example.test/chat", {
    method: "POST", headers: productHeaders(ownerUserId), body: requestBody,
  });
}

async function postProduct(ownerUserId: string, requestBody = JSON.stringify(body)) {
  return app.request("/chat", {
    method: "POST", headers: productHeaders(ownerUserId), body: requestBody,
  });
}

describe("product chat preparation", () => {
  it("returns identical 401 bodies without falling back to Clerk", async () => {
    const calls = configureManager(() => { throw new Error("Unexpected Manager call"); });
    const cases: Record<string, string>[] = [
      { "x-product-id": "unknown", "x-product-secret": "product-test-secret" },
      { "x-product-id": "maxnovate" },
      { "x-product-id": "maxnovate", "x-product-secret": "wrong" },
      { "x-product-id": "maxnovate", "x-product-secret": "" },
      { "x-product-secret": "product-test-secret" },
    ];
    let sessionCalls = 0;
    for (const headers of cases) {
      const request = new Request("https://example.test/chat", { headers });
      const auth = await authenticatePlatformChatRequest(request, async () => {
        sessionCalls += 1;
        return { userId: "clerk-user" };
      });
      expect(auth.kind).toBe("error");
      if (auth.kind !== "error") throw new Error("Expected invalid product auth");
      expect(auth.response.status).toBe(401);
      expect(await auth.response.json()).toEqual({ error: "Authentication required", code: "invalid_product_auth" });
      const response = await app.request("/chat", { method: "POST", headers });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "Authentication required", code: "invalid_product_auth" });
    }
    expect(sessionCalls).toBe(0);
    expect(calls).toEqual([]);
  });

  it("rejects owner and product headers on Clerk sessions", async () => {
    configureManager(() => { throw new Error("Unexpected Manager call"); });
    const headers: Record<string, string>[] = [
      { authorization: "Bearer session", "x-manager-user-id": crypto.randomUUID() },
      { authorization: "Bearer session", "x-product-id": "maxnovate", "x-product-secret": "product-test-secret" },
      { authorization: "Bearer session", "x-product-id": "maxnovate", "x-product-secret": "wrong" },
    ];
    for (const item of headers) {
      const auth = await authenticatePlatformChatRequest(
        new Request("https://example.test/chat", { headers: item }), async () => ({ userId: "clerk-user" }),
      );
      expect(auth.kind).toBe("error");
      if (auth.kind !== "error") throw new Error("Expected mixed auth rejection");
      expect(auth.response.status).toBe(400);
      expect(await auth.response.json()).toEqual({
        error: item["x-manager-user-id"]
          ? "Manager user ID is not allowed with a Clerk session"
          : "Product headers are not allowed with a Clerk session",
        code: "mixed_auth",
      });
    }
    const clerk = await authenticatePlatformChatRequest(
      new Request("https://example.test/chat", { headers: { authorization: "Bearer session" } }),
      async () => ({ userId: "clerk-user" }),
    );
    expect(clerk).toEqual({ kind: "clerk", clerkUserId: "clerk-user" });
  });

  it("validates the owner UUID before contacting Manager", async () => {
    const calls = configureManager(() => { throw new Error("Unexpected Manager call"); });
    for (const owner of ["", "not-a-uuid", "a4c4131e-b0c1-4f90-bd7f-4f642a0ed0f0-extra"]) {
      const response = await postProduct(owner);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: "A valid Manager user ID is required", code: "invalid_manager_user_id",
      });
    }
    expect(calls).toEqual([]);
  });

  it("returns exact billing errors and releases slots on every failure", async () => {
    const cases = [
      {
        manager: (owner: string) => Response.json({ userId: owner, subscriptionActive: false, balance: 0 }),
        status: 402,
        expected: { error: "An active Maxintel subscription is required", code: "billing_required", reason: "billing_required" },
      },
      {
        manager: (owner: string) => Response.json({ userId: owner, subscriptionActive: true, balance: 0 }),
        status: 402,
        expected: { error: "Insufficient credits", code: "insufficient_credit", reason: "insufficient_credit", balance: 0, required: 70 },
      },
      {
        manager: (_owner: string) => Response.json({ code: "USER_NOT_FOUND" }, { status: 404 }),
        status: 404,
        expected: { error: "User not found", code: "user_not_found" },
      },
      {
        manager: (_owner: string) => Response.json({ error: "not found" }, { status: 404 }),
        status: 503,
        expected: { error: "Billing service is unavailable", code: "manager_unavailable" },
      },
      {
        manager: (_owner: string) => Response.json({ error: "unavailable" }, { status: 503 }),
        status: 503,
        expected: { error: "Billing service is unavailable", code: "manager_unavailable" },
      },
      {
        manager: (_owner: string) => Response.json({ userId: crypto.randomUUID(), subscriptionActive: true, balance: 1000 }),
        status: 503,
        expected: { error: "Billing service is unavailable", code: "manager_unavailable" },
      },
    ];
    for (const item of cases) {
      const owner = crypto.randomUUID();
      const calls = configureManager(() => item.manager(owner));
      for (let attempt = 0; attempt < 4; attempt++) {
        const response = await postProduct(owner);
        expect(response.status).toBe(item.status);
        expect(await response.json()).toEqual(item.expected);
      }
      expect(calls).toHaveLength(4);
      expect(calls.every((call) => call.method === "GET" && call.url.endsWith("/identity"))).toBe(true);
    }
  });

  it("releases slots after invalid bodies and does not call Manager", async () => {
    const calls = configureManager(() => { throw new Error("Unexpected Manager call"); });
    for (const invalidBody of ["{", JSON.stringify({})]) {
      const owner = crypto.randomUUID();
      for (let attempt = 0; attempt < 4; attempt++) {
        const response = await postProduct(owner, invalidBody);
        expect(response.status).toBe(400);
        const result = await response.json();
        if (invalidBody === "{") expect(result).toEqual({ error: "Request body must be valid JSON" });
        else expect(result).toMatchObject({ error: "Invalid request body" });
      }
    }
    expect(calls).toEqual([]);
  });

  it("retains the slot on success and returns no reservation", async () => {
    const owner = crypto.randomUUID();
    const calls = configureManager(() => Response.json({ userId: owner, subscriptionActive: true, balance: 1000 }));
    const result = await prepareProductChatRequest(productRequest(owner), "maxnovate");
    expect(result.kind).toBe("ready");
    if (result.kind !== "ready") throw new Error("Expected product preparation to succeed");
    const extraSlots = Array.from({ length: 2 }, () => acquireProductChatSlot("maxnovate", owner));
    try {
      expect(extraSlots.every((slot) => slot.allowed)).toBe(true);
      expect(acquireProductChatSlot("maxnovate", owner).allowed).toBe(false);
      expect(result.ownerUserId).toBe(owner);
      expect(result.productId).toBe("maxnovate");
      expect(result.estimatedCredits).toBe(70);
      expect("reservation" in result).toBe(false);
      expect(calls).toEqual([{ url: "https://manager.example/api/apps/maxintel/users/" + owner + "/identity", method: "GET" }]);
    } finally {
      result.releaseSlot();
      for (const slot of extraSlots) if (slot.allowed) slot.release();
    }
  });

  it("releases a prepared slot when reservation fails", async () => {
    const owner = crypto.randomUUID();
    let count = 0;
    const calls = configureManager(() => {
      count += 1;
      return count % 2 === 1
        ? Response.json({ userId: owner, subscriptionActive: true, balance: 1000 })
        : Response.json({ error: "unavailable" }, { status: 503 });
    });
    for (let attempt = 0; attempt < 4; attempt++) {
      const response = await postProduct(owner);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "Billing service is unavailable", code: "manager_unavailable" });
    }
    expect(calls).toHaveLength(8);
    expect(calls.filter((call) => call.method === "GET").length).toBe(4);
    expect(calls.filter((call) => call.method === "POST").length).toBe(4);
  });

  it("rejects saturated owners with Retry-After without contacting Manager", async () => {
    const owner = crypto.randomUUID();
    const calls = configureManager(() => { throw new Error("Unexpected Manager call"); });
    const slots = Array.from({ length: 3 }, () => acquireProductChatSlot("maxnovate", owner));
    try {
      expect(slots.every((slot) => slot.allowed)).toBe(true);
      const response = await postProduct(owner);
      expect(response.status).toBe(429);
      expect(response.headers.get("Retry-After")).toBe("1");
      expect(await response.json()).toEqual({ error: "Too many chat requests", code: "rate_limited" });
      expect(calls).toEqual([]);
    } finally {
      for (const slot of slots) if (slot.allowed) slot.release();
    }
  });
});
