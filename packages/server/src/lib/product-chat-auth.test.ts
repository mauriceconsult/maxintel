import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { authenticateProductChatRequest } from "./product-chat-auth";

const originalSecret = process.env.MAXNOVATE_PRODUCT_CHAT_SECRET;
let restoreConsoleSpies = () => {};

afterEach(() => {
  restoreConsoleSpies();
  restoreConsoleSpies = () => {};
  if (originalSecret === undefined) delete process.env.MAXNOVATE_PRODUCT_CHAT_SECRET;
  else process.env.MAXNOVATE_PRODUCT_CHAT_SECRET = originalSecret;
});

function authenticate(headers: Record<string, string> = {}) {
  return authenticateProductChatRequest(new Request("https://example.test", { headers }));
}

describe("product chat authentication", () => {
  it("accepts only the configured Maxnovate secret for Maxnovate", () => {
    process.env.MAXNOVATE_PRODUCT_CHAT_SECRET = "maxnovate-server-secret";
    expect(authenticate({
      "x-product-id": "maxnovate",
      "x-product-secret": "maxnovate-server-secret",
    })).toEqual({ kind: "authenticated", product: "maxnovate" });
    for (const product of ["instaskul", "studio", "vendly", "zuriah", "unknown"]) {
      expect(authenticate({
        "x-product-id": product,
        "x-product-secret": "maxnovate-server-secret",
      })).toEqual({ kind: "invalid" });
    }
  });

  it("makes unknown, missing and incorrect credentials indistinguishable", () => {
    process.env.MAXNOVATE_PRODUCT_CHAT_SECRET = "maxnovate-server-secret";
    const cases: Record<string, string>[] = [
      { "x-product-id": "unknown", "x-product-secret": "maxnovate-server-secret" },
      { "x-product-id": "maxnovate" },
      { "x-product-secret": "maxnovate-server-secret" },
      { "x-product-id": "maxnovate", "x-product-secret": "different-secret-xxxx" },
      { "x-product-id": "maxnovate", "x-product-secret": "short" },
      { "x-product-id": "maxnovate", "x-product-secret": "" },
      { "x-product-id": "maxnovate", "authorization": "Bearer clerk-session" },
    ];
    for (const headers of cases) {
      expect(authenticate(headers)).toEqual({ kind: "invalid" });
    }
    delete process.env.MAXNOVATE_PRODUCT_CHAT_SECRET;
    for (const supplied of ["maxnovate-server-secret", ""]) {
      expect(authenticate({
        "x-product-id": "maxnovate",
        "x-product-secret": supplied,
      })).toEqual({ kind: "invalid" });
    }
    process.env.MAXNOVATE_PRODUCT_CHAT_SECRET = "";
    expect(authenticate({
      "x-product-id": "maxnovate",
      "x-product-secret": "",
    })).toEqual({ kind: "invalid" });
  });

  it("does not log secrets on success or any invalid credential path", () => {
    const secret = "server-secret-for-log-regression";
    const wrongSecret = "incorrect-secret-for-log-regression";
    const spies = [
      spyOn(console, "log").mockImplementation(() => {}),
      spyOn(console, "info").mockImplementation(() => {}),
      spyOn(console, "warn").mockImplementation(() => {}),
      spyOn(console, "error").mockImplementation(() => {}),
      spyOn(console, "debug").mockImplementation(() => {}),
    ];
    restoreConsoleSpies = () => {
      for (const spy of spies) spy.mockRestore();
    };
    process.env.MAXNOVATE_PRODUCT_CHAT_SECRET = secret;
    const cases: Record<string, string>[] = [
      { "x-product-id": "maxnovate", "x-product-secret": secret },
      { "x-product-id": "unknown", "x-product-secret": secret },
      { "x-product-secret": secret },
      { "x-product-id": "maxnovate" },
      { "x-product-id": "maxnovate", "x-product-secret": "" },
      { "x-product-id": "maxnovate", "x-product-secret": wrongSecret },
      { "x-product-id": "maxnovate", "x-product-secret": "short" },
    ];
    for (const headers of cases) authenticate(headers);
    delete process.env.MAXNOVATE_PRODUCT_CHAT_SECRET;
    authenticate({ "x-product-id": "maxnovate", "x-product-secret": secret });
    authenticate({ "x-product-id": "maxnovate", "x-product-secret": "" });
    process.env.MAXNOVATE_PRODUCT_CHAT_SECRET = "";
    authenticate({ "x-product-id": "maxnovate", "x-product-secret": "" });
    for (const spy of spies) {
      const calls = JSON.stringify(spy.mock.calls);
      expect(calls).not.toContain(secret);
      expect(calls).not.toContain(wrongSecret);
    }
  });

  it("reports no product credentials separately from invalid credentials", () => {
    expect(authenticate()).toEqual({ kind: "none" });
    expect(authenticate({ authorization: "Bearer clerk-session" })).toEqual({ kind: "none" });
  });
});
