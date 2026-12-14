---
name: stacks-loghq
description: Use for LogHQ structured log aggregation - buddy hq:connect loghq, createLogHqTransport, dashboard logs, archive APIs. Covers config/logging.ts and config/services.ts.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# LogHQ Integration in Stacks

LogHQ (`https://loghq.org`) is Stacks' native structured log ingestion, search, and analytics service. It attaches directly to `@stacksjs/logging` via `createLogHqTransport` with asynchronous batching and zero impact on request latency.

## Quick Setup

1. Ensure `config/services.ts` defines `loghq`:

```ts
loghq: {
  url: env.LOGHQ_BASE_URL || 'https://loghq.org',
  key: env.LOGHQ_KEY || undefined,
  readKey: env.LOGHQ_READ_KEY || undefined,
  project: env.LOGHQ_PROJECT_ID || undefined,
},
```

2. Wire the transport in `config/logging.ts`:

```ts
import type { LogHqLoggingOptions, LoggingConfig } from '@stacksjs/types'
import { env, initializeIntegration, REMOTE_TELEMETRY_ENVIRONMENTS } from '@stacksjs/env'
import { createLogHqTransport } from '@stacksjs/logging/loghq'
import { storagePath } from '@stacksjs/path'
import services from './services'

const loghq = {
  key: services.loghq.key,
  baseUrl: services.loghq.url,
  project: env.LOGHQ_PROJECT || env.APP_NAME,
  // Optional: the channel of every entry that names none (a `struct` event names its own).
  channel: 'checkout',
  level: 'info',
  environments: REMOTE_TELEMETRY_ENVIRONMENTS,
} satisfies LogHqLoggingOptions

const loghqInit = loghq.key
  ? initializeIntegration(loghq, ({ environment }) => createLogHqTransport({ ...loghq, environment }))
  : null

export default {
  logsPath: storagePath('logs/stacks.log'),
  deploymentsPath: storagePath('logs/deployments.log'),
  loghq,
  transports: loghqInit?.initialized ? [loghqInit.value] : [],
} satisfies LoggingConfig
```

3. Connect the app and verify ingest + readback:

```bash
./buddy hq:connect loghq
./buddy hq:status
```

`buddy hq:connect loghq` writes `LOGHQ_KEY`, `LOGHQ_READ_KEY`, and `LOGHQ_PROJECT_ID` to `.env`, ships a test log record, and verifies it via the read API.

The transport only runs in production and staging, and a deploy reads `.env.production`, never `.env`. Connect with `--env production` so the keys are written there too (encrypted when that file encrypts its values):

```bash
./buddy hq:connect loghq --env production
```

## Environment Variables

| Variable | Purpose | Scope |
| --- | --- | --- |
| `LOGHQ_BASE_URL` | Service origin (defaults to `https://loghq.org`) | Server |
| `LOGHQ_KEY` | Ingest key for shipping structured logs | Server secret |
| `LOGHQ_READ_KEY` | Read key for querying logs and usage | Server-only secret |
| `LOGHQ_PROJECT_ID` | LogHQ project identifier | Server |
| `LOGHQ_PROJECT` | Optional human-readable project label | Server |

`createLogHqTransport` buffers in memory and flushes asynchronously on a timer and on `beforeExit`. It only runs in `REMOTE_TELEMETRY_ENVIRONMENTS` (`production`, `staging`).

## Dashboard & Programmatic Access

- Enable LogHQ in `config/dashboard.ts` by setting `providers.logs = { driver: 'hq' }`.
- Query logs server-side with `@stacksjs/hq/client`:

```ts
import { createHqClient } from '@stacksjs/hq/client'
import services from '~/config/services'

const hq = createHqClient({ services })
const logs = await hq.logs.list({ limit: 50 })
const usage = await hq.getUsage('loghq')
```

## Service Endpoints (`loghq.org`)

- `POST /api/cli/connect` and `GET /api/cli/connect/{code}`: CLI approval handshake.
- `GET /api/v1/usage`: Monthly log volume allowance (`Authorization: Bearer <LOGHQ_READ_KEY>`).
- `GET /api/projects/{projectId}/logs`: Paginated log query.
- `GET /api/projects/{projectId}/analytics/{volume,levels,facets}`: Log volume, severity breakdown, and facet aggregations.
- `GET /api/projects/{projectId}/archive/{status,search}`: Long-term archive status and search.

## Gotchas

- Keep `LOGHQ_KEY` and `LOGHQ_READ_KEY` server-only; LogHQ transport is imported from `@stacksjs/logging/loghq`.
- Always call `await log.flush()` (or `log.exit()`) before explicit `process.exit()` in CLI commands or short-lived workers so buffered LogHQ batches ship before termination.
- Sensitive keys are scrubbed before reaching transports unless `scrub.enabled: false` (which violates compliance checks); do not disable scrubbing to debug payloads.
