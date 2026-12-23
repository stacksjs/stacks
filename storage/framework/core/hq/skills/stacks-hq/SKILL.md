---
name: stacks-hq
description: Use for HQ services (AnalyticsHQ, BugHQ, CommsHQ, LogHQ), metering, buddy hq:connect. Covers @stacksjs/hq.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# HQ Services (`@stacksjs/hq`)

`@stacksjs/hq` provides zero-dependency shared metering, service-connect contracts, usage readers, and connect-return helpers across Stacks HQ services. Each service keeps independent accounts, keys, plans, and billing.

## Disclosed References

Load only when your task touches that area:

- [Metering, Service Contract, StatusHQ Route Checks, and CommsHQ Setup](references/metering-and-service-contract.md) - `createCounter`/`admitShared`/`reserveUsage`/`evaluate` policies, `X-HQ-Usage` header, `createHqService` + `buddy make:hq-service`, StatusHQ `.monitor()` manifests, CommsHQ DKIM setup, ReportsHQ licenses, and `buddy support:verify`.

## Service-Specific Skills

- `stacks-bughq` - BugHQ error monitoring (`createBugHqReporter`, `config/monitoring.ts`)
- `stacks-loghq` - LogHQ structured log aggregation (`createLogHqTransport`, `config/logging.ts`)
- `stacks-commshq` - CommsHQ & Stacks Mail Server (`CommsHqDriver`, `StacksMailDriver`)
- `stacks-analyticshq` - AnalyticsHQ privacy-first web/app analytics (`config/analytics.ts`)
- `stacks-support` - HQ.support customer sessions and messenger (`@stacksjs/support`)

## Subpath Imports

- `@stacksjs/hq/meter` - `createCounter`, `sqlCounterStore`, `redisAdmissionStore`, `reserveUsage`, `evaluate`, `formatUsageHeader`, `parseUsageHeader`
- `@stacksjs/hq/service` - `createHqService`, `sqlConnectCodeStore`, `connectCodesMigrationSql`
- `@stacksjs/hq/connect-return` - `connectPath`, `connectReturn`, `withConnectReturn` (zero-dependency, safe in STX client scripts for post-login `/cli/connect?code=...` redirects)
- `@stacksjs/hq/client` - `createHqClient` (never throws; returns `{ ok: true, data }` or `HqUnavailable` with `reason`: `not_configured` | `unauthorized` | `timeout` | `network` | `http` | `bad_response`)
- `@stacksjs/hq/testing` - `hqServiceContract`, `createMemoryHqAdapter`, `createMemoryConnectCodeStore`

```ts
import { createHqClient } from '@stacksjs/hq/client'

const hq = createHqClient({ services })
const usage = await hq.getUsage('bughq') // also hq.logs.list(q), hq.issues.list(q)
if (usage.ok) render(usage.data)
```

## Connecting an App (`buddy hq:connect`)

```bash
buddy hq:connect bughq loghq --env production   # writes to .env AND encrypted .env.production
buddy hq:connect statushq                       # connect + sync read-only route monitors
buddy hq:sync --dry-run                         # preview StatusHQ route checks
buddy hq:status                                 # print usage, limits, and upgrade links
buddy make:hq-service <name>                    # scaffold a new HQ service + contract test
```

Always pass `--env production` (or `--env staging`) for deployed apps: `buddy deploy` reads `.env.<environment>`, never `.env`, and BugHQ/LogHQ/CommsHQ telemetry only runs in production/staging. Settings live under `config/services.ts` (`services.bughq`, `services.loghq`, etc.).

## Gotchas

- **Independent service boundaries:** every HQ service (`analyticshq`, `bughq`, `commshq`, `loghq`, `statushq`, `hq.support`) owns separate accounts, billing, and keys; connecting one never grants access to another.
- **Keep `*_KEY` and `*_READ_KEY` strictly server-side:** only explicit public site/project IDs belong in browser bundles.
- **Connect with `--env production` for deployed apps:** writing keys to `.env` alone never reaches production deploys or activates production-gated telemetry.
- **Use `@stacksjs/hq/connect-return`** rather than copying a local `resources/data/connect-return.ts` helper.
- **Counters are approximate by one flush interval (~10s):** use `reserveUsage` for strict send quotas and `admitShared` for multi-instance caps.
