# @stacksjs/hq

What every Stacks HQ service does the same way: counting usage against a plan
allowance, the connect and usage endpoints, and the typed readers an app uses to
call a service.

The services stay separate. BugHQ, LogHQ, AnalyticsHQ, StatusHQ, CommsHQ, HQ.support and MapsHQ each
keep their own accounts, keys, plans and billing; there is no central account
and no shared login. This package shares code, never identity.

It has no runtime dependencies. A database client or a store is always passed
in, so the same code runs in a service, in a test and in an app.

| Entrypoint | For |
|---|---|
| `@stacksjs/hq/meter` | a service counting usage and deciding what to accept |
| `@stacksjs/hq/service` | a service mounting the connect and usage endpoints |
| `@stacksjs/hq/client` | an app reading a service with its read key |
| `@stacksjs/hq/testing` | the contract suite and an in-memory service |
| `@stacksjs/hq/registry` | the one list of services: names, labels, URLs and env keys |

## Adding a service

Every list of services derives from `HQ_SERVICE_REGISTRY` in
`src/registry.ts`: the `HqServiceName` type, `buddy hq:connect`'s descriptors
and env keys, the `config/services.ts` defaults and the dashboard labels. A new
service is one entry there, plus its `.env` lines in `config/env.ts` and
`.env.example` and its entry in the app's `config/services.ts`.
`tests/registry-drift.test.ts` fails when anything else lists services by hand.

## Meter

### Counter (ingest)

```ts
import { createCounter, formatUsageHeader, sqlCounterStore, USAGE_HEADER } from '@stacksjs/hq/meter'

// `dialect: 'auto'` asks the database on first use: right for an app whose
// connection (SQLite locally, Postgres in production) is decided at runtime.
const counter = createCounter({ store: sqlCounterStore(db, { dialect: 'auto' }) })

route.post('/errors', async (request) => {
  const admission = counter.admit(project.owner_id, 'errors', limits.errors)
  if (admission.accept)
    await store(event)
  // Always 2xx. A refusal would only make the SDK retry.
  return new Response(null, {
    status: 202,
    headers: { [USAGE_HEADER]: formatUsageHeader({ ...admission, upgradeUrl }) },
  })
})
```

`record` and `admit` touch memory and return; they never await and never query.
A timer folds the buffered deltas into `usage_counters` every ten seconds with an
additive upsert, so any number of instances converge on one total. A crash loses
at most one interval of counts.

The table is keyed by `(owner, meter, period)`, the period being `YYYY-MM` in
UTC. Put `usageCountersMigrationSql({ dialect })` in a migration, or call
`ensureUsageCountersTable(db)`. Nothing is created implicitly.

`admit` counts a kept event under `meter` and a dropped one under
`droppedMeter(meter)` (`errors.dropped`), so the reported usage is what was
stored while the one-in-ten sequence still advances on every event received.

### Admission (request APIs)

A request API decides before the work runs and bills only work that happened.
`admitShared(owner, meter, limit, 'hard-request')` counts the unit against
totals every process shares (`sharedStore: redisAdmissionStore(redis)`), so N
processes together never pass the limit. When the request then fails, or turns
out to cost nothing, `release(admission)` gives the unit back, from the periods
it was counted in, and other processes may spend it.

```ts
const admission = await counter.admitShared(team.id, 'requests', limits.requests, 'hard-request')
if (!admission.accept)
  return quotaExceededResponse(admission, { upgradeUrl })
const response = await handle(request)
if (response.status >= 400)
  counter.release(admission)
```

Work whose size is known before it runs, such as a batch of rows, is admitted
whole: `admitShared(owner, meter, limit, 'hard-request', rows.length)` takes
every unit with one atomic increment or refuses them all, so a batch cannot
start and then run past the limit. `release(admission, n)` gives back the `n`
units that never ran, and a later call can give back more, never past what was
taken. `admission.counted` is plain data. A queue worker that finishes the work
in another process can store it with the job and release from that.

```ts
const admission = await counter.admitShared(team.id, 'requests', limits.requests, 'hard-request', rows.length)
if (!admission.accept)
  return quotaExceededResponse(admission, { upgradeUrl })
await BatchJob.dispatch({ rows, counted: admission.counted })
// later, in the worker, for the rows that never ran:
counter.release({ meter: 'requests', accept: true, counted }, unprocessed)
```

