import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { acquireProductChatSlot } from "./product-chat-rate-limit";
import { handleProductChatRequest, prepareProductChatRequest } from "../routes/platform";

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

type ManagerCall = { url: string; method: string | undefined; body: unknown };
function configureManager(ownerId: string) {
  process.env.MANAGER_URL = "https://manager.example";
  process.env.MANAGER_INTERNAL_SECRET = "manager-private-secret";
  const calls: ManagerCall[] = [];
  let terminalResolve: () => void = () => { throw new Error("Terminal promise not initialized"); };
  const terminal = new Promise<void>((resolve) => { terminalResolve = resolve; });
  const implementation = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    const url = String(input);
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init?.method, body });
    if (url === "https://provider.example") {
      const signal = init?.signal;
      if (!signal) throw new Error("Missing upstream signal");
      return new Promise<Response>((_resolve, reject) => {
        if (signal.aborted) reject(new Error("provider aborted"));
        else signal.addEventListener("abort", () => reject(new Error("provider aborted")), { once: true });
      });
    }
    if (url.endsWith("/identity")) {
      return Response.json({ userId: ownerId, subscriptionActive: true, balance: 1000 });
    }
    if (url.endsWith("/credits/reservations")) {
      return Response.json({
        reservationId: "reservation-1", amount: 70, status: "reserved", replayed: false,
        expiresAt: "2030-01-01T00:00:00Z", balance: 1000, availableBalance: 930,
      });
    }
    if (url.endsWith("/settle") || url.endsWith("/release")) {
      terminalResolve();
      return Response.json({ reservationId: "reservation-1" });
    }
    throw new Error("Unexpected Manager request");
  };
  globalThis.fetch = Object.assign(implementation, { preconnect: () => {} });
  return { calls, terminal };
}

function makeRequest(ownerId: string, signal: AbortSignal): Request {
  return new Request("https://example.test/chat", {
    method: "POST",
    signal,
    headers: {
      "content-type": "application/json",
      "x-product-id": "maxnovate",
      "x-product-secret": "product-private-secret",
      "x-manager-user-id": ownerId,
    },
    body: JSON.stringify({
      conversationId: "conversation-private", messageId: "message-private",
      messages: [{ role: "user", content: "prompt-private" }],
      model: "gemini-2.5-flash-lite", maxOutputTokens: 10,
    }),
  });
}

async function prepare(ownerId: string, signal: AbortSignal) {
  const request = makeRequest(ownerId, signal);
  const result = await prepareProductChatRequest(request, "maxnovate");
  if (result.kind !== "ready") throw new Error("Preparation failed");
  return { request, result };
}

function terminalCalls(calls: ManagerCall[]) {
  return calls.filter((call) => call.url.endsWith("/settle") || call.url.endsWith("/release"));
}

function expectSlotsReleased(ownerId: string) {
  const slots = Array.from({ length: 3 }, () => acquireProductChatSlot("maxnovate", ownerId));
  try {
    expect(slots.every((slot) => slot.allowed)).toBe(true);
  } finally {
    for (const slot of slots) if (slot.allowed) slot.release();
  }
}

