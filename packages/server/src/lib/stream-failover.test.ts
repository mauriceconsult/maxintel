import { describe, expect, it } from "bun:test";
import { prepareStreamWithFailover } from "./stream-failover";

async function* immediateFailure(): AsyncGenerator<string> {
  throw new Error("provider failed before output");
}

async function* tokenThenFailure(): AsyncGenerator<string> {
  yield "first token";
  throw new Error("provider failed after output");
}

async function* successfulStream(): AsyncGenerator<string> {
  yield "first token";
  yield " second token";
}

describe("provider failover boundary", () => {
  it("fails over only before the first token", async () => {
    const started: string[] = [];
    const prepared = await prepareStreamWithFailover(
      ["primary", "fallback"],
      (provider) => {
        started.push(provider);
        return {
          stream:
            provider === "primary" ? immediateFailure() : successfulStream(),
          value: provider,
        };
      },
      new AbortController().signal,
    );

    expect(prepared.candidate).toBe("fallback");
    expect(prepared.firstText).toBe("first token");
    expect((await prepared.iterator.next()).value).toBe(" second token");
    expect(started).toEqual(["primary", "fallback"]);
  });

  it("does not start another provider after a token has been produced", async () => {
    const started: string[] = [];
    const prepared = await prepareStreamWithFailover(
      ["primary", "fallback"],
      (provider) => {
        started.push(provider);
        return { stream: tokenThenFailure(), value: provider };
      },
      new AbortController().signal,
    );

    expect(prepared.firstText).toBe("first token");
    await expect(prepared.iterator.next()).rejects.toThrow(
      "provider failed after output",
    );
    expect(started).toEqual(["primary"]);
  });

  it("returns failure when every provider fails before output", async () => {
    await expect(
      prepareStreamWithFailover(
        ["primary", "fallback"],
        () => ({ stream: immediateFailure(), value: null }),
        new AbortController().signal,
      ),
    ).rejects.toThrow("provider failed before output");
  });
});
