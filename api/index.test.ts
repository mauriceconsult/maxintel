import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { EventEmitter } from "node:events";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { app } from "../packages/server/dist/app.js";
import handler from "./index";

class TestResponse extends EventEmitter {
  statusCode = 0;
  destroyed = false;
  writableFinished = false;
  setHeader(_name: string, _value: string) { return this; }
  write(_chunk: Uint8Array) { return true; }
  end() { this.writableFinished = true; return this; }
}

function request(headers: Record<string, string>): VercelRequest {
  return {
    method: "POST",
    url: "/platform/chat",
    headers: { host: "example.test", ...headers },
    body: {},
  } as VercelRequest;
}

function response(): TestResponse & VercelResponse {
  return new TestResponse() as TestResponse & VercelResponse;
}

function mockFetch(
  impl: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>,
): typeof fetch {
  return Object.assign(impl, { preconnect: () => {} }) as typeof fetch;
}

let restoreSpies = () => {};
afterEach(() => {
  restoreSpies();
  restoreSpies = () => {};
});

describe("Vercel request cancellation", () => {
  it("aborts an upstream fetch when product or Clerk connections close", async () => {
    const upstreamState: { signal?: AbortSignal } = {};
    const upstream = spyOn(globalThis, "fetch").mockImplementation(mockFetch((_input, init) => {
      const signal = init?.signal;
      if (!signal) throw new Error("Upstream signal missing");
      upstreamState.signal = signal;
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("upstream aborted")), { once: true });
      });
    }));
    const application = spyOn(app, "fetch").mockImplementation(async (incoming) => {
      return globalThis.fetch("https://example.test/upstream", { signal: incoming.signal });
    });
    restoreSpies = () => { application.mockRestore(); upstream.mockRestore(); };

    const modes: Record<string, string>[] = [
      { "x-product-id": "maxnovate", "x-product-secret": "test-secret" },
      { authorization: "Bearer test-session" },
    ];
    for (const headers of modes) {
      const res = response();
      const handling = handler(request(headers), res);
      expect(upstreamState.signal).toBeDefined();
      expect(res.listenerCount("close")).toBe(1);
      res.destroyed = true;
      res.emit("close");
      await expect(handling).rejects.toThrow("upstream aborted");
      expect(upstreamState.signal?.aborted).toBe(true);
      expect(res.listenerCount("close")).toBe(0);
    }
  });

  it("does not abort normal completion or a later close and removes the listener", async () => {
    const incomingState: { signal?: AbortSignal } = {};
    const application = spyOn(app, "fetch").mockImplementation(async (incoming) => {
      incomingState.signal = incoming.signal;
      return new Response("complete");
    });
    restoreSpies = () => application.mockRestore();
    const res = response();
    await handler(request({ authorization: "Bearer test-session" }), res);
    expect(res.writableFinished).toBe(true);
    expect(incomingState.signal?.aborted).toBe(false);
    expect(res.listenerCount("close")).toBe(0);
    res.emit("close");
    expect(incomingState.signal?.aborted).toBe(false);
  });
});
