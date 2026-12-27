---
title: Jobs & Queues
description: "Stacks provides a powerful job queue system for handling background tasks, built on bun-queue. Process emails, notifications, reports, and other time-consu..."
---
# Jobs & Queues

Stacks provides a powerful job queue system for handling background tasks, built on [bun-queue](https://github.com/stacksjs/bun-queue). Process emails, notifications, reports, and other time-consuming tasks asynchronously.

## Overview

The job system helps you:

- **Defer work** - Process tasks in the background
- **Handle failures** - Automatic retries with backoff
- **Scale processing** - Run multiple workers
- **Monitor progress** - Track job status and failures

## Quick Start

### Creating a Job

```bash
buddy make:job SendWelcomeEmail
```

```typescript
// app/Jobs/SendWelcomeEmail.ts
import { mail } from '@stacksjs/email'
import { Job } from '@stacksjs/queue'

export default new Job({
  name: 'SendWelcomeEmail',
  queue: 'emails',
  tries: 3,
  backoff: 60, // seconds between tries
  timeout: 120, // seconds one try may take

  async handle(payload: { userId: number }) {
    const user = User.find(payload.userId)
    if (!user)
      return

    await mail.send({ to: user.email, subject: 'Welcome', text: `Hello ${user.name}` })
  },
})
```

### Dispatching It

```typescript
await job('SendWelcomeEmail', { userId: 1 }).dispatch()
```

`job` is imported for you in an app. Elsewhere, import it from `@stacksjs/queue`.

## Dispatch Methods

```typescript
// Queued, for a worker to run
await job('ProcessOrder', { orderId: 123 }).dispatch()

// Run here and now, without the queue
await job('ProcessOrder', { orderId: 123 }).dispatchNow()

// Only if, or unless
await job('SendNotification', { userId }).dispatchIf(wantsNotifications)
await job('SendMarketing', { userId }).dispatchUnless(optedOut)

// No earlier than 60 seconds from now
await job('SendReminder', { userId }).delay(60).dispatch()

// Options of this one dispatch win over the job file's
await job('ProcessOrder', { orderId: 123 }).onQueue('high').tries(5).dispatch()
```

### Job Chains

Run jobs one after another. If one fails for good, the rest do not run:

```typescript
import { jobChain } from '@stacksjs/queue'

await jobChain([
  { job: 'ValidateOrder', payload: { orderId: 1 } },
  { job: 'ProcessPayment', payload: { orderId: 1 } },
  { job: 'SendConfirmation', payload: { orderId: 1 } },
])
  .catchJob('RefundOrder', { orderId: 1 })
  .dispatch()
```

### Batch Processing

Run imported jobs in parallel and follow them together:

```typescript
import { jobBatch } from '@stacksjs/queue'
import ProcessUser from '../Jobs/ProcessUser'

const batch = await jobBatch([
  { job: ProcessUser, payload: { userId: 1 } },
  { job: ProcessUser, payload: { userId: 2 } },
])
  .allowFailures() // carry on when one fails
  .thenHandler({ kind: 'job', name: 'NotifyComplete' })
  .dispatch()

await batch.progress() // percentage done
await batch.failedJobs() // how many failed
```

## Job Configuration

### Retry Settings

```typescript
import { Job } from '@stacksjs/queue'

export default new Job({
  name: 'CallPartnerApi',
  tries: 5,
  backoff: [60, 300, 900, 3600], // 1 min, 5 min, 15 min, 1 hour
  handle: async () => { await callPartner() },
})
```

`backoffConfig` computes the delay instead, in milliseconds. It is used when a job sets both:

```typescript
import { Job } from '@stacksjs/queue'

export default new Job({
  name: 'CallPartnerApi',
  tries: 5,
  // About 1, 2, 4 and 8 seconds
  backoffConfig: { strategy: 'exponential', initialDelay: 1000, factor: 2, maxDelay: 60_000 },
  handle: async () => { await callPartner() },
})
```

[Job Retries with Backoff](/packages/queue#job-retries-with-backoff) explains the strategies, the maximum and jitter.

### Unique Jobs

Keep a second copy from being queued while the first is waiting or running:

```typescript
await job('ProcessOrder', { orderId: 1 }).unique({ key: payload => String(payload.orderId) }).dispatch()
```

[Unique jobs](/packages/queue#unique-jobs) covers how long the lock lasts and how to clear one.

### Rate Limiting

```typescript
import { Job, RateLimited } from '@stacksjs/queue'

export default new Job({
  name: 'SendNotification',
  // At most 100 runs a minute, counted together by every worker
  middleware: [RateLimited('notifications', { maxAttempts: 100, decaySeconds: 60 })],
  async handle(payload: { userId: number }) {
    await sendNotification(payload.userId)
  },
})
```

[Middleware](/packages/queue#middleware) lists the others: skipping, preventing overlap, throttling exceptions and failing at once.

## Running Workers

### CLI Commands

```bash
# Start queue worker
buddy queue:work

# Specify queue
buddy queue:work --queue=emails

# Multiple queues with priority (left = highest)
buddy queue:work --queue=high,default,low

# Limit jobs processed
buddy queue:work --max-jobs=100

# Or stop after an hour
buddy queue:work --max-time=3600

# Stop when empty
buddy queue:work --stop-when-empty
```

Run the worker under something that starts it again, since it exits when it reaches a limit. [Queue Workers](/packages/queue#queue-workers) has the other options, and how to start one from code.

With `--stop-when-empty` a worker ends with exit code 0 once no job is due, waiting for its next try, or running in it. Jobs scheduled for later, and jobs other workers are running, do not keep it up. Start several to work through a batch side by side in a script or a CI job, and wait for them all to end.

## Failed Jobs

A job that has used up its tries is kept in `failed_jobs`:

```bash
buddy queue:failed          # list them
buddy queue:retry 42        # one job
buddy queue:retry --all
buddy queue:forget 42       # delete one
buddy queue:flush --force   # delete them all
```

### Handling Failures

A failure raises `job:failed` in the worker, for every failed try:

```typescript
import { onQueueEvent } from '@stacksjs/queue'

onQueueEvent('job:failed', async ({ jobId, queueName, error, attemptsMade }) => {
  console.error(`Job ${jobId} on ${queueName} failed (try ${attemptsMade}): ${error?.message}`)
})
```

To send word by email, Slack, Discord or a webhook, see [Failed Job Notifications](/packages/queue#failed-job-notifications).

## Scheduling Jobs

Give a job a `rate` to run it on a schedule:

```typescript
// app/Jobs/DailyReport.ts
import { Job } from '@stacksjs/queue'

export default new Job({
  name: 'DailyReport',
  rate: '0 8 * * *', // every day at 8:00
  async handle() {
    await sendDailyReport()
  },
})
```

```bash
buddy queue:schedule           # run the scheduler
buddy queue:schedule --list    # show what is scheduled
```

## Queue Events

```typescript
import { onQueueEvent } from '@stacksjs/queue'

onQueueEvent('job:added', ({ jobId, queueName }) => {
  console.log(`Job ${jobId} added to ${queueName}`)
})

onQueueEvent('job:completed', ({ jobId, duration }) => {
  console.log(`Job ${jobId} completed in ${duration}ms`)
})

onQueueEvent('job:retrying', ({ jobName, attemptsMade, delay }) => {
  console.log(`${jobName} failed ${attemptsMade} times, next try in ${delay}s`)
})
```

[Queue Events](/packages/queue#queue-events) lists them all.

## Health Checks

Monitor queue health:

```typescript
import { checkQueueHealth, isQueueHealthy } from '@stacksjs/queue'

// Detailed health check
const health = await checkQueueHealth()
console.log(health.status)   // 'healthy' | 'degraded' | 'unhealthy'
console.log(health.queues)   // Per-queue status
console.log(health.workers)  // Worker status

// Simple boolean check
if (!await isQueueHealthy()) {
  await alertOps('Queue system unhealthy')
}
```

Failed jobs count for 24 hours, because `failed_jobs` keeps its history until
you prune it. Pass `failedWindowHours` to change that (`0` counts every row).
Ten of them in one queue are a warning and a hundred are critical.

The error rate covers the jobs the process ran itself, since a finished job
leaves the table. It is `null` in a process that ran none, such as a web server,
and judged once five have failed; change that with `minFailedForErrorRate`.

## Testing Jobs

While the queue is faked, dispatched jobs are recorded and not run:

```typescript
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { fake, getFakeQueue, job, restore, runTestJob } from '@stacksjs/queue'
import SendWelcomeEmail from '../../app/Jobs/SendWelcomeEmail'

beforeEach(() => { fake() })
afterEach(() => restore())

test('queues the welcome email', async () => {
  await job('SendWelcomeEmail', { userId: 1 }).dispatch()

  getFakeQueue()!.assertDispatched('SendWelcomeEmail', dispatched => dispatched.data.userId === 1)
})

test('sends it', async () => {
  // Runs `handle` directly, in this process
  expect(await runTestJob({ handle: SendWelcomeEmail.handle! }, { userId: 1 })).toBeUndefined()
})
```

## Best Practices

### DO

- **Keep jobs small** - One responsibility per job
- **Make jobs idempotent** - Safe to retry multiple times
- **Set appropriate timeouts** - Prevent hung jobs
- **Handle failures gracefully** - Listen for `job:failed`
- **Use unique jobs** - Prevent duplicate processing

### DON'T

- **Don't process user input directly** - Validate in the web request
- **Don't store sensitive data** - Use IDs and fetch fresh data
- **Don't use too many retries** - 3-5 is usually sufficient
- **Don't ignore failures** - Set up notifications

## Related Resources

- **[Queue Package](/packages/queue)** - Full API reference
- **[Scheduler Package](/packages/scheduler)** - Cron scheduling
- **[Error Handling](/basics/error-handling)** - Handling job failures
- **[Logging](/basics/logging)** - Logging job activity
