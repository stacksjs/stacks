---
name: stacks-hq
description: Use for HQ services (AnalyticsHQ, BugHQ, CommsHQ, LogHQ), plan metering, X-HQ-Usage, buddy hq:connect/status. Covers @stacksjs/hq and config/services.ts.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# HQ services: metering, the service contract, readers

`@stacksjs/hq` holds what every Stacks HQ service (BugHQ, LogHQ, AnalyticsHQ,
StatusHQ, CommsHQ) must do the same way. The services stay separate: each keeps
its own accounts, keys, plans and billing. This package shares code, never
identity. It has no runtime dependencies; a database client or a store is
passed in.

Import from the subpath you need: `@stacksjs/hq/meter`, `@stacksjs/hq/service`,
`@stacksjs/hq/connect-return`, `@stacksjs/hq/client`, `@stacksjs/hq/testing`.

Use `@stacksjs/hq/connect-return` (`connectPath`, `connectReturn`, `withConnectReturn`)
for safe post-login redirects back to `/cli/connect?code=...` rather than copying a
local `resources/data/connect-return.ts` file (the subpath is zero-dependency and
safe to import in stx client scripts).

For service-specific setup, environment variables, and endpoints, read:
- `stacks-bughq`: BugHQ error monitoring (`createBugHqReporter`, `config/monitoring.ts`)
- `stacks-loghq`: LogHQ structured log aggregation (`createLogHqTransport`, `config/logging.ts`)
- `stacks-commshq`: CommsHQ and self-hosted Stacks Mail Server (`CommsHqDriver`, `StacksMailDriver`)
- `stacks-analyticshq`: AnalyticsHQ privacy-first web and app analytics (`config/analytics.ts`)

## Meter

Two primitives, chosen by who is waiting on the answer.

**Counter, for ingest.** `createCounter({ store })` buffers deltas in memory and
folds them into `usage_counters` on a timer (ten seconds by default). `record`
and `admit` never await and never query, so metering adds no round-trip to an
ingest route. The fold is an additive upsert computed by the database, so
several app instances converge on one total. A crash loses at most one flush
interval.

- `sqlCounterStore(db, { dialect })` is the store over `usage_counters`, keyed by
  (owner, meter, period). The period is `YYYY-MM` in UTC (`periodOf`) by default.
- `createCounter({ store, period })` takes `'month'`, `'day'` (`YYYY-MM-DD`,
  `dayPeriod`), `{ anchorDay }` for a billing cycle (`YYYY-MM@DD`,
  `anchoredPeriod`; in a month shorter than the anchor it starts on the last
  day) or a function. A list (`['month', 'day']`) records each unit into every
  period in one flush and admits against the first; `dailyTotals(store, owner,
  meter, from, to)` reads a per-day chart back. All boundaries are UTC. Tables
  made before daily periods need `usageCountersWidenPeriodSql({ dialect })`.
- `usageCountersMigrationSql({ dialect })` returns the table's DDL for a
  migration; `ensureUsageCountersTable(db)` provisions it explicitly. Nothing is
  written implicitly.
- `counter.admit(owner, meter, limit)` decides one event and counts it. Kept
  events count under `meter`, dropped ones under `droppedMeter(meter)`.
- `usageOf` answers `null` when nothing is known yet. Read that as "no reason to
  act", not as zero.

**Admission across processes.** `admit` decides from the process's own view, so
N processes can each spend a limit. Three modes:

- per process: `admit` - no round trip, approximate with several processes;
- shared store: `createCounter({ store, sharedStore: redisAdmissionStore(redis), leaseSize })`
  then `await admitShared(...)` - one atomic `INCRBY` per `leaseSize` units, leases
  cut at the ceiling so the processes together never admit past it, primed from
  the durable total so a restart cannot re-admit an account already over.
  Unreachable store: refused, or the per-process view with `sharedFailure: 'open'`.
  A trailing `quantity` (`admitShared(owner, meter, limit, policy, rows.length)`)
  admits a known-size job whole or not at all; `release(admission, n)` gives back
  the `n` units that never ran, from `admission.counted` stored with the job;
- `reserveUsage` - exact, one round trip per unit.

**Reservation, for sends.** `reserveUsage(store, meter, quantity)` and
`releaseUsage` are a compare-and-set against a `UsageQuotaStore`. They fail
closed with `UsageQuotaError` (`unavailable`, `invalid`, `exceeded`,
`contention`). `@stacksjs/newsletter` re-exports them unchanged.

