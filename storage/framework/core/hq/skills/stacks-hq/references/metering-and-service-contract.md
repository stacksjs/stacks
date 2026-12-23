# HQ Metering, Service Contract, StatusHQ Route Checks, and CommsHQ Setup

Deep reference for `stacks-hq`. Load when building an HQ service (`createHqService`, `createCounter`, `admitShared`, `reserveUsage`, `X-HQ-Usage`), customizing StatusHQ route monitoring, configuring CommsHQ DKIM sending domains, or verifying Stacks Free workspaces.

## Table of Contents

- [Metering: Counter, shared admission, reservations, and policies](#metering-counter-shared-admission-reservations-and-policies)
- [`X-HQ-Usage` response header](#x-hq-usage-response-header)
- [Service contract (`createHqService` & `buddy make:hq-service`)](#service-contract-createhqservice--buddy-makehq-service)
- [StatusHQ route monitoring and `.monitor()`](#statushq-route-monitoring-and-monitor)
- [CommsHQ sending domains, ReportsHQ licenses, and Stacks Free](#commshq-sending-domains-reportshq-licenses-and-stacks-free)

## Metering: Counter, shared admission, reservations, and policies

Import from `@stacksjs/hq/meter`:

- **Buffered counter (for high-throughput ingest):** `createCounter({ store: sqlCounterStore(db, { dialect }), period })` buffers deltas in memory and folds via additive SQL upsert every 10s so `record` and `admit` add zero DB round-trips. Periods: `'month'` (`YYYY-MM` UTC), `'day'` (`YYYY-MM-DD`), `{ anchorDay }`, or `['month', 'day']` (query charts via `dailyTotals`). Provision DDL via `usageCountersMigrationSql({ dialect })` or `ensureUsageCountersTable(db)` (older tables upgrading to daily periods need `usageCountersWidenPeriodSql`). `usageOf` returns `null` when unknown (not zero).
- **Multi-process admission:**
  - `admit(owner, meter, limit)`: per-process (approximate across instances).
  - `admitShared(...)` with `sharedStore: redisAdmissionStore(redis), leaseSize`: atomic `INCRBY` leases capped at the ceiling; supports batch `quantity` and `release(admission, unusedCount)`.
  - `reserveUsage(store, meter, quantity)` / `releaseUsage`: exact compare-and-set for sends (fails closed with `UsageQuotaError`; re-exported by `@stacksjs/newsletter`).
- **Policies (`evaluate(used, limit, policy)` -> `{ state: 'ok'|'warn'|'over'|'sampled', allowed, used, limit, ceiling }`):**
  - `SOFT_INGEST` (`'soft-ingest'`): accepts up to 120%, then deterministically samples 1-in-10 (never return non-2xx for ingest quota).
  - `HARD_SEND` (`'hard-send'`): 20% grace, then `allowed: false` (`enforceQuota` throws `QuotaExceededError`).
  - `HARD_REQUEST` (`'hard-request'`): strict cap, no grace.
  - `OVERAGE` (`'overage'`): never refuses, reports `overage` units for billing.
  - `quotaExceededResponse(errOrAdmission, { period, upgradeUrl })` builds the standard 429 (`Retry-After`, `X-HQ-Usage`, JSON body). `limit: null` is unlimited; `limit: 0` refuses immediately.

## `X-HQ-Usage` response header

Format: `meter;used;limit;state;upgrade=<percent-encoded-url>` (or `unlimited` for null limit). Build with `formatUsageHeader(...)` and parse safely with `parseUsageHeader(...)` (returns `null` on malformed input).

## Service contract (`createHqService` & `buddy make:hq-service`)

Scaffold new HQ services with `buddy make:hq-service <name>` (creates `app/Hq/{adapter,service}.ts`, `app/Actions/Hq/*Action.ts`, `routes/hq.ts`, `resources/views/cli/connect.stx`, migration, and `hqServiceContract` test).

- `createHqService(adapter)` handlers accept both Fetch `Request` and Stacks `EnhancedRequest` directly (no manual `hqRequest` wrapper needed).
- Standard routes: `POST /api/cli/connect` (`201 { code, approveUrl, confirmCode }`), `GET /api/cli/connect/{code}` (`pending` | `approved` with keys | `404 expired`), `GET /api/v1/usage` (Bearer read key).
- Confirmation code (6 chars derived from connect code) is owned by `@stacksjs/hq`: `buddy hq:connect` prints it, the approve page asks the user to type it (never displays it), and `approveConnect(code, user, typed)` rejects mismatches with `confirmation_mismatch`.
- Codes are single-use (10 min TTL), stored as SHA-256 hashes with approved keys encrypted under the code (`sqlConnectCodeStore(db)` + `connectCodesMigrationSql()`). Rate-limit `POST /api/cli/connect`.
- Contract test: `hqServiceContract('myhq', async () => ({ adapter, user }))` from `@stacksjs/hq/testing`; `createMemoryHqAdapter()` / `createFakeHqService()` (`@stacksjs/testing/hq`) for consumer tests.

## StatusHQ route monitoring and `.monitor()`

`buddy hq:connect statushq`, `buddy deploy` (when `STATUSHQ_KEY` is set), and `buddy hq:sync [--dry-run]` send a read-only check manifest built from `@stacksjs/hq/route-manifest`:

- Static pages (`GET` -> 2xx/3xx), parameterless `GET` routes (2xx/3xx/401/403), auth-protected routes (401/403/3xx/419 without creds), and validated writes (empty JSON -> 422/400/419/403/429). Parameterized routes, unvalidated writes, webhooks, `/__`, `logout`, `callback`, `export`, and `stream` are excluded.
- Override per route: `.monitor(false)`, `.monitor({ path: '/posts/1' })`, `.monitor({ expect: [404] })`.

## CommsHQ sending domains, ReportsHQ licenses, and Stacks Free

- **CommsHQ (`COMMSHQ_KEY` / `COMMSHQ_READ_KEY`):** auto-selects the `commshq` email driver in prod/staging unless `MAIL_MAILER` is explicitly set. `buddy hq:connect commshq` and `buddy deploy` additively publish CommsHQ ownership/DKIM DNS records (never modifying existing SPF/zone records). For multi-domain relay signing: `mail.send({ dkim: { domain, selector, privateKey }, envelopeFrom })`.
- **ReportsHQ (`REPORTSHQ_LICENSE`):** runs locally against the app's DB; license-only adapter returns `LicenseGrant` (`isLicenseGrant`), mounting connect routes without a usage endpoint.
- **Dashboard integration:** set `providers.logs` or `providers.errors` to `{ driver: 'hq' }` in `config/dashboard.ts`.
- **Stacks Free verification:** `buddy support:verify https://your-app.example` writes a public nonce to `public/.well-known/hq-support`; deploy it, then run `--confirm` within 10 minutes.