`counter.buffered(ownerPrefix?)` lists the units counted in this process and not
yet stored. A report that reads stored rows straight from the database adds
them, so it matches `read` without a query per owner.

Tests that empty the store under a long-lived counter call `counter.reset()`
afterwards: it forgets buffered units, known totals and leases without writing.

### Reservation (sends)

`reserveUsage(store, meter, quantity)` and `releaseUsage(store, reservation)`
are a compare-and-set over a `UsageQuotaStore` you implement with `read` and
`compareAndSet`. They never overbook under concurrency and fail closed with
`UsageQuotaError`. To give a send its grace, store `graceCeiling(limit,
HARD_SEND)` as the snapshot's limit.

### Policy

`evaluate(used, limit, policy)` is pure. `used` includes the unit being decided.

| Policy | Up to the limit | Limit to 120% | Past 120% |
|---|---|---|---|
| `SOFT_INGEST` | `ok`, then `warn` from 80% | `over`, accepted | `sampled`, one in ten accepted |
| `HARD_SEND` | `ok`, then `warn` from 80% | `over`, accepted | `over`, refused |

`enforceQuota(meter, used, limit)` throws `QuotaExceededError` (code
`quota_exceeded`, with `meter`, `used`, `limit`, `upgradeUrl`) when a send is
refused. A `null` limit is unlimited.

### The usage header

```text
X-HQ-Usage: errors;412;500;warn;upgrade=https%3A%2F%2Fbughq.example%2Fpricing
```

`meter;used;limit;state;upgrade=<url>`. The limit is `unlimited` for an
unlimited meter and the URL is percent-encoded. `parseUsageHeader` answers
`null` for anything malformed.

## Service

```ts
// routes/hq.ts
import { createHqService, sqlConnectCodeStore } from '@stacksjs/hq/service'

const hq = createHqService({
  service: 'bughq',
  approveUrl: code => `https://bughq.example/cli/connect?code=${code}`,
  upgradeUrl: 'https://bughq.example/pricing',
  codes: sqlConnectCodeStore(db, { dialect: 'auto' }),
  provision: (user, { app }) => createOrReuseProject(user, app),
  authenticateReadKey: key => principalForReadKey(key),
  usage: principal => [{ meter: 'errors', used: usedBy(principal.owner), limit: limitFor(principal.owner) }],
})

for (const { method, path, handler } of hq.routes)
  route[method.toLowerCase()](path, handler).skipCsrf()
```

| Route | Answer |
|---|---|
| `POST /api/cli/connect` | `201 { code, approveUrl, confirmCode }` |
| `GET /api/cli/connect/{code}` | `200 { status: 'pending' }`; once approved `200 { status: 'approved', project, ingestKey, readKey, dashboardUrl }`, exactly once; otherwise `404 { status: 'expired' }` |
| `GET /api/v1/usage` | `200 { meter, used, limit, period, state, upgradeUrl }[]`; `401` without a valid `Authorization: Bearer <read key>` |

A service that takes no data from the app, because its product runs inside the
app, has no keys to hand over. It answers a `LicenseGrant`
(`{ project, licenseKey, dashboardUrl }`) from `provision` and leaves
`authenticateReadKey` and `usage` off its adapter. An approved poll then
carries `licenseKey` in place of the two keys, `routes` holds the two connect
routes only, and the usage handler answers `404`.

The approve page is the service's own. It calls `hq.describeConnect(code)` to
show which app is asking and `hq.approveConnect(code, user, typed)` when the
signed-in user confirms, where `typed` is the confirmation code they entered.

Somebody who opens the approve link signed out has to sign in first, and has
to land back on the approve page afterwards: a sign-in that ends on the
dashboard reads as the connect having worked, and the terminal times out.
`@stacksjs/hq/connect-return` is the link and its check, with no imports, so a
page's client script can use it:

```ts
import { connectReturn, withConnectReturn } from '@stacksjs/hq/connect-return'

// The approve page, signed out: /login?next=%2Fcli%2Fconnect%3Fcode%3D...
const signInHref = withConnectReturn('/login', code)

