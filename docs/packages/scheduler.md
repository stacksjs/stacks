---
title: Scheduler Package
description: "A powerful task scheduling system for running recurring jobs, commands, and actions with cron-like syntax, timezone support, and overlapping prevention."
---
# Scheduler Package

A powerful task scheduling system for running recurring jobs, commands, and actions with cron-like syntax, timezone support, and overlapping prevention.

## Installation

```bash
bun add @stacksjs/scheduler
```

## Basic Usage

```typescript
import { schedule } from '@stacksjs/scheduler'

// Schedule a job to run every minute
schedule.job('ProcessNewsletter').everyMinute()

// Schedule an action
schedule.action('CleanupTempFiles').daily()

// Schedule a command
schedule.command('db:backup').dailyAt('02:00')
```

## Scheduling Methods

### Job Scheduling

Schedule jobs defined in `app/Jobs/`:

```typescript
import { schedule } from '@stacksjs/scheduler'

// Basic job scheduling
schedule.job('SendDailyReport').daily()

// Job with custom timing
schedule.job('ProcessPayments')
  .everyFiveMinutes()
  .setTimeZone('America/New_York')

// Job with error handling
schedule.job('SyncInventory')
  .hourly()
  .withErrorHandler((error) => {
    console.error('Sync failed:', error)
    // Send notification
  })
```