**Policy.** `evaluate(used, limit, policy)` is pure and returns
`{ state, allowed, used, limit, ceiling }`. `used` includes the unit being
decided. Thresholds are computed in integers.

| State | Meaning |
|---|---|
| `ok` | under 80% of the allowance |
| `warn` | 80% or more, still inside it |
| `over` | allowance used up; the 20% grace is being spent, or a send is refused |
| `sampled` | an ingest meter past 120%, keeping one event in ten |

- `SOFT_INGEST` (`'soft-ingest'`): take everything to 120%, then keep every
  tenth event. The choice is deterministic. Never answer non-2xx for quota: an
  SDK would retry.
- `HARD_SEND` (`'hard-send'`): after the 20% grace `allowed` is false.
  `enforceQuota(meter, used, limit)` throws the typed `QuotaExceededError`.
- `HARD_REQUEST` (`'hard-request'`): a metered API on a capped plan. The unit
  that reaches the limit is taken, the next is refused. No grace.
- `OVERAGE` (`'overage'`): a metered API on a paid plan. Never refuses;
  `overage` on the evaluation is the units past the limit, for billing.
- `quotaExceededResponse(errorOrAdmission, { period, upgradeUrl })` is the 429:
  `Retry-After` to the next period, `X-HQ-Usage`, and
  `{ error: 'quota_exceeded', meter, used, limit, period, resetAt, upgradeUrl }`.
- A `null` limit is unlimited. A limit of `0` refuses the first send.

## The usage header

Every 2xx ingest response carries `X-HQ-Usage` (`USAGE_HEADER`):

```text
X-HQ-Usage: errors;412;500;warn;upgrade=https%3A%2F%2Fbughq.example%2Fpricing
```

The fields are `meter;used;limit;state;upgrade=<url>`. The limit is `unlimited`
for an unlimited meter, and the URL is percent-encoded. Build it with
`formatUsageHeader` and read it with `parseUsageHeader`, which answers `null`
for anything malformed instead of throwing.

```ts
const admission = counter.admit(project.owner_id, 'errors', limits.errors)
if (admission.accept)
  await store(event)
return new Response(null, {
  status: 202,
  headers: { [USAGE_HEADER]: formatUsageHeader({ ...admission, upgradeUrl }) },
})
```

## Service contract

To start a new service, run `buddy make:hq-service <name>` rather than writing
these files by hand: it generates `app/Hq/adapter.ts`, `app/Hq/service.ts`,
thin actions under `app/Actions/Hq/*Action.ts`, a clean 1-route-per-line
`routes/hq.ts` (rate limited, mounted at the root), the approve page
`resources/views/cli/connect.stx`, the tables' migration and a
`hqServiceContract` test that passes as generated. See the hq README.

`createHqService(adapter)` returns handlers a service delegates to from its
`app/Actions/Hq/*Action.ts` actions. They accept a Fetch `Request` **or** a
Stacks `EnhancedRequest` directly (reading `request.jsonBody` when the router
has already parsed the stream, and `request.getParam('code')` / `request.params`),
so no manual `hqRequest(request)` adapter is needed.

| Route | Answer |
|---|---|
| `POST /api/cli/connect` | `201 { code, approveUrl, confirmCode }` |
| `GET /api/cli/connect/{code}` | `{ status: 'pending' }`, or once approved `{ status: 'approved', project, ingestKey, readKey, dashboardUrl }`; `404 { status: 'expired' }` after that |
| `GET /api/v1/usage` | `{ meter, used, limit, period, state, upgradeUrl }[]`, authorised by `Authorization: Bearer <read key>` |

The adapter (`HqServiceAdapter`) is what the service implements: `approveUrl`,
`upgradeUrl`, `codes`, `provision`, `authenticateReadKey`, `usage`. The approve
page calls `describeConnect(code)` to show the app name and
`approveConnect(code, user, typed)` once a signed-in user confirms, where
`typed` is the confirmation code they entered.

An approve link can be minted by anyone for any app name, so approving on the
link alone would let a signed-in person be talked into handing over their keys.
The confirmation code is six characters derived from the connect code, and the
package owns both ends of it, so every service connects the same way:
`startConnect` answers it as `confirmCode` (`buddy hq:connect` prints it), and
`approveConnect` answers `{ ok: false, reason: 'confirmation_mismatch' }`,
provisioning nothing and leaving the code pending, until it is given what the
person typed. Do not add `confirmCode` or check it in the route yourself. The
approve page asks for the code and never renders it. Limit the attempts per
person in the route.