// The sign-in page, after a successful sign-in.
navigate(connectReturn(route.query.next) || '/dashboard')
```

`connectReturn` answers the path only when it is exactly `/cli/connect?code=`
with a well-formed code, and an empty string for anything else, so a `next`
written by a stranger is never followed.

An approve link can be minted by anyone for any app name, so approving on the
link alone would let a signed-in person be talked into handing over their keys.
The confirmation code is six characters derived from the connect code, and the
package owns both ends of it, so every service connects the same way:
`startConnect` answers it as `confirmCode` beside `code` and `approveUrl`
(`buddy hq:connect` prints it), and `approveConnect` answers
`{ ok: false, reason: 'confirmation_mismatch' }`, provisioning nothing and
leaving the code pending, until it is given what the person typed. The approve
page asks for the code and never renders it. Limit the attempts per person in
the route.

Codes are single-use and live ten minutes (`codeTtlMs`). A store only ever sees
the SHA-256 of a code, and approved keys wait encrypted under a key derived from
the code itself, so a copy of the table yields neither a code that can be polled
nor a key. `connectCodesMigrationSql()` is the table for `sqlConnectCodeStore`.

The handlers do not rate-limit. Put a limit on `POST /api/cli/connect` in the
router.

### Scaffolding a service

`buddy make:hq-service <name>` writes the service side of a new HQ app, wired
to Stacks and passing the contract suite as generated:

| File | What it is |
|---|---|
| `app/Hq/adapter.ts` | The `HqServiceAdapter`: creates or reuses the project named after the connecting app, mints its keys, resolves read keys, reports usage. No database code: it takes a `ProjectStore`, and `createMemoryProjectStore()` is one for tests |
| `app/Hq/service.ts` | The adapter wired up: projects in `hq_projects`, keys as Stacks API keys (`<name>.ingest` and `<name>.read` scopes, stored hashed), codes in `hq_connect_codes`, usage from a `createCounter` over `usage_counters`, and the `METERS` the service sells |
| `routes/hq.ts` | `POST /api/cli/connect`, `GET /api/cli/connect/{code}`, `GET /api/v1/usage`, and the approve page's `describe` and `approve` routes behind `auth`. Every route is rate limited. Mounted at the root in `app/Routes.ts` |
| `resources/views/cli/connect.stx` | The approve page: sends a signed-out visitor to sign in and back (`withConnectReturn`), shows which app is asking, and asks for the confirmation code from the terminal without ever showing it |
| `database/migrations/<timestamp>-create-hq-service-tables.sql` | `connectCodesMigrationSql()`, `hq_projects` and `usageCountersMigrationSql()` in the app's dialect |
| `tests/hq-service.test.ts` | `hqServiceContract` against the adapter with in-memory stores |

Files the app already has are kept (`--force` rewrites them, `--dry-run` lists
them). Afterwards: `./buddy migrate`, edit `METERS`, protect write routes with
`.middleware('api:<name>.ingest')`, and add the service to `src/registry.ts`
(see "Adding a service") so apps can `buddy hq:connect <name>`.

The contract the files implement, in one place:

- **connect**: `POST /api/cli/connect` answers a code, the approve URL, and a
  confirmation code for the terminal only.
- **approve**: a signed-in person on the approve page types that confirmation
  code; `approveConnect` provisions nothing until it matches.
- **collect**: the CLI polls `GET /api/cli/connect/{code}` and receives the
  project and its keys exactly once.
- **usage**: `GET /api/v1/usage` with `Authorization: Bearer <read key>`
  answers every meter's standing; ingest responses carry the same state per
  request in `X-HQ-Usage` (`formatUsageHeader`, see "The usage header").

### Contract suite

```ts
import { hqServiceContract } from '@stacksjs/hq/testing'

hqServiceContract('bughq', async () => ({ adapter, user: await signedInUser() }))
```

It covers code issue, hashing at rest, pending, approval, single use under
concurrent polls, expiry, project reuse, read-key refusal (including the ingest
key) and the usage shape. `createMemoryHqAdapter()` passes it and doubles as a
stand-in service for an app's tests.

A licence-only adapter runs the same suite. There it checks that an approved
poll carries a licence and no keys, and that the service has no usage route.

## Client

```ts
import { createHqClient } from '@stacksjs/hq/client'