describe("product chat streaming", () => {
  it("passes through tokens and settles reported usage against the owner", async () => {
    const ownerId = crypto.randomUUID();
    const manager = configureManager(ownerId);
    const abort = new AbortController();
    const prepared = await prepare(ownerId, abort.signal);
    let nextCount = 0;
    const response = await handleProductChatRequest(prepared.request, prepared.result, async () => ({
      resolved: { modelId: "gemini-2.5-flash-lite", provider: "google" },
      result: { totalUsage: Promise.resolve({ inputTokens: 900, outputTokens: 10 }), steps: Promise.resolve([]) },
      iterator: { next: async () => {
        nextCount += 1;
        return nextCount === 1 ? { done: false, value: " world" } : { done: true, value: undefined };
      } },
      firstText: "hello",
    }));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const text = await response.text();
    expect(text).toContain('event: token\ndata: {"delta":"hello"}');
    expect(text).toContain('event: token\ndata: {"delta":" world"}');
    expect(text).toContain("event: done");
    const terminal = terminalCalls(manager.calls);
    expect(terminal).toHaveLength(1);
    expect(terminal[0]?.url).toContain("/users/" + ownerId + "/credits/reservations/reservation-1/settle");
    expect(terminal[0]?.body).toMatchObject({ actualAmount: 1, meta: { product: "maxnovate", usage_basis: "reported" } });
    expectSlotsReleased(ownerId);
  });

  it("preserves partial totals and uses completed-step usage for the missing count", async () => {
    const ownerId = crypto.randomUUID();
    const manager = configureManager(ownerId);
    const abort = new AbortController();
    const prepared = await prepare(ownerId, abort.signal);
    const response = await handleProductChatRequest(prepared.request, prepared.result, async () => ({
      resolved: { modelId: "gemini-2.5-flash-lite", provider: "google" },
      result: {
        totalUsage: Promise.resolve({ inputTokens: 1000 }),
        steps: Promise.resolve([{ usage: { inputTokens: 1, outputTokens: 1 } }]),
      },
      iterator: { next: async () => ({ done: true, value: undefined }) },
      firstText: "reply",
    }));
    expect(await response.text()).toContain("event: done");
    const terminal = terminalCalls(manager.calls);
    expect(terminal).toHaveLength(1);
    expect(terminal[0]?.body).toMatchObject({ actualAmount: 2, meta: { product: "maxnovate", usage_basis: "reported" } });
    expectSlotsReleased(ownerId);
  });

  it("releases when the provider fails before the first token", async () => {
    const ownerId = crypto.randomUUID();
    const manager = configureManager(ownerId);
    const abort = new AbortController();
    const prepared = await prepare(ownerId, abort.signal);
    const errorLog = spyOn(console, "error").mockImplementation(() => {});
    restoreConsole = () => errorLog.mockRestore();
    const response = await handleProductChatRequest(prepared.request, prepared.result, async () => {
      throw new Error("provider-private-secret");
    });
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "All chat providers failed", code: "provider_error" });
    expect(terminalCalls(manager.calls)).toHaveLength(1);
    expect(terminalCalls(manager.calls)[0]?.url.endsWith("/release")).toBe(true);
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain("provider-private-secret");
    expectSlotsReleased(ownerId);
  });

  it("aborts the provider and releases when the client disconnects before output", async () => {
    const ownerId = crypto.randomUUID();
    const manager = configureManager(ownerId);
    const abort = new AbortController();
    const prepared = await prepare(ownerId, abort.signal);
    let onStarted: (signal: AbortSignal) => void = () => { throw new Error("Provider promise not initialized"); };
    const started = new Promise<AbortSignal>((resolve) => { onStarted = resolve; });
    const errorLog = spyOn(console, "error").mockImplementation(() => {});
    restoreConsole = () => errorLog.mockRestore();
    const handling = handleProductChatRequest(prepared.request, prepared.result, async ({ signal }) => {
      onStarted(signal);
      await fetch("https://provider.example", { signal });
      throw new Error("Unexpected provider completion");
    });
    const providerSignal = await started;
    abort.abort();
    expect(providerSignal.aborted).toBe(true);
    expect((await handling).status).toBe(502);
    expect(manager.calls.some((call) => call.url === "https://provider.example")).toBe(true);
    expect(terminalCalls(manager.calls)).toHaveLength(1);
    expect(terminalCalls(manager.calls)[0]?.url.endsWith("/release")).toBe(true);
    expectSlotsReleased(ownerId);
  });

  it("settles partial output once and aborts upstream on disconnect", async () => {
    const ownerId = crypto.randomUUID();
    const manager = configureManager(ownerId);
    const abort = new AbortController();
    const prepared = await prepare(ownerId, abort.signal);
    const upstreamState: { signal?: AbortSignal } = {};
    const response = await handleProductChatRequest(prepared.request, prepared.result, async ({ signal }) => {
      upstreamState.signal = signal;
      const pending = new Promise<IteratorResult<string>>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("provider aborted")), { once: true });
      });
      return {
        resolved: { modelId: "gemini-2.5-flash-lite", provider: "google" },
        result: { totalUsage: new Promise<{ inputTokens?: number; outputTokens?: number }>(() => {}), steps: Promise.resolve([]) },
        iterator: { next: () => pending },
        firstText: "partial output",
      };
    });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Missing response stream");
    await reader.read();
    await reader.read();
    abort.abort();
    expect(upstreamState.signal?.aborted).toBe(true);
    await manager.terminal;
    await reader.cancel();
    const terminal = terminalCalls(manager.calls);
    expect(terminal).toHaveLength(1);
    expect(terminal[0]?.url.endsWith("/settle")).toBe(true);
    expect(terminal[0]?.body).toMatchObject({ actualAmount: 1, meta: { product: "maxnovate", usage_basis: "estimated" } });
    expectSlotsReleased(ownerId);
  });

  it("settles partial output after a provider error using each available count", async () => {
    const ownerId = crypto.randomUUID();
    const manager = configureManager(ownerId);
    const abort = new AbortController();
    const prepared = await prepare(ownerId, abort.signal);
    const errorLog = spyOn(console, "error").mockImplementation(() => {});
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    restoreConsole = () => { errorLog.mockRestore(); warn.mockRestore(); };
    const response = await handleProductChatRequest(prepared.request, prepared.result, async () => ({
      resolved: { modelId: "gemini-2.5-flash-lite", provider: "google" },
      result: { totalUsage: Promise.resolve({ inputTokens: 1000 }), steps: Promise.resolve([]) },
      iterator: { next: async () => { throw new Error("provider-private-secret"); } },
      firstText: "partial",
    }));
    expect(await response.text()).toContain("event: error");
    const terminal = terminalCalls(manager.calls);
    expect(terminal).toHaveLength(1);
    expect(terminal[0]?.url.endsWith("/settle")).toBe(true);
    expect(terminal[0]?.body).toMatchObject({ actualAmount: 2, meta: { product: "maxnovate", usage_basis: "estimated" } });
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain("provider-private-secret");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("prompt-private");
    expectSlotsReleased(ownerId);
  });

  it("selects one terminal action when completion races with abort", async () => {
    const ownerId = crypto.randomUUID();
    const manager = configureManager(ownerId);
    const abort = new AbortController();
    const prepared = await prepare(ownerId, abort.signal);
    let finish: (value: IteratorResult<string>) => void = () => { throw new Error("Completion promise not initialized"); };
    const completion = new Promise<IteratorResult<string>>((resolve) => { finish = resolve; });
    const response = await handleProductChatRequest(prepared.request, prepared.result, async () => ({
      resolved: { modelId: "gemini-2.5-flash-lite", provider: "google" },
      result: { totalUsage: Promise.resolve({ inputTokens: 10, outputTokens: 10 }), steps: Promise.resolve([]) },
      iterator: { next: () => completion },
      firstText: "partial",
    }));
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Missing response stream");
    await reader.read();
    await reader.read();
    finish({ done: true, value: undefined });
    abort.abort();
    await manager.terminal;
    await reader.cancel();
    expect(terminalCalls(manager.calls)).toHaveLength(1);
    expect(terminalCalls(manager.calls)[0]?.url.endsWith("/settle")).toBe(true);
    expectSlotsReleased(ownerId);
  });
});