The framework also schedules [jobs of its own](#default-jobs) for the features your app uses.

### Action Scheduling

Schedule actions defined in `app/Actions/`:

```typescript
// Schedule an action
schedule.action('CleanupExpiredTokens').daily()

// Action with specific time
schedule.action('GenerateSitemap').dailyAt('04:00')

// Action with timezone
schedule.action('SendMarketingEmails')
  .weekdays()
  .at('09:00')
  .setTimeZone('America/Los_Angeles')
```

### Command Scheduling

Schedule shell commands:

```typescript
// Run a shell command
schedule.command('./buddy build').daily()

// Run database backup
schedule.command('pg_dump mydb > backup.sql').dailyAt('03:00')

// Run with specific working directory
schedule.command('bun run seed').weekly()
```

## Frequency Options

### Every X Minutes/Hours

```typescript
// Every second
schedule.job('PingHealth').everySecond()

// Every minute
schedule.job('CheckQueue').everyMinute()

// Every two minutes
schedule.job('ProcessWebhooks').everyTwoMinutes()

// Every five minutes
schedule.job('SyncCache').everyFiveMinutes()

// Every ten minutes
schedule.job('UpdateStats').everyTenMinutes()

// Every thirty minutes
schedule.job('RefreshTokens').everyThirtyMinutes()

// Every hour
schedule.job('CleanupLogs').everyHour()
// Or use alias
schedule.job('CleanupLogs').hourly()

// Every day
schedule.job('DailyReport').everyDay()
// Or use alias
schedule.job('DailyReport').daily()
```

### Specific Times

```typescript
// Daily at specific time
schedule.job('Backup').at('02:30') // 2:30 AM daily

// Weekly
schedule.job('WeeklyReport').weekly() // Sunday at midnight

// Monthly
schedule.job('MonthlyInvoices').monthly() // 1st of month at midnight

// Yearly
schedule.job('AnnualCleanup').yearly()
// Or use alias
schedule.job('AnnualCleanup').annually()
```

### Day-Based Scheduling

```typescript
// Specific days of week (0 = Sunday, 6 = Saturday)
schedule.job('WeekdayTask').onDays([1, 2, 3, 4, 5]) // Monday to Friday

// A day method keeps a time already set, and a time method keeps the days,
// so these two agree:
schedule.job('Digest').onDays([2]).at('09:00') // 0 9 * * 2
schedule.job('Digest').at('09:00').onDays([2]) // 0 9 * * 2
```

### Any Cron Expression

```typescript
// Five fields
schedule.job('QuarterHourly').cron('*/15 * * * *')

// Or a job's rate, which is what a `rate` on a job file runs through
schedule.job('WeekdayDigest').cron(Every.Weekday)

// Six fields, with leading seconds: every N seconds
schedule.job('Heartbeat').cron('*/10 * * * * *')
```

The expression is checked when it is set. One that does not parse, never
matches (`0 0 31 2 *`), or names particular seconds (`15 * * * * *`, which the
scheduler cannot honour) throws instead of never running.

## Scheduling Options

### Timezone

```typescript
// Set timezone for schedule
schedule.job('EmailDigest')
  .daily()
  .at('09:00')
  .setTimeZone('Europe/London')

// Common timezones:
// 'America/New_York', 'America/Los_Angeles', 'America/Chicago'
// 'Europe/London', 'Europe/Paris', 'Europe/Berlin'
// 'Asia/Tokyo', 'Asia/Singapore', 'Australia/Sydney'
```

### Error Handling

```typescript
schedule.job('CriticalTask')
  .hourly()
  .withErrorHandler((error) => {
    // Log error
    console.error('Task failed:', error)

    // Send notification
    notify.slack(`Critical task failed: ${error.message}`)

    // You can rethrow to mark as failed
    throw error
  })
```

### Max Runs

```typescript
// Limit number of executions
schedule.job('OneTimeSetup')
  .everyMinute()
  .withMaxRuns(1) // Only run once

// Run 10 times then stop
schedule.job('LimitedTask')
  .hourly()
  .withMaxRuns(10)
```

### Protection (Overlapping Prevention)

`withProtection()` skips a tick while the previous run is still going in the same
process. Use `withoutOverlapping()` when several processes or servers run the
scheduler, since it takes a lock.

```typescript
// Prevent overlapping runs
schedule.job('LongRunningTask')
  .everyMinute()
  .withProtection()

// With callback when protected
schedule.job('LongRunningTask')
  .everyMinute()
  .withProtection((job) => {
    console.log('Job still running, skipping this run')
  })
```

### Naming

```typescript
// Give schedule a name for identification
schedule.job('ProcessEmails')
  .everyFiveMinutes()
  .withName('email-processor')
```

### Context

The context is handed to the task on every run: as the argument of a
`new Schedule(fn)` callback, and as the `context` of a scheduled job.

```typescript
// Pass context to scheduled task
schedule.job('ProcessBatch')
  .hourly()
  .withContext({
    batchSize: 100,
    retryCount: 3
  })
```

### Interval

`withInterval(seconds)` sets the shortest gap between two runs. A tick that
comes sooner after the last run started is skipped, so it thins out a schedule
rather than adding runs to it.

```typescript
// Every five minutes, but never twice within ten
schedule.job('CustomInterval')
  .everyFiveMinutes()
  .withInterval(600)
```

### Date Range

Ticks before `startAt` are skipped, and the task stops for good once `stopAt`
has passed. An invalid date, or a `stopAt` that is not after `startAt`, throws.

```typescript
// Run only between specific dates
schedule.job('CampaignTask')
  .daily()
  .between('2024-01-01', '2024-12-31')

// Run starting from a date
schedule.job('NewFeature')
  .hourly()
  .between(new Date(), new Date('2025-01-01'))
```

## Schedule Helpers

### Get Next Run Time

```typescript
import { sendAt } from '@stacksjs/scheduler'

// Get next run time for a cron pattern
const nextRun = sendAt('0 9 _ _ _') // Next 9 AM
console.log(nextRun) // Date object
```

### Get Timeout Until Next Run

```typescript
import { timeout } from '@stacksjs/scheduler'

// Get milliseconds until next run
const ms = timeout('0 9 _ _ _')
console.log(`Next run in ${ms}ms`)
```

## Graceful Shutdown

```typescript
import { schedule, Schedule } from '@stacksjs/scheduler'

// Set up signal handlers
process.on('SIGINT', async () => {
  await Schedule.gracefulShutdown()
  process.exit(0)
})

process.on('SIGTERM', async () => {
  await Schedule.gracefulShutdown()
  process.exit(0)
})
```

## Default Jobs

The scheduler runs these jobs of the framework's, each only while its feature is in use:

| Job | Runs | While |
|---|---|---|
| `PublishScheduledPagesJob` | Every minute | The CMS is enabled, with `pages` or `posts` on |
| `Workflows/ResumeSleepingWorkflowsJob` | Every minute | A workflow is registered with `registerScheduledWorkflow()` |
| `Database/RelayOutboxJob` | Every minute | `database.outbox.relay` is `true` |
| `Commerce/ReleaseExpiredHoldsJob` | Every 5 minutes | Commerce is enabled |
| `Commerce/RetryUnconfirmedRefundsJob` | Every 10 minutes | Commerce is enabled |
| `Commerce/ReleaseStaleUpsellsJob` | Every 10 minutes | Commerce is enabled |
| `Commerce/DispatchAbandonedCartRecoveryJob` | Hourly | Commerce is enabled and `commerce.cartRecovery` is `true` |
| `Commerce/CleanupAbandonedCartsJob` | Daily at 04:15 | Commerce is enabled |
| `Analytics/RollupDailyAnalyticsJob` | Daily at 01:00 UTC | `analytics.capturePageviews` is on, or `analytics.retentionDays` is set |
| `Analytics/PruneAnalyticsEventsJob` | Daily at 02:30 UTC | `analytics.retentionDays` is set |

A run is skipped while the last one is still going, on this server or another. A job does nothing when its tables are not migrated. The [commerce guide](/guide/commerce/orders#commerce-jobs) says what the commerce jobs do. Cart recovery announces each abandoned cart once, not on every run.

To change a job, put your own at the same path under `app/Jobs`. It replaces the default: `rate` changes when it runs, and `enabled: false` turns it off. Scheduling the job by name in `app/Scheduler.ts` also replaces the framework's timing.

### When a Deploy Starts the Scheduler

`buddy deploy` to a server runs one scheduler, on the site that runs your migrations, when any of these is true:

- `app/Scheduler.ts` schedules something, or registers a workflow with `registerScheduledWorkflow()`.
- A job directly in `app/Jobs` declares a `rate` and is not `enabled: false`. A job that cannot be loaded on the machine you deploy from counts too, because it may still load on the server.
- Scheduled backups are on.
- One of the jobs above is in use in the environment you deploy, and your app has not turned it off.

`scheduler` on any site in `config/cloud.ts` decides instead:

```ts
sites: {
  main: {
    start: 'bun run start',
    scheduler: false, // run none. `true` runs one here
  },
}
```

With `scheduler: false`, none of this work runs in production, and neither do the framework's nightly prunes. The next deploy also removes a scheduler that an earlier one started.

The scheduler is a process of its own and holds about 170 MB while idle, which counts when several apps share a server. `scheduler: { memoryHigh: '512M' }` runs it with a limit.

When your jobs or the framework's are the reason, the deploy prints which site runs the scheduler and for which jobs.

`buddy dev` runs the scheduler beside your servers when one of the default jobs is in use, or your app has an `app/Scheduler.ts` or any job in `app/Jobs`.

Preview deployments never run one. A preview is refused when `app/Scheduler.ts` schedules something, unless a site sets `scheduler: false`. Jobs with a `rate` and the default jobs do not stop a preview, they just do not run in it.

### Analytics Retention

```ts
// config/analytics.ts
export default {
  capturePageviews: true,
  retentionDays: 90,
} satisfies AnalyticsConfig
```

`retentionDays` deletes every row of `analytics_events` older than that, whatever wrote it. The dashboards read those rows, so they go back no further. Each UTC day is summed up in `analytics_daily_rollups` first, a table the job creates and nothing deletes from. Without `retentionDays`, or with `false`, every event is kept.

### Outbox Relay

```ts
// config/database.ts
outbox: { relay: true },
```

Messages written with `Outbox.record()` are then delivered to the listeners of the event their `topic` names. A message that nothing listens for is retried and then marked `failed`. Leave this off if your app calls `Outbox.relay()` itself: both would claim messages, and each message is delivered only once.

### Durable Workflows

The job resumes workflows it knows by name, from a store it shares with the process that started them. Set up both in `app/Scheduler.ts`:

```ts
import { registerScheduledWorkflow } from '@stacksjs/defaults/app/Jobs/Workflows/ResumeSleepingWorkflowsJob.ts'
import { DatabaseWorkflowStore, Workflow } from '@stacksjs/queue'
import { orderFollowUp } from './Workflows/OrderFollowUp'

export default function (): void {
  Workflow.setDefaultStore(new DatabaseWorkflowStore())
  registerScheduledWorkflow(orderFollowUp)
}
```

The process that starts the workflow needs the same store. The default one lives in the memory of a single process.

## Running the Scheduler

### CLI

```bash
# Start the scheduler
buddy schedule:run

# Start with verbose output
buddy schedule:run --verbose

# List all scheduled jobs
buddy schedule:list
```

### Programmatic

```typescript
import { runScheduler } from '@stacksjs/scheduler'

// Start the scheduler
await runScheduler()
```

## Cron Expression Reference

The scheduler uses standard cron expressions:

```
┌───────────── second (0 - 59) (optional)
│ ┌───────────── minute (0 - 59)
│ │ ┌───────────── hour (0 - 23)
│ │ │ ┌───────────── day of month (1 - 31)
│ │ │ │ ┌───────────── month (1 - 12)
│ │ │ │ │ ┌───────────── day of week (0 - 6) (Sunday = 0)
│ │ │ │ │ │

_ _ _ _ _ _

```

Common patterns:

_ `_ _ _ _ _` - Every minute
_ `_/5 _ _ _ _` - Every 5 minutes
_ `0 _ _ _ _` - Every hour
_ `0 0 _ _ _` - Daily at midnight
_ `0 0 _ _ 0` - Weekly on Sunday
_ `0 0 1 _ _` - Monthly on 1st
_ `0 9 _ _ 1-5` - Weekdays at 9 AM

## Job Definition Example

Define jobs in `app/Jobs/`:

```typescript
// app/Jobs/SendDailyReport.ts
export default {
  // Job name
  name: 'SendDailyReport',

  // Description
  description: 'Send daily analytics report',

  // Handle method
  async handle(payload?: any) {
    const report = await generateReport()
    await sendEmail({
      to: 'team@example.com',
      subject: 'Daily Report',
      body: report
    })
  },

  // Retry configuration
  tries: 3,
  backoff: [60, 300, 600], // Retry delays in seconds

  // Timeout (seconds)
  timeout: 120,

  // Queue name (if using queue driver)
  queue: 'reports'
}
```

## Integration with Queue

Scheduled jobs can be dispatched to the queue:

```typescript
// Schedule job to be queued
schedule.job('ProcessLargeDataset')
  .daily()
  .onQueue('heavy') // Dispatch to 'heavy' queue

// The job will be added to the queue at scheduled time
// and processed by queue workers
```

Without `onQueue()`, a scheduled job runs inside the scheduler process. Only
`schedule.job(...)` takes it: an action, command or callback has no job to
dispatch, and calling it on one throws.

## Edge Cases

### Handling Missed Runs

A scheduler that was down misses the slots that fell in the gap. `runMissed()`
replays them: it fires the task once for each slot since `since`, keeping the
most recent `max` (default 100) when there were more, in the task's timezone.
Storing when the task last ran is up to you.

```typescript
await schedule.job('ImportantTask')
  .hourly()
  .runMissed({ since: lastRunAt, max: 24 })
```

### Long-Running Tasks

```typescript
// For tasks that may exceed schedule interval
schedule.job('SlowTask')
  .everyMinute()
  .withProtection() // Skips a tick while the last run is still going
```

### Time Zone Edge Cases

```typescript
// Handle daylight saving time
schedule.job('TimeSensitive')
  .dailyAt('02:30')
  .setTimeZone('America/New_York')
// Note: 2:30 AM may not exist or happen twice during DST transitions
```

### Error Recovery

```typescript
schedule.job('FailProne')
  .hourly()
  .withErrorHandler(async (error) => {
    // Log to external service
    await errorTracker.capture(error)

    // Don't rethrow - job is marked as complete
    // Rethrow to trigger retry logic
  })
```

## Configuration

### Environment Variables

```env
# Scheduler settings
SCHEDULE_TIMEZONE=America/New_York
SCHEDULE_LOG_LEVEL=info

# Queue integration
QUEUE_DRIVER=database
```

### Timezone

A task without `setTimeZone()` runs on the app's timezone, `timezone` in
`config/app.ts`, and on UTC when the app sets none. It is read when the task's
next run is computed, so it follows the app's config once that has loaded.
There is no separate scheduler config file.

```typescript
// config/app.ts
export default {
  timezone: 'Europe/Berlin',
  // ...
}

// app/Scheduler.ts: 09:00 in Berlin
schedule.job('EmailDigest').daily().at('09:00')
```

## API Reference

### Schedule Methods

| Method | Description |
|--------|-------------|
| `schedule.job(name)` | Schedule a job |
| `schedule.action(name)` | Schedule an action |
| `schedule.command(cmd)` | Schedule a command |

### Frequency Methods

| Method | Description |
|--------|-------------|
| `everySecond()` | Run every second |
| `everyMinute()` | Run every minute |
| `everyTwoMinutes()` | Run every 2 minutes |
| `everyFiveMinutes()` | Run every 5 minutes |
| `everyTenMinutes()` | Run every 10 minutes |
| `everyThirtyMinutes()` | Run every 30 minutes |
| `everyHour()` / `hourly()` | Run every hour |
| `everyDay()` / `daily()` | Run daily at midnight |
| `weekly()` | Run weekly (Sunday) |
| `monthly()` | Run monthly (1st) |
| `yearly()` / `annually()` | Run yearly (Jan 1) |
| `onDays(days[])` | Run on specific days |
| `at(time)` | Run at specific time |

### Option Methods

| Method | Description |
|--------|-------------|
| `setTimeZone(tz)` | Set timezone |
| `withErrorHandler(fn)` | Set error handler |
| `withMaxRuns(n)` | Limit executions |
| `withProtection(fn?)` | Prevent overlapping |
| `withName(name)` | Set schedule name |
| `withContext(ctx)` | Pass context data |
| `withInterval(sec)` | Custom interval |
| `between(start, end)` | Limit to date range |

### Helper Functions

| Function | Description |
|----------|-------------|
| `sendAt(cron)` | Get next run date |
| `timeout(cron)` | Get ms until next run |
| `Schedule.gracefulShutdown()` | Stop all jobs |