Codes are single-use and expire after ten minutes. A store holds only the
SHA-256 of a code, and the approved keys wait encrypted under a key derived from
the code, so the table never contains a pollable code or a readable key. Use
`sqlConnectCodeStore(db)` with `connectCodesMigrationSql()`, or
`createMemoryConnectCodeStore()` in tests. Rate-limit `POST /api/cli/connect` in
the service's router.

Run the shared contract against the real adapter:

```ts
import { hqServiceContract } from '@stacksjs/hq/testing'

hqServiceContract('bughq', async () => ({ adapter, user: await signedInUser() }))
```

`createMemoryHqAdapter()` is a complete in-memory service for an app's own tests.

## Client

`createHqClient({ services })` takes each service's own `url`, `readKey` and
`project`. Readers never throw into the caller: every failure is an
`HqUnavailable` value with a `reason` (`not_configured`, `unauthorized`,
`timeout`, `network`, `http`, `bad_response`).

```ts
const usage = await hq.getUsage('bughq')
if (usage.ok)
  render(usage.data)
```

- `getUsage(service)` reads `GET /api/v1/usage`.
- `logs.list(query)` reads LogHQ's `GET /api/projects/{project}/logs`.
- `issues.list(query)` reads BugHQ's `GET /api/projects/{project}/issues`.
- `AnalyticsReader`, `UptimeReader` and `CommsReader` are interfaces only; the
  package README lists the endpoint each service must expose first.

## Connecting an app

An app connects with `buddy hq:connect [service...]` (BugHQ and LogHQ when none
is named). For each service the command starts a connect, prints the approve
link and any confirmation code, opens the browser, waits for the approval, and
writes that service's keys to `.env`: `BUGHQ_KEY`, `BUGHQ_READ_KEY`,
`BUGHQ_PROJECT_ID`, `LOGHQ_KEY`, `LOGHQ_READ_KEY`, `LOGHQ_PROJECT_ID`. A key is
never printed. It then sends one test error and one test log and reads each
back with the read key. `--no-open` and `--no-verify` skip those steps, and a
service that answers 404 on the connect route is reported as not available yet
without failing the others.

`.env` is the dev server's file, and a deploy never reads it: `buddy deploy`
loads `.env.<environment>`, and the BugHQ reporter, the LogHQ transport and the
CommsHQ mail driver only run in production and staging. So connect with
`--env production` (or `--env staging`) for an app that deploys:

```bash
./buddy hq:connect bughq loghq --env production
```

The keys are then written to `.env` and to `.env.production`, and the success
line names both files. A file that already encrypts its values gets these
encrypted under the same key, a plain one stays plain, and one that does not
exist yet is created encrypted, since `.env.production` is a file an app
commits. Without the flag, an app that has a `.env.production` is told after
the connect that the keys are in `.env` only. `development`, `dev` and `local`
name `.env` itself, as they do for `buddy env:set --env`. `buddy
support:install` takes the same flag.

`config/services.ts` lists each service's URL, keys and project, as
`services.bughq`, `services.loghq` and so on. `config/logging.ts` and
`config/monitoring.ts` take their LogHQ and BugHQ settings from it.
`buddy hq:status` prints used, limit, period and state
for every connected service, with the upgrade link from 80% of an allowance.

## StatusHQ checks an app's routes

Connecting StatusHQ sends it the app's routes, and it checks them as one
monitor. `buddy hq:connect statushq` syncs once connected, `buddy deploy`
syncs again after a production release when `STATUSHQ_KEY` is set, and
`buddy hq:sync` does it by hand (`--dry-run` lists every check and every route
left out, with the reason, and sends nothing).

The checks come from what the router knows (`@stacksjs/hq/route-manifest`), and
none can change data:

| Route | What is asked | Passes on |
|---|---|---|
| A page (`resources/views`) | `GET` | 2xx, 3xx |
| `GET`, no path parameters | `GET` | 2xx, 3xx, 401, 403 |
| Behind `auth`, `can`, `role`, ... | the request with no credentials | 401, 403, 3xx (419 on a write) |
| A write whose action has a required validation | an empty JSON body | 422, 400, 419, 403, 429 |

Left out: a path with parameters, a write with no validation or one an empty
body would pass, a webhook, a `/__` framework route, and paths such as
`logout`, `callback`, `export` and `stream`. A route says otherwise itself:

