# MaxIntel

MaxIntel is an AI failover router with a Hono API server and a Bun-based CLI.
The API is configured for deployment to Vercel and uses PostgreSQL through
Prisma.

## Requirements

- Bun 1.3.14 (the version used by CI and declared in `package.json`)
- A PostgreSQL database for running the server
- Clerk credentials and at least one supported AI provider key to use the API

## Local development

```sh
bun install --frozen-lockfile
cp .env.example .env
```

Set `DATABASE_URL`, `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY`, and at least
one provider key in `.env`. the example file also documents optional CLI, monitoring, checkout, MTN MoMo,
and Safaricom Daraja settings. Never commit `.env` or production credentials.

Then run:

```sh
bun run type-check
bun run dev:server
```

The API listens on `http://localhost:3000`. To run the CLI in another
terminal, use `bun run dev:cli`. For a production-shaped build, run
`bun run build`; the server bundle is written to `packages/server/dist`.

## Server tests

The server suite can run without real Clerk credentials or network access.
Use a process-local, synthetic `CLERK_SECRET_KEY` shaped as
`sk_test_<non-secret-placeholder>` and `CLERK_PUBLISHABLE_KEY` shaped as
`pk_test_<base64>`, where the base64 encodes a made-up host ending in `$`.
Set `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` to the same synthetic publishable
key and `DATABASE_URL` to the synthetic
`postgresql://test:test@127.0.0.1:1/test`. Set these variables only in the
test process and do not write their values to any file. Run
`bun test --preload <offline-network-blocker.mjs> packages/server/src` with
an existing offline preload that rejects unmocked fetch, Node socket, HTTP, and
HTTPS connections; tests install their own mocks where needed. No database or
network connection is required. Clear the process environment after the command.
The pristine product-chat-maxnovate baseline passed all 61 server tests with
this approach.

## Maxnovate and Studio product chat

`POST /platform/chat` supports server-to-server calls from Maxnovate and
Studio. Set `STUDIO_PRODUCT_CHAT_SECRET` to a separate Studio-only secret and
use `x-product-id: studio` for Studio requests. Never reuse product secrets.
The Maxnovate contract below remains unchanged.

`POST /platform/chat` supports server-to-server calls from Maxnovate. Configure
`MAXNOVATE_PRODUCT_CHAT_SECRET`, `MANAGER_URL`, and `MANAGER_INTERNAL_SECRET`
on Maxintel; configure the matching product secret only on the Maxnovate
backend. Never put either secret in a browser, logs, or source control. The
product backend sends `Content-Type: application/json` and these headers:

- `x-product-id: maxnovate`
- `x-product-secret`: Maxnovate's dedicated server-only secret
- `x-manager-user-id`: the billing owner's Manager user UUID

The secret authenticates the product backend, not the owner's entitlement.
Maxnovate must authenticate and authorize the caller and derive the owner UUID
on its backend, never accept it as trusted client input. A leaked product
secret can bill any Manager UUID. Maxintel validates the UUID and uses
`GET /api/apps/maxintel/users/{userId}/identity` with the server-only
`MANAGER_INTERNAL_SECRET` in `x-api-key` to check subscription and balance.
Only Manager's explicit `USER_NOT_FOUND` becomes Maxintel's lowercase
`user_not_found`; Maxnovate should map that code to `owner_not_found` and
rename its guard code accordingly.

The JSON body has nonempty `conversationId` and `messageId` strings (each at
most 200 characters), `messages` (1-40 objects with `role` of `user` or
`assistant` and string `content`), and optional `model` and `maxOutputTokens`.
The final message must be from the user; each content is at most 20,000
characters, total content is at most 100,000 characters, and
`maxOutputTokens` is a positive integer no greater than 4,096. Use distinct
conversation/message IDs for distinct requests; they scope reservation
idempotency.

Before streaming, product requests can return these JSON responses (additional
`balance` and `required` are numbers only when supplied):

| Status | Body |
| --- | --- |
| 400 | `{"error":"A valid Manager user ID is required","code":"invalid_manager_user_id"}` |
| 400 | `{"error":"Request body must be valid JSON"}` |
| 400 | `{"error":"Invalid request body","details":[{"path":"...","message":"..."}]}` (details vary by validation error) |
| 400 | `{"error":"Product headers are not allowed with a Clerk session","code":"mixed_auth"}` |
| 400 | `{"error":"Manager user ID is not allowed with a Clerk session","code":"mixed_auth"}` |
| 401 | `{"error":"Authentication required","code":"invalid_product_auth"}` for unknown product, missing product credential, or incorrect product secret |
| 401 | `{"error":"Authentication required","code":"signed_out"}` when no product headers or valid Clerk session are supplied |
| 402 | `{"error":"An active Maxintel subscription is required","code":"billing_required","reason":"billing_required"}` |
| 402 | `{"error":"Insufficient credits","code":"insufficient_credit","reason":"insufficient_credit"}`; the pre-check may add `balance` and `required` |
| 404 | `{"error":"User not found","code":"user_not_found"}` |
| 409 | `{"error":"Reservation conflict","code":"reservation_conflict"}` or `{"error":"Reservation already exists","code":"reservation_conflict"}` |
| 429 | `{"error":"Too many chat requests","code":"rate_limited"}` with `Retry-After` seconds |
| 502 | `{"error":"All chat providers failed","code":"provider_error"}` |
| 503 | `{"error":"Billing service is unavailable","code":"manager_unavailable"}` |

