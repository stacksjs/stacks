# Scheduler Timing, Cron Parser, Locking, and Framework Housekeeping

Deep reference for `stacks-scheduler`. Load when checking full timing/configuration methods, `@stacksjs/cron` parsing/OS registration, `Every` enum values, `onOneServer` advisory locks & `scheduler_claims`, `runInBackground`, `runMissed`, or built-in framework housekeeping tasks.

## Table of Contents

- [Timing methods, axis composition, and configuration](#timing-methods-axis-composition-and-configuration)
- [Overlap prevention, `onOneServer()`, and `runInBackground()`](#overlap-prevention-ononeserver-and-runinbackground)
- [Cron parser (`@stacksjs/cron`) and `Every` enum](#cron-parser-stacksjscron-and-every-enum)
- [Framework housekeeping (`runScheduler()` & `maintenance.ts`)](#framework-housekeeping-runscheduler--maintenancets)
- [Catch-up (`runMissed`), notifications, and CLI controls](#catch-up-runmissed-notifications-and-cli-controls)

## Timing methods, axis composition, and configuration

- **Cadence methods:** `everySecond()` (uses `setInterval(1000)`, not cron), `everyMinute()`, `everyTwoMinutes()`, `everyFiveMinutes()`, `everyTenMinutes()`, `everyThirtyMinutes()`, `everyHour()`/`hourly()`, `everyDay()`/`daily()`, `dailyAt(time)`, `weekly()`, `monthly()`, `yearly()`/`annually()`, `weekdays()`, `onDays([1,3,5])`, `at('14:30')`, `cron(expr)` (5-field, or restricted 6-field sub-minute intervals dividing 60 / leading `0` seconds).
- **Two independent axes:** time-of-day (`at`, `hourly`, `every*Minutes`) and day-of-period (`daily`, `weekly`, `monthly`, `yearly`, `weekdays`, `onDays`) compose in any order (`.at('09:00').onDays([2])` === `.onDays([2]).at('09:00')`). Same-axis calls keep the last; `cron()` replaces both.
- **Configuration chain:** `setTimeZone(tz)`, `withErrorHandler(fn)`, `withMaxRuns(n)`, `withProtection(cb?)`, `withName(name)`, `withContext(ctx)`, `withInterval(sec)`, `between(start, stop)`, `withoutOverlapping(expiresMin?)`, `allowOverlapping()`, `onOneServer()`, `runInBackground()`, `onQueue(name)`, `sendOutputTo(path)`, `appendOutputTo(path)`.
- **Inspection & shutdown:** `schedule.lastRuns()` (reads `storage/framework/runtime/scheduler-history.json`), `Schedule.listJobs()`, `Schedule.runNow(name, { inProcess? })`, `setEnabled`/`isEnabled`/`isScheduled`, `listLocks()`, `schedule.gracefulShutdown({ timeoutMs = 30_000 })`, `schedule.stopOnSignals()`.

## Overlap prevention, `onOneServer()`, and `runInBackground()`

- **In-process:** overlapping ticks skip and log by default (`allowOverlapping()` opts out).
- **`withoutOverlapping()`:** local atomic file lock under `storage/framework/locks/` (`{ flag: 'wx' }`, not NFS-safe) with stale-lock expiry.
- **`onOneServer()`:** adds a PostgreSQL/MySQL advisory lock (`scheduler-lock.ts`) AND claims `(task, slot)` in `scheduler_claims` (unique key, auto-created, pruned after 1 day) so only one host runs each cron slot. SQLite/Turso fall back to local file locks with a warning. Use identical task names across hosts.
- **`runInBackground()`:** spawns detached `buddy schedule:run-one <name> --in-process` (unref'd); requires a task name (callbacks must call `.withName()`).

## Cron parser (`@stacksjs/cron`) and `Every` enum

- `parse(expr, relativeDate?, { tz? })` from `@stacksjs/cron` parses 5-field cron in UTC or IANA `tz` (does NOT use `Bun.cron.parse()`, which uses local time). Returns `null` on impossible dates (e.g. Feb 30); throws on invalid syntax. Helpers: `sendAt(expr)` and `timeout(expr)` (returns `-1` when no upcoming run).
- **OS cron:** `register(path, schedule, title)` / `remove(title)` via native `Bun.cron` (script exports `scheduled(controller)`).
- **`Every` enum (`@stacksjs/types`):** `Every.Second`..`Every.ThirtySeconds` (6-field), `Every.Minute`, `TwoMinutes`, `FiveMinutes`, `TenMinutes`, `FifteenMinutes`, `ThirtyMinutes`, `Hour`, `HalfHour`, `Day`, `Week`, `Weekday`, `Weekend`, `Month`, `Year`.

## Framework housekeeping (`runScheduler()` & `maintenance.ts`)

`runScheduler()` loads `app/Scheduler.ts` first, then `app/Jobs/*.ts` with `rate` (skipping jobs already scheduled explicitly), then adds framework housekeeping unless overridden by the app:

- `auth/prune` daily 03:15 (disable via `config/auth.ts` `pruneTokens: false`).
- `gdpr/prune` daily 03:30 (model `traits.gdpr.retention` + `logging.{activity,request}RetentionDays`; no-op without profile or retention).
- `buddy db:backup` daily 02:30 and `buddy db:restore-test` monthly 05:00 when `database.backups.{schedule,restoreTest}` is enabled (defaults on under compliance profiles in deployed envs only).
- Default jobs whose feature is in use (`FRAMEWORK_JOBS`, decided by `frameworkJobUses()`):
  - Commerce on: `Commerce/ReleaseExpiredHoldsJob` every 5 minutes, `Commerce/RetryUnconfirmedRefundsJob` and `Commerce/ReleaseStaleUpsellsJob` every 10, `Commerce/CleanupAbandonedCartsJob` daily 04:15.
  - CMS on with `pages` or `posts`: `PublishScheduledPagesJob` every minute.
  - A workflow registered with `registerScheduledWorkflow()`: `Workflows/ResumeSleepingWorkflowsJob` every minute.
  - `analytics.capturePageviews` or `retentionDays`: `Analytics/RollupDailyAnalyticsJob` daily 01:00 UTC.
  - Opt-in, because they can email, delete or take messages: `commerce.cartRecovery` (hourly, each cart once per abandonment), `analytics.retentionDays` (prune daily 02:30 UTC), `database.outbox.relay` (every minute).

A copy at the same path in `app/Jobs/` replaces a default job (its `rate` and `enabled: false` are honoured). A default job runs on its own only if `FRAMEWORK_JOBS` lists it; nested files in `app/Jobs/` are not scheduled by `rate` otherwise.

`buddy deploy` and `buddy dev` ask `neededFrameworkJobs()` whether those jobs alone are reason to run the scheduler. A deploy starts one (about 170 MB, on the migrating site) for them, for a job directly in `app/Jobs/` with a `rate` (`ratedAppJobs()`; one that cannot be imported counts), for anything `app/Scheduler.ts` schedules or registers, or for scheduled backups. `scheduler` on any site in `config/cloud.ts` overrides that: `false` runs none and removes an existing one, `{ memoryHigh: '512M' }` limits it.

## Catch-up (`runMissed`), notifications, and CLI controls

- `runMissed({ since, max? })` replays missed slots synchronously through active locks, `between()`, pause state, and `onOneServer()` slot claims.
- `schedule.notification(recipient, payload, channels?, options?)` schedules multi-channel notify fan-out (fails if any channel fails).
- CLI: `buddy schedule:run`, `schedule:list`, `schedule:status`, `schedule:run-one <name>`, `schedule:enable`, `schedule:disable`. `buddy dev` runs `schedule:run` automatically when `app/Scheduler.ts` or a job in `app/Jobs/` exists, or a default job is in use (`--no-schedule` or `STACKS_DEV_SCHEDULE=0` disables).