```ts
route.get('/reports/rebuild', 'Actions/RebuildAction').monitor(false)
route.get('/posts/{id}', 'Actions/PostShowAction').monitor({ path: '/posts/1' })
route.get('/beta', 'Actions/BetaAction').monitor({ expect: [404] })
```

`expect` never turns a write into a check that may succeed: StatusHQ refuses
one, whatever sent it.

ReportsHQ is the odd one out: it runs inside the app against the app's own
database, so it has no ingest or read key and meters nothing. Its entry is
`services.reportshq` with a `license` from `REPORTSHQ_LICENSE`, which
`buddy hq:status` checks offline (shape only) and never prints.
`buddy hq:connect reportshq` runs the same approval and writes the licence to
`REPORTSHQ_LICENSE`, with nothing to send or read back.

A licence-only service answers a `LicenseGrant` (`{ project, licenseKey,
dashboardUrl }`) from `provision` and leaves `authenticateReadKey` and `usage`
off its adapter. `createHqService` then mounts the two connect routes and no
usage route. `isLicenseGrant` tells the two kinds of approved answer apart.

CommsHQ gives an app a send key (`COMMSHQ_KEY`) and a read key
(`COMMSHQ_READ_KEY`). With the key set, the app's mail goes out through
CommsHQ in production and staging without naming a mailer: the `commshq`
driver in `@stacksjs/email` posts to `/api/v1/send`. An app that sets
`MAIL_MAILER` keeps what it set, and a key in a developer's `.env` sends
nothing from a local run.

After the connect, and again on every `buddy deploy`, the framework sets up
the app's sending domain (`buddy/src/commshq-domain.ts`): it registers the
domain of `MAIL_FROM_ADDRESS`, else of `APP_URL`, with CommsHQ, publishes the
ownership and DKIM records CommsHQ answers through the project's own DNS
provider, and asks CommsHQ to verify them. Publishing is additive: a record is
created when it is missing, and nothing else in the zone is changed or removed,
the app's SPF record included. Mail sent this way is authenticated by its DKIM
signature, made with the app domain's own key, so the app's SPF plays no part.
Until the domain verifies, CommsHQ sends from an address of its own under the
app's name, with replies going to the app.

A service that sends on behalf of other domains signs each message itself:
`mail.send({ dkim: { domain, selector, privateKey }, envelopeFrom })`. The SMTP
driver signs the bytes it sends (`signDkim` in `@stacksjs/email`) and uses
`envelopeFrom` as the envelope sender, so the mail server only relays and needs
no key for the domain.

The dashboard's Logs and Errors sections read LogHQ and BugHQ when
`config/dashboard.ts` sets `providers.logs` or `providers.errors` to
`{ driver: 'hq' }`.

In tests, `createFakeHqService()` and `fakeHqFetch()` from
`@stacksjs/testing/hq` stand in for a service: the contract routes, ingest and
the two project readers, with no port.

## Limits

- The counter is approximate by one flush interval per instance. Use a
  reservation where an exact bound matters.
- After a restart the first event per owner is decided from zero while the
  durable total loads behind it.
- This package does not create accounts, sign anyone in, or share keys between
  services.

## Stacks Free deployment verification

`buddy support:verify https://your-app.example` starts an HQ.support challenge
using the project's server integration key. It writes only the public nonce
document to `public/.well-known/hq-support` and a pending record to ignored
`storage/framework/runtime/support-verification.json`. Deploy the document, then
run the same command with `--confirm` within ten minutes. No consumer deployment
is started implicitly. The configured native static server serves the proof;
JSON and octet-stream MIME types are accepted at the exact well-known path.

The service checks public HTTPS ownership, a confirmed Buddy connection, the
challenge expiry and one free workspace per owning account. Framework metadata is
a self-reported eligibility signal, not an unforgeable attestation. Free includes
2 agents, 100 monthly conversations with 20% grace, 10 hosted text AI conversations,
300 MB storage and 10 MB per file. Keep all integration keys server-side.

## Gotchas

- Every HQ service (`analyticshq`, `bughq`, `commshq`, `loghq`, `statushq`, `hq.support`) owns independent accounts, billing, and keys; connecting one never grants access to another.
- Keep `*_KEY` and `*_READ_KEY` strictly server-side; only explicit public site/project IDs belong in browser bundles.
- Production/staging telemetry is gated by the shared environment gate; having credentials in `.env` alone does not authorize sending local or CI events.
- Do not write app-local connect-return shims; use `@stacksjs/hq/connect-return`.
