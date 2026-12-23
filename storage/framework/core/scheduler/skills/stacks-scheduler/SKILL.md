---
name: stacks-scheduler
description: Use for scheduled tasks, recurring jobs, cron expressions, OS cron. Covers @stacksjs/scheduler, app/Scheduler.ts.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Scheduler

Fluent, timezone-aware task scheduling in `app/Scheduler.ts` via `@stacksjs/scheduler` and `@stacksjs/cron`. Pair with `stacks-cron` for low-level cron syntax and OS cron registration.

## Disclosed References

Load only when your task touches that area:

- [Timing, Cron Parser, Locking, and Framework Housekeeping](references/cron-locking-and-housekeeping.md) - full cadence/config method tables, two-axis chaining, `withoutOverlapping()`/`onOneServer()` (`scheduler_claims`), `runInBackground()`, `Every` enum, `runMissed()`, and automatic `auth/prune`/`gdpr/prune`/`db:backup` housekeeping.

## Key Paths

- App schedule: `app/Scheduler.ts` (must default-export a function)
- Core source: `storage/framework/core/scheduler/src/{schedule,run,scheduler-lock,scheduler-claims,maintenance}.ts`, `storage/framework/core/cron/src/`
- Locks & history: `storage/framework/locks/`, `storage/framework/runtime/scheduler-history.json`

## Defining Scheduled Tasks (`app/Scheduler.ts`)

```typescript
import { schedule } from '@stacksjs/scheduler'

export default function () {
  schedule.job('ProcessPayments')
    .everyFiveMinutes()
    .withoutOverlapping(30)
    .onOneServer()
    .setTimeZone('America/New_York')
    .withErrorHandler(err => console.error('Payment job failed:', err))

  schedule.action('SendWeeklyReport').at('09:00').onDays([1, 3, 5])
  schedule.command('bun run cleanup').daily().withName('daily-cleanup')
}
```

- `schedule.job(name)` is compile-time checked against `app/Jobs/`. Jobs can also declare `rate: Every.Hour` in `app/Jobs/<Name>.ts` (explicit schedules in `app/Scheduler.ts` take precedence).
- Helpers: `sendAt('*/15 * * * *')`, `timeout('0 0 * * *')` (returns `-1` if none), `schedule.gracefulShutdown()`, `schedule.stopOnSignals()`, `schedule.lastRuns()`.

## CLI Commands

```bash
buddy schedule:run                     # start scheduler process (also runs in buddy dev; pass --no-schedule to skip)
buddy schedule:list / schedule:status  # inspect tasks and last runs
buddy schedule:run-one <name>          # run one registered task immediately
buddy schedule:enable|disable <name>
```

## Gotchas

- **Keep configuration synchronous in one chain:** `new Schedule()` starts via `queueMicrotask`, so async calls before chaining arrive too late.
- **Default timezone is `config.app.timezone`** (ships as `'America/Los_Angeles'`, else UTC), not a hardcoded UTC. DST transitions can skip or double a local hour - keep tasks idempotent.
- **POSIX OR logic for day-of-month + day-of-week:** `0 0 15 * FRI` matches the 15th OR every Friday, not only Friday the 15th.
- **Two scheduler systems exist:** `@stacksjs/scheduler` (`app/Scheduler.ts`) executes tasks directly; `@stacksjs/queue`'s `startScheduler()` dispatches jobs to the queue.
- **`onOneServer()` requires PostgreSQL or MySQL** for advisory locks + `scheduler_claims`; SQLite/Turso only lock locally on one host.
- **`everySecond()` uses `setInterval` (unref'd):** a process with only sub-minute tasks exits immediately unless a minute+ task keeps it alive.
- **`runInBackground()` requires a task name** (callbacks must call `.withName()`).
