import { afterEach, describe, expect, it } from "bun:test";
import { checkChatRateLimit } from "../lib/chat-rate-limit";
import { mockFetch } from "../lib/test-fetch";
import app, { handleChatAccessRequest } from "./platform";

const originalFetch = globalThis.fetch;
const originalManagerUrl = process.env.MANAGER_URL;
const originalManagerSecret = process.env.MANAGER_INTERNAL_SECRET;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalManagerUrl === undefined) delete process.env.MANAGER_URL;
  else process.env.MANAGER_URL = originalManagerUrl;
  if (originalManagerSecret === undefined) delete process.env.MANAGER_INTERNAL_SECRET;
  else process.env.MANAGER_INTERNAL_SECRET = originalManagerSecret;
});

function configureManager(response: Response) {
  process.env.MANAGER_URL = "https://manager.example";
  process.env.MANAGER_INTERNAL_SECRET = "manager-test-secret";
  const calls: { url: string; body: unknown }[] = [];
  globalThis.fetch = mockFetch(async (input, init) => {
    calls.push({
      url: String(input),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return response;
  });
  return calls;
}

function request(query = "", init?: RequestInit) {
  return new Request("https://example.test/platform/chat/access" + query, init);
}

async function accessResponse(response: Response, status: number, body: object) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual(body);
}

describe("Clerk chat access check", () => {
  it("returns signed_out for a request without a Clerk session", async () => {
    const calls = configureManager(Response.json({}));
    await accessResponse(await app.request("/chat/access"), 401, {
      error: "Authentication required", code: "signed_out",
    });
    expect(calls).toEqual([]);
  });

  it("returns only access state for the Clerk subject, ignoring caller IDs and organizations", async () => {
    const clerkUserId = "clerk-" + crypto.randomUUID();
    const calls = configureManager(Response.json({
      userId: "manager-private", subscriptionActive: true, balance: 0,
      email: "private@example.test", expiresAt: "private", organizationId: "private-org",
    }));
    const response = await handleChatAccessRequest(
      request("?userId=other-user&organizationId=other-org&managerUserId=" + crypto.randomUUID()),
      async () => ({ userId: clerkUserId }),
    );
    await accessResponse(response, 200, { access: "ok" });
    expect(calls).toEqual([{
      url: "https://manager.example/api/identities/resolve", body: { clerkUserId },
    }]);
  });

  it("preserves minimal Clerk billing error bodies", async () => {
    const cases = [
      {
        manager: Response.json({ userId: "private", subscriptionActive: false, balance: 100, organization: "private" }),
        status: 402,
        body: { error: "An active Maxintel subscription is required", code: "billing_required", reason: "billing_required" },
      },
      {
        manager: Response.json({ error: "not found" }, { status: 404 }),
        status: 402,
        body: { error: "Link your Maxintel account to continue", code: "not_linked", reason: "not_linked" },
      },
      {
        manager: Response.json({ error: "unavailable" }, { status: 503 }),
        status: 503,
        body: { error: "Billing service is unavailable", code: "manager_unavailable" },
      },
    ];
    for (const item of cases) {
      const calls = configureManager(item.manager);
      const clerkUserId = "clerk-" + crypto.randomUUID();
      const response = await handleChatAccessRequest(request(), async () => ({ userId: clerkUserId }));
      await accessResponse(response, item.status, item.body);
      expect(calls).toEqual([{ url: "https://manager.example/api/identities/resolve", body: { clerkUserId } }]);
    }
  });

  it("rejects product and Manager headers before authentication or Manager lookup", async () => {
    const calls = configureManager(Response.json({}));
    const headerCases: Record<string, string>[] = [
      { "x-product-id": "maxnovate" },
      { "x-product-secret": "secret" },
      { "x-manager-user-id": crypto.randomUUID() },
    ];
    for (const headers of headerCases) {
      let authenticated = false;
      const response = await handleChatAccessRequest(request("", { headers }), async () => {
        authenticated = true;
        return { userId: "clerk-user" };
      });
      await accessResponse(response, 400, { error: "Product and Manager headers are not allowed", code: "mixed_auth" });
      expect(authenticated).toBe(false);
    }
    await accessResponse(await app.request("/chat/access", { headers: { "x-product-id": "maxnovate" } }), 400, {
      error: "Product and Manager headers are not allowed", code: "mixed_auth",
    });
    expect(calls).toEqual([]);
  });

  it("rejects request bodies without looking up a caller-supplied identity", async () => {
    const calls = configureManager(Response.json({}));
    const response = await handleChatAccessRequest(request("", {
      method: "POST", body: JSON.stringify({ userId: crypto.randomUUID(), organizationId: "other" }),
    }), async () => ({ userId: "clerk-user" }));
    await accessResponse(response, 400, { error: "Request body is not allowed" });
    expect(calls).toEqual([]);
  });

  it("shares the existing Clerk chat rate limit and returns Retry-After", async () => {
    const clerkUserId = "clerk-" + crypto.randomUUID();
    const calls = configureManager(Response.json({ userId: "private", subscriptionActive: true, balance: 1 }));
    for (let i = 0; i < 19; i++) expect(checkChatRateLimit(clerkUserId)).toEqual({ allowed: true });
    await accessResponse(await handleChatAccessRequest(request(), async () => ({ userId: clerkUserId })), 200, { access: "ok" });
    const limited = await handleChatAccessRequest(request(), async () => ({ userId: clerkUserId }));
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
    await accessResponse(limited, 429, { error: "Too many chat requests", code: "rate_limited" });
    expect(calls).toHaveLength(1);
  });
});
