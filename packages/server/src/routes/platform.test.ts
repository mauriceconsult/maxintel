import { describe, expect, it } from "bun:test";
import { ManagerApiError } from "../lib/manager";
import { checkChatRateLimit } from "../lib/chat-rate-limit";
import app, { managerErrorResponse } from "./platform";

describe("platform chat access", () => {
  it("returns signed_out for a request without a Clerk session", async () => {
    const response = await app.request("/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: "signed_out" });
  });

  it("maps an atomic Manager balance rejection to insufficient_credit", async () => {
    const response = managerErrorResponse(
      new ManagerApiError("Insufficient credit", 402, "INSUFFICIENT_CREDIT"),
    );

    expect(response.status).toBe(402);
    expect(await response.json()).toMatchObject({
      code: "insufficient_credit",
      reason: "insufficient_credit",
    });
  });

  it("limits each user independently and resets the window", () => {
    const userId = `rate-limit-${crypto.randomUUID()}`;
    for (let request = 0; request < 20; request += 1) {
      expect(checkChatRateLimit(userId, 100_000)).toEqual({ allowed: true });
    }
    expect(checkChatRateLimit(userId, 100_000)).toMatchObject({
      allowed: false,
      retryAfterSeconds: 60,
    });
    expect(checkChatRateLimit(`${userId}-other`, 100_000)).toEqual({
      allowed: true,
    });
    expect(checkChatRateLimit(userId, 160_000)).toEqual({ allowed: true });
  });
});
