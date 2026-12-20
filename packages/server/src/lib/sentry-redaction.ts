import type { Event } from "@sentry/node";

export function scrubSentryRequestHeaders<T extends Event>(event: T): T {
  const headers = event.request?.headers;
  if (headers) {
    for (const name of Object.keys(headers)) {
      if (["x-product-secret", "x-api-key", "authorization"].includes(name.toLowerCase())) {
        delete headers[name];
      }
    }
  }
  return event;
}
