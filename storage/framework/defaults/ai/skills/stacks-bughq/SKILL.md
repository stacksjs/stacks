---
name: stacks-bughq
description: Use when configuring, connecting, or querying BugHQ error monitoring in a Stacks application. Covers config/services.ts, config/monitoring.ts, createBugHqReporter, buddy hq:connect bughq, GitHub Actions production secrets, dashboard error views, and BugHQ ingest/issue APIs.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# BugHQ Integration in Stacks

BugHQ (`https://bughq.org`) is Stacks' native error tracking and issue triage service. It integrates directly with `@stacksjs/error-handling/bughq`, `@stacksjs/hq`, and the Stacks Admin Dashboard with zero third-party SDKs.

## Quick Setup

1. Ensure `config/services.ts` defines `bughq`:

```ts
bughq: {
  url: env.BUGHQ_HOST || 'https://bughq.org',
  key: env.BUGHQ_KEY || undefined,
  readKey: env.BUGHQ_READ_KEY || undefined,
  project: env.BUGHQ_PROJECT_ID || undefined,
},
```

2. Wire the reporter in `config/monitoring.ts`:

```ts
import type { BugHqMonitoringOptions, MonitoringConfig } from '@stacksjs/types'
import { createDatabaseErrorReporter } from '@stacksjs/database/error-reporter'
import { createBugHqReporter } from '@stacksjs/error-handling/bughq'
import { env, initializeIntegration, REMOTE_TELEMETRY_ENVIRONMENTS } from '@stacksjs/env'
import services from './services'

const bughq = {
  key: services.bughq.key,
  dsn: env.BUGHQ_DSN,
  host: services.bughq.url,
  project: env.BUGHQ_PROJECT || services.bughq.project,
  release: env.BUGHQ_RELEASE || undefined,
  environments: REMOTE_TELEMETRY_ENVIRONMENTS,
} satisfies BugHqMonitoringOptions

const bughqInit = bughq.key || bughq.dsn
  ? initializeIntegration(bughq, ({ environment }) => createBugHqReporter({ ...bughq, environment }))
  : null

export default {
  enabled: true,
  bughq,
  reporters: [
    createDatabaseErrorReporter(),
    ...(bughqInit?.initialized ? [bughqInit.value] : []),
  ],
} satisfies MonitoringConfig
```

3. Connect the app and verify ingest + readback:

```bash
./buddy hq:connect bughq
./buddy hq:status
```

`buddy hq:connect bughq` writes `BUGHQ_KEY`, `BUGHQ_READ_KEY`, and `BUGHQ_PROJECT_ID` to `.env`, sends a synthetic test error, and reads it back via the read key.

## Environment Variables

| Variable | Purpose | Scope |
| --- | --- | --- |
| `BUGHQ_HOST` | Service origin (defaults to `https://bughq.org`) | Server + optional browser |
| `BUGHQ_KEY` | Project ingest key for reporting errors | Server / build |
| `BUGHQ_READ_KEY` | Project read key for dashboard and CLI queries | Server-only secret |
| `BUGHQ_PROJECT_ID` | BugHQ project identifier | Server |
| `BUGHQ_DSN` | Optional DSN override | Server |
| `BUGHQ_RELEASE` | Optional release/commit SHA tag | Server |

`createBugHqReporter` only activates in `REMOTE_TELEMETRY_ENVIRONMENTS` (`production`, `staging`), so local dev and test runs never pollute production issues.

## Dashboard & Programmatic Access

- Enable BugHQ in `config/dashboard.ts` by setting `providers.errors = { driver: 'hq' }`.
- Read issues server-side with `@stacksjs/hq/client`:

```ts
import { createHqClient } from '@stacksjs/hq/client'
import services from '~/config/services'

const hq = createHqClient({ services })
const issues = await hq.issues.list({ limit: 25 })
const usage = await hq.getUsage('bughq')
```

## Service Endpoints (`bughq.org`)

- `POST /api/cli/connect` and `GET /api/cli/connect/{code}`: CLI approval handshake.
- `GET /api/v1/usage`: Monthly error allowance (`Authorization: Bearer <BUGHQ_READ_KEY>`).
- `GET /api/projects/{projectId}/issues`: List triaged issues.
- `PUT /api/projects/{projectId}/repository`: Link GitHub repo for autofix workflows.
- Every 2xx ingest response returns `X-HQ-Usage: errors;used;limit;state;upgrade=<url>`.