Both 402 variants are returned before streaming begins. A successful response
is `text/event-stream`: `start` supplies `conversationId`, `messageId`,
`model`, and `provider`; `token` supplies `delta`; `done` supplies `model`
and `provider`. After streaming starts, failures use an `error` event rather
than an HTTP error status. Do not mix product credentials or the owner header
with a Clerk session.

Limits are provisional and in memory per instance: 60 requests per minute per
product and owner, and three concurrent streams per owner across products.
They reset on restart, are not coordinated across instances, and are shared
among members of an organization using the same billing owner. A DB-backed
limiter and migration require a separate follow-up.

Requests reserve credits against the owner. Zero output releases the
reservation; normal completion or partial output after abort/error settles it.
The Manager settlement metadata attributes the product and `usage_basis`
(`reported` when both provider token counts are available, otherwise
`estimated`). Missing counts use the same character-based estimates as Clerk;
product charges alone are capped at the reserved amount. Aborting after output
can therefore charge the owner a reported or estimated amount. Settle and
release retry transient failures with the same idempotency key; failed settle
is never replaced by release. Reservations request expiry within 600 seconds:
a crash or outage may cause a temporary hold, and a partial charge can be lost
if the process crashes before settlement because expiry releases without
charging. Durable reconciliation via an outbox and retry worker requires
separate approval. Cancellation is tested with mocks; verify cancellation
propagation to a real provider once on staging.

Sentry removes `x-product-secret`, `x-api-key`, and `authorization` from
request headers on error and transaction events sent through the configured
Sentry client only; this is not a guarantee about other clients or systems.

### Clerk-only access check

`GET /platform/chat/access` is a new, separate contract for a Clerk session.
It resolves only the signed-in Clerk subject and returns exactly
`{"access":"ok"}` with status 200 for a linked, active subscription, including
when balance is zero. It does not determine `insufficient_credit`; that is
known only when a chat request is priced and reserved. It returns no user ID,
balance, email, expiry, or organization information. Query parameters are
ignored; request bodies and `x-product-id`, `x-product-secret`, or
`x-manager-user-id` headers are rejected. Responses use `Cache-Control:
no-store`; the endpoint shares the existing Clerk chat limiter.

| Status | Body |
| --- | --- |
| 400 | `{"error":"Product and Manager headers are not allowed","code":"mixed_auth"}` or `{"error":"Request body is not allowed"}` |
| 401 | `{"error":"Authentication required","code":"signed_out"}` |
| 402 | `{"error":"Link your Maxintel account to continue","code":"not_linked","reason":"not_linked"}` or `{"error":"An active Maxintel subscription is required","code":"billing_required","reason":"billing_required"}` |
| 429 | `{"error":"Too many chat requests","code":"rate_limited"}` with `Retry-After` seconds |
| 503 | `{"error":"Billing service is unavailable","code":"manager_unavailable"}` |

## Vercel deployment

Create a Vercel project rooted at the repository root. The included
`vercel.json` builds the workspace packages and routes requests to the Hono
server. Configure these values in Vercel's Environment Variables for each
target environment:

- `DATABASE_URL` — PostgreSQL connection string
- `CLERK_SECRET_KEY` and `CLERK_PUBLISHABLE_KEY`
- At least one provider API key (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
  `GOOGLE_GENERATIVE_AI_API_KEY`, `XAI_API_KEY`, or `DEEPSEEK_API_KEY`)
- `CHECKOUT_TOKEN_SECRET` — a stable, randomly generated secret for checkout
  links if browser checkout is enabled
- `PUBLIC_BASE_URL` — the public origin, for example
  `https://your-domain.example`
- `SENTRY_DSN` and `PLATFORM_ADMIN_KEY` if those features are enabled
- MTN MoMo credentials and the correct `MOMO_TARGET_ENVIRONMENT`,
  `MOMO_ENV`, `MOMO_CURRENCY`, and public `MOMO_CALLBACK_HOST` only if payments
  are enabled
- Safaricom Daraja `DARAJA_CONSUMER_KEY`, `DARAJA_CONSUMER_SECRET`,
  `DARAJA_SHORTCODE`, `DARAJA_PASSKEY`, and the publicly reachable HTTPS
  `DARAJA_CALLBACK_URL` to enable M-PESA STK Push in the checkout. Set
  `DARAJA_KES_PER_UGX` to the current KES-per-UGX exchange rate; bundle charges
  are converted and rounded up to the nearest whole KES.

After provisioning the database, apply committed migrations with:

```sh
bun run --filter @maxintel/database db:deploy
```

Do not use `db:push` or `db:migrate` as a production release step. Configure
the public domain and Clerk redirect/origin settings to match the deployment.
For CLI OAuth, also set `CLERK_FRONTEND_API` and `CLERK_OAUTH_CLIENT_ID`, and
allow the local callback URL `http://127.0.0.1:4001/callback` in the OAuth
provider configuration.

## Validation

CI checks the workspace build and type-check on Linux, macOS, and Windows.
Run `bun run type-check` and `bun run build:cli` locally before opening a PR.
