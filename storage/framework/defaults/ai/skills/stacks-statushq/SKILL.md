---
name: stacks-statushq
description: Use for StatusHQ uptime monitoring, route sync, cron heartbeats, and usage APIs - buddy hq:connect statushq, buddy hq:sync, pingStatusHq, pingStatusHqHeartbeat. Covers config/services.ts, @stacksjs/health, and @stacksjs/scheduler.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# StatusHQ Integration in Stacks

StatusHQ (`https://statushq.org`) is Stacks' native uptime, route health, SSL, and cron heartbeat monitoring service. Connecting an app wires automatic post-deploy route monitoring (`buddy hq:sync`), scheduled-task heartbeats, and read-key monitor/usage queries.

## Quick Setup

1. Ensure `config/services.ts` defines `statushq`:

```ts
statushq: {
  url: env.STATUSHQ_URL || 'https://statushq.org',
  key: env.STATUSHQ_KEY || undefined,
  readKey: env.STATUSHQ_READ_KEY || undefined,
},
```

2. Connect the app and sync its routes:

```bash
./buddy hq:connect statushq
./buddy hq:sync
./buddy hq:status statushq
```

`buddy hq:connect statushq` writes `STATUSHQ_KEY` and `STATUSHQ_READ_KEY` to `.env` and immediately sends your app's route manifest to `POST /api/v1/routes/sync`. Every `buddy deploy` re-syncs routes automatically once the release is live.

That re-sync and the heartbeats below run with the deployed app's environment, which is `.env.production` and never `.env`. Connect with `--env production` so the keys are written there too (encrypted when that file encrypts its values):

```bash
./buddy hq:connect statushq --env production
```

## Cron & Job Heartbeats

Attach StatusHQ heartbeat monitoring to any scheduled task in `app/Scheduler.ts`:

```ts
schedule
  .job('BackupDatabase')
  .daily()
  .pingStatusHq(env.STATUSHQ_HEARTBEAT_BACKUP)
```

This pings `/ping/{token}/start` before the task runs, `/ping/{token}` on success, and `/ping/{token}/fail` on failure. If the token is unset (e.g. local dev), `.pingStatusHq()` is a safe no-op.

For ad-hoc pings outside the scheduler, use `@stacksjs/health`:

```ts
import { pingStatusHqHeartbeat } from '@stacksjs/health'

await pingStatusHqHeartbeat(token, { kind: 'ok' })
```

## Environment Variables

| Variable | Purpose | Scope |
| --- | --- | --- |
| `STATUSHQ_URL` | Service origin (defaults to `https://statushq.org`) | Server |
| `STATUSHQ_KEY` | App ingest key for route sync (`POST /api/v1/routes/sync`) | Server secret |
| `STATUSHQ_READ_KEY` | Read key for `buddy hq:status` and `@stacksjs/hq/client` | Server-only secret |

## Programmatic Access

```ts
import { createHqClient } from '@stacksjs/hq/client'
import services from '~/config/services'

const hq = createHqClient({ services })
const usage = await hq.getUsage('statushq')
const monitors = await hq.uptime.monitors()
```

## Service Endpoints (`statushq.org`)

- `POST /api/cli/connect` and `GET /api/cli/connect/{code}`: CLI approval handshake.
- `GET /api/v1/usage`: Monitor allowance (`Authorization: Bearer <STATUSHQ_READ_KEY>`).
- `POST /api/v1/routes/sync`: Sync the app's route manifest (`Authorization: Bearer <STATUSHQ_KEY>`).
- `GET/POST /ping/{token}` and `/ping/{token}/{start|fail}`: Cron and job heartbeats.
