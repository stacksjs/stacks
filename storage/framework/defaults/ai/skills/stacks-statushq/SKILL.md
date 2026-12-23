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

What is synced describes production, not this machine. An API with its own domain in `config/cloud.ts` (a site started with `serve/api`) is asked there for the routes the views server does not forward, and framework routes whose tables production's migrations never create are left out. Check with `./buddy hq:sync --dry-run`.

That re-sync and the heartbeats below run with the deployed app's environment, which is `.env.production` and never `.env`. Connect with `--env production` so the keys are written there too (encrypted when that file encrypts its values):

```bash
./buddy hq:connect statushq --env production
```

## Cron & Job Heartbeats

Each heartbeat monitor has its own token. The variable that holds it is yours to name, so declare it in `config/env.ts`, which is what types `env`. An undeclared name does not compile (`Property 'STATUSHQ_HEARTBEAT_BACKUP' does not exist on type 'StacksEnv'`):

```ts
// config/env.ts, inside defineEnv({ ... })
STATUSHQ_HEARTBEAT_BACKUP: { validation: schema.string(), default: '' },
```

Set the token where the scheduler runs, which for a deployed app is `.env.production`. Then attach the heartbeat to a scheduled task in `app/Scheduler.ts`:

```ts
// app/Scheduler.ts
import { env } from '@stacksjs/env'
import { schedule } from '@stacksjs/scheduler'

export default function (): void {
  schedule
    .command('./buddy db:backup')
    .daily()
    .pingStatusHq(env.STATUSHQ_HEARTBEAT_BACKUP)
}
```

`schedule.job('Name')` and `schedule.action('Name')` take `.pingStatusHq()` the same way; they accept only the name of a job or action the app has.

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

## Gotchas

- Keep `STATUSHQ_KEY` and `STATUSHQ_READ_KEY` server-only; heartbeat ping tokens should be stored in encrypted env files rather than committed in `app/Scheduler.ts`.
- Call `POST /api/v1/routes/sync` after adding or removing public routes so uptime monitors stay aligned with your live route manifest.
- Distinguish `/ping/{token}/start`, `/ping/{token}` (success), and `/ping/{token}/fail` so hung cron jobs alert on timeout rather than silently looking healthy.
