---
name: stacks-bughq
description: Use for BugHQ error monitoring - buddy hq:connect bughq, createBugHqReporter, production secrets, and ingest/issue APIs. Covers config/services.ts and config/monitoring.ts.
disable-model-invocation: true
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

The reporter only runs in production and staging, and a deploy reads `.env.production`, never `.env`. Connect with `--env production` so the keys are written there too (encrypted when that file encrypts its values):

```bash
./buddy hq:connect bughq --env production
```

## What reaches BugHQ

Everything goes through `report()` from `@stacksjs/logging`, which writes the error log line and hands the error to every registered reporter:

- a request that fails with a 5xx or an uncaught throw (a request's 4xx is logged at debug and not reported);
- a queued job that fails for good, on every queue driver, with `job`, `jobId`, `queue`, `connection`, `attempts`, `maxAttempts` and the dispatching request's `trace_id`. Attempts that will be retried are not reported;
- a scheduled task that fails, with `task` and `expression`, whether or not it has `withErrorHandler()`;
- your own `report(error, { label, context })` calls.

Each event carries the ambient log context (`trace_id`, `shareContext()`, `withLogContext()`) under the caller's context, so an issue joins to its logs. When log scrubbing is on, the context is scrubbed the same way a log line is before it leaves the process.

## Environment Variables

| Variable | Purpose | Scope |
| --- | --- | --- |
| `BUGHQ_HOST` | Service origin (defaults to `https://bughq.org`) | Server + optional browser |
| `BUGHQ_KEY` | Project ingest key for reporting errors | Server / build |
| `BUGHQ_READ_KEY` | Project read key for dashboard and CLI queries | Server-only secret |
| `BUGHQ_PROJECT_ID` | BugHQ project identifier | Server |
| `BUGHQ_UPLOAD_TOKEN` | Uploads browser source maps, during `buddy deploy` and from the running app | Server-only secret |
| `BUGHQ_DSN` | Optional DSN override | Server |
| `BUGHQ_RELEASE` | Optional override for the release tag | Server |
| `APP_RELEASE` | Deployed Git commit, set by Buddy on box and Fly deployments | Server |
| `APP_RELEASE_ID` | The box release directory name or Fly image tag | Server |

`createBugHqReporter` only activates in `REMOTE_TELEMETRY_ENVIRONMENTS` (`production`, `staging`), so local dev and test runs never pollute production issues.

## Readable browser stack traces

With `monitoring.browser.bughq` configured and `BUGHQ_UPLOAD_TOKEN` set, BugHQ shows browser errors at the line of the `.stx` file or module they were written in:

- `buddy deploy` uploads the `.map` files a build left in `public`, `dist` and stx's state directory.
- stx builds a page's own scripts (`/_stx/modules.<hash>.js`) when the page is first rendered, so their maps come from the running app: a minute after boot, then whenever new scripts were served, a short-lived process uploads them. It sets `STX_SOURCE_MAPS=1` for that. Set `STX_SOURCE_MAPS=0` to turn it off, or `uploadSourceMaps: false` for both.

Maps hold your source. They go to BugHQ only: the app answers every `.map` address with 404.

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

## Gotchas

- Keep `BUGHQ_KEY` and `BUGHQ_READ_KEY` strictly server-side; never expose them in browser error handlers.
- Exception deduplication runs by Error object identity at the reporter layer; always call `await flushErrorReporters()` before explicit process exit in CLI/worker scripts.
- Respect the shared environment gate so local dev and CI test exceptions do not flood production BugHQ quotas.
