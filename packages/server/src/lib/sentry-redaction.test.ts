import { describe, expect, it } from "bun:test";
import type { ErrorEvent, Event } from "@sentry/node";
import { scrubSentryRequestHeaders } from "./sentry-redaction";

function makeEvent(event: Omit<ErrorEvent, "type">): ErrorEvent {
  return { ...event, type: undefined };
}

describe("Sentry request header redaction", () => {
  it("removes sensitive headers case-insensitively while retaining other fields", () => {
    const event = makeEvent({
      message: "error message",
      request: {
        url: "https://example.test/chat",
        headers: {
          "X-Product-Secret": "product-secret",
          "x-API-key": "manager-secret",
          Authorization: "Bearer token",
          "x-other": "preserved",
        },
      },
      extra: { operation: "chat" },
    });
    const result = scrubSentryRequestHeaders(event);
    expect(result.request?.headers).toEqual({ "x-other": "preserved" });
    expect(result.request?.url).toBe("https://example.test/chat");
    expect(result.message).toBe("error message");
    expect(result.extra).toEqual({ operation: "chat" });
  });

  it("filters transaction events as well as error events", () => {
    const event: Event = { type: "transaction", request: { headers: { authorization: "secret" } } };
    expect(scrubSentryRequestHeaders(event).request?.headers).toEqual({});
  });

  it("preserves events without request headers", () => {
    const event = makeEvent({ message: "no request" });
    const withoutHeaders = makeEvent({ request: { url: "https://example.test" } });
    expect(scrubSentryRequestHeaders(event)).toBe(event);
    expect(scrubSentryRequestHeaders(withoutHeaders)).toBe(withoutHeaders);
  });
});
