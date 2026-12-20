import { createHash, timingSafeEqual } from "node:crypto";

export type ProductChatAuth =
  | { kind: "none" }
  | { kind: "invalid" }
  | { kind: "authenticated"; product: "maxnovate" };

export function authenticateProductChatRequest(request: Request): ProductChatAuth {
  const product = request.headers.get("x-product-id");
  const supplied = request.headers.get("x-product-secret");
  if (product === null && supplied === null) return { kind: "none" };

  const expected = process.env.MAXNOVATE_PRODUCT_CHAT_SECRET;
  if (product !== "maxnovate" || !supplied || !expected) {
    return { kind: "invalid" };
  }
  const suppliedHash = createHash("sha256").update(supplied, "utf8").digest();
  const expectedHash = createHash("sha256").update(expected, "utf8").digest();
  if (!timingSafeEqual(suppliedHash, expectedHash)) {
    return { kind: "invalid" };
  }
  return { kind: "authenticated", product: "maxnovate" };
}
