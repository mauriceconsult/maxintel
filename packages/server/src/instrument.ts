import * as Sentry from "@sentry/node";
import { scrubSentryRequestHeaders } from "./lib/sentry-redaction";

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  tracesSampleRate: 1.0,
  enableLogs: true,
  beforeSend: scrubSentryRequestHeaders,
  beforeSendTransaction: scrubSentryRequestHeaders,
});