const hq = createHqClient({
  services: {
    bughq: { url: env.BUGHQ_URL, readKey: env.BUGHQ_READ_KEY, project: env.BUGHQ_PROJECT },
    loghq: { url: env.LOGHQ_URL, readKey: env.LOGHQ_READ_KEY, project: env.LOGHQ_PROJECT },
  },
})

const usage = await hq.getUsage('bughq')
if (usage.ok)
  usage.data // UsageReport[]
else
  usage.reason // 'not_configured' | 'unauthorized' | 'timeout' | 'network' | 'http' | 'bad_response'
```

A reader never throws into the caller. A service that is down, slow (three
seconds by default) or not configured costs the page one panel.

### Readers and the endpoints behind them

| Reader | Status | Endpoint |
|---|---|---|
| `getUsage(service)` | implemented | `GET /api/v1/usage`, mounted from `@stacksjs/hq/service` |
| `logs.list(query)` | implemented | LogHQ `GET /api/projects/{project}/logs` with `level`, `channel`, `environment`, `trace`, `request`, `q`, `before`, `limit`; answers `{ logs, nextCursor }` |
| `support.conversations(query)` | implemented | HQ.support `GET /api/v1/projects/{project}/conversations` with `status`, `before`, `limit`; answers `{ conversations, nextCursor }` |
| `issues.list(query)` | implemented | BugHQ `GET /api/projects/{project}/issues` with `status`; answers `{ issues }` |
| `analytics.summary(query)` | implemented | AnalyticsHQ `GET /api/v1/sites/{site}/summary?from&to` answering `{ pageviews, visitors, topPages: { path, pageviews }[] }` |
| `uptime.monitors()` | implemented | StatusHQ `GET /api/v1/monitors` answering `{ monitors: { id, name, url, status, uptimePercent, lastCheckedAt }[] }` |
| `comms.summary()` | implemented | CommsHQ `GET /api/v1/summary` answering `{ sent, delivered, bounced, contacts }` for the current period |

The implemented project readers accept the read key as a bearer token and
answer `404` (not `401`) for a key that does not open the project, which the
client reports as `reason: 'http'` with `status: 404`.

### MapsHQ

Geocoding, address typeahead, routing and tiles. Connect with
`buddy hq:connect mapshq`. It writes `MAPSHQ_KEY`, `MAPSHQ_READ_KEY` and
`MAPSHQ_PROJECT_ID` to `.env`, and `config/services.ts` reads `MAPSHQ_URL`
(default `https://mapshq.org`) beside them. `buddy hq:status` and
`getUsage('mapshq')` read its meters with the read key.

### HQ.support

Connect with `buddy support:install` (or `buddy hq:connect supporthq`). It uses
HQ.support's approval page and confirmation code, writes `SUPPORTHQ_KEY`,
`SUPPORTHQ_READ_KEY` and `SUPPORTHQ_PROJECT_ID` to `.env`, then verifies summary
access. It never creates a customer conversation. `buddy hq:connect` without
arguments continues to select BugHQ and LogHQ.

`config/services.ts` reads `SUPPORTHQ_URL` (default `https://hq.support`) and
those credentials. Both keys stay on the server. The URL and project id are
public configuration; use a server-issued customer session for the widget.
`buddy support:doctor` checks that all settings exist and reads usage and one
summary. It does not prove the write key works or that deployment ownership
has been verified. That challenge belongs to HQ.support's approval flow.

The support reader returns `{ conversations, nextCursor }`. Each summary has
`id`, `subject`, `status`, `customerId`, `updatedAt` and `unreadCount`. The wire
keys are `customer_id`, `updated_at` and `unread_count`; no message bodies or
customer details are requested. The service scopes every read to the project
and bearer read key. An unreadable project returns 404.

`buddy hq:status` displays the service's usage meters, including conversation,
AI and attachment meters when provided. Wallet balance and spending controls
remain in HQ.support; the shared usage contract does not define a wallet API.
Documentation synchronization and migration import commands are not registered
until their service contracts exist.
