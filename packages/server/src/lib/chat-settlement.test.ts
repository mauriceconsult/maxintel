import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { finalizeChatCredits, resolveChatTokenUsage } from "./manager-chat-billing";
import { resolveSettlement } from "./product-chat-billing";

const originalFetch = globalThis.fetch;
const originalManagerUrl = process.env.MANAGER_URL;
const originalManagerSecret = process.env.MANAGER_INTERNAL_SECRET;
let restoreConsole = () => {};

afterEach(() => {
  restoreConsole();
  restoreConsole = () => {};
  globalThis.fetch = originalFetch;
  if (originalManagerUrl === undefined) delete process.env.MANAGER_URL;
  else process.env.MANAGER_URL = originalManagerUrl;
  if (originalManagerSecret === undefined) delete process.env.MANAGER_INTERNAL_SECRET;
  else process.env.MANAGER_INTERNAL_SECRET = originalManagerSecret;
});

const ownerId = "a4c4131e-b0c1-4f90-bd7f-4f642a0ed0f0";
const modelId = "gemini-2.5-flash-lite";
type Case = {
  usage?: { inputTokens?: number; outputTokens?: number };
  outputText: string;
  estimatedInputTokens: number;
  amount: number;
  basis: "reported" | "estimated";
};

async function clerkAmount(item: Case): Promise<number> {
  process.env.MANAGER_URL = "https://manager.example";
  process.env.MANAGER_INTERNAL_SECRET = "manager-test-secret";
  let captured: number | undefined;
  const implementation = async (_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    if (typeof init?.body !== "string") throw new Error("Missing Manager body");
    const body: unknown = JSON.parse(init.body);
    if (!body || typeof body !== "object" || !("actualAmount" in body) || typeof body.actualAmount !== "number") {
      throw new Error("Missing settlement amount");
    }
    captured = body.actualAmount;
    return Response.json({ reservationId: "reservation-1" });
  };
  globalThis.fetch = Object.assign(implementation, { preconnect: () => {} });
  const tokens = resolveChatTokenUsage(item);
  await finalizeChatCredits({
    managerUserId: ownerId,
    reservationId: "reservation-1",
    conversationId: "conversation-1",
    messageId: "message-1",
    modelId,
    ...tokens,
  });
  if (captured === undefined) throw new Error("Clerk settlement was not captured");
  return captured;
}

describe("shared chat settlement", () => {
  const cases: Case[] = [
    { usage: { inputTokens: 500, outputTokens: 20 }, outputText: "small", estimatedInputTokens: 9999, amount: 1, basis: "reported" },
    { usage: { outputTokens: 9 }, outputText: "small", estimatedInputTokens: 1001, amount: 2, basis: "estimated" },
    { usage: { inputTokens: 1001 }, outputText: "small", estimatedInputTokens: 1, amount: 2, basis: "estimated" },
    { usage: { inputTokens: 990, outputTokens: 1 }, outputText: "x".repeat(60), estimatedInputTokens: 1, amount: 2, basis: "reported" },
    { outputText: "abc", estimatedInputTokens: 1800, amount: 2, basis: "estimated" },
  ];

  for (const item of cases) {
    it("matches Clerk billing for " + JSON.stringify(item.usage), async () => {
      const clerk = await clerkAmount(item);
      const product = resolveSettlement({ ...item, product: "maxnovate", ownerId, modelId, reserved: 100 });
      expect(clerk).toBe(item.amount);
      expect(product).toEqual({ amount: clerk, basis: item.basis });
    });
  }

  it("caps only the product amount and logs the required attribution", async () => {
    const item: Case = {
      usage: { inputTokens: 5000, outputTokens: 5000 }, outputText: "private-content",
      estimatedInputTokens: 1, amount: 10, basis: "reported",
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    restoreConsole = () => warn.mockRestore();
    expect(await clerkAmount(item)).toBe(10);
    const product = resolveSettlement({ ...item, product: "maxnovate", ownerId, modelId, reserved: 3 });
    expect(product).toEqual({ amount: 3, basis: "reported" });
    expect(warn).toHaveBeenCalledWith("[product-chat] Settlement capped", {
      product: "maxnovate", ownerId, computedAmount: 10, reservedAmount: 3,
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private-content");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("manager-test-secret");
  });

  it("returns zero when no output was produced", () => {
    expect(resolveSettlement({
      usage: { inputTokens: 2000, outputTokens: 500 }, outputText: "", estimatedInputTokens: 1,
      product: "maxnovate", ownerId, modelId, reserved: 100,
    })).toEqual({ amount: 0, basis: "reported" });
  });
});
