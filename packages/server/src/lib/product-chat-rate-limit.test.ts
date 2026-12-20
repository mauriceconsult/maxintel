import { describe, expect, it } from "bun:test";
import { checkChatRateLimit } from "./chat-rate-limit";
import { acquireProductChatSlot } from "./product-chat-rate-limit";

function acquire(ownerId: string, product = "maxnovate", now = 100_000) {
  const result = acquireProductChatSlot(product, ownerId, now);
  if (!result.allowed) throw new Error("Expected a product chat slot");
  return result.release;
}

describe("product chat rate limiter", () => {
  it("limits 60 requests per product and owner in each window", () => {
    const owner = crypto.randomUUID();
    const otherOwner = crypto.randomUUID();
    for (let i = 0; i < 60; i++) acquire(owner)();
    expect(acquireProductChatSlot("maxnovate", owner, 100_000)).toEqual({
      allowed: false, retryAfterSeconds: 60,
    });
    expect(acquireProductChatSlot("maxnovate", owner, 159_500)).toEqual({
      allowed: false, retryAfterSeconds: 1,
    });
    acquire(otherOwner)();
    acquire(owner, "other-product")();
    acquire(owner, "maxnovate", 160_000)();
  });

  it("limits concurrent streams per owner across products and releases idempotently", () => {
    const owner = crypto.randomUUID();
    const otherOwner = crypto.randomUUID();
    const releaseOne = acquire(owner);
    const releaseTwo = acquire(owner);
    const releaseThree = acquire(owner, "other-product");
    expect(acquireProductChatSlot("maxnovate", owner, 100_000)).toEqual({
      allowed: false, retryAfterSeconds: 1,
    });
    acquire(otherOwner)();
    releaseOne();
    releaseOne();
    const releaseReplacement = acquire(owner);
    expect(acquireProductChatSlot("maxnovate", owner, 100_000)).toEqual({
      allowed: false, retryAfterSeconds: 1,
    });
    releaseTwo();
    releaseThree();
    releaseReplacement();
    acquire(owner)();
  });

  it("keeps Clerk and product request buckets independent", () => {
    const owner = crypto.randomUUID();
    for (let i = 0; i < 20; i++) {
      expect(checkChatRateLimit(owner, 100_000)).toEqual({ allowed: true });
    }
    expect(checkChatRateLimit(owner, 100_000).allowed).toBe(false);
    for (let i = 0; i < 60; i++) acquire(owner)();
    expect(acquireProductChatSlot("maxnovate", owner, 100_000).allowed).toBe(false);
    const otherOwner = crypto.randomUUID();
    for (let i = 0; i < 60; i++) acquire(otherOwner)();
    expect(checkChatRateLimit(otherOwner, 100_000)).toEqual({ allowed: true });
  });
});
