import { createHash, timingSafeEqual } from "node:crypto";

export type ProductChatProduct = "maxnovate" | "studio";

export type ProductChatAuth =
  | { kind: "none" }
  | { kind: "invalid" }
  | { kind: "authenticated"; product: ProductChatProduct };

export function authenticateProductChatRequest(request: Request): ProductChatAuth {
  const product = request.headers.get("x-product-id");
  const supplied = request.headers.get("x-product-secret");
  if (product === null && supplied === null) return { kind: "none" };

  if (product !== "maxnovate" && product !== "studio") {
    return { kind: "invalid" };
  }
  const expected = product === "maxnovate"
    ? process.env.MAXNOVATE_PRODUCT_CHAT_SECRET
    : process.env.STUDIO_PRODUCT_CHAT_SECRET;
  if (!supplied || !expected) {
    return { kind: "invalid" };
  }
  const suppliedHash = createHash("sha256").update(supplied, "utf8").digest();
  const expectedHash = createHash("sha256").update(expected, "utf8").digest();
  if (!timingSafeEqual(suppliedHash, expectedHash)) {
    return { kind: "invalid" };
  }
  return { kind: "authenticated", product };
}
