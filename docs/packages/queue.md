---
title: Queue Package
description: "A powerful job queue system built on bun-queue, providing job dispatching, workers, failed job management, and scheduling capabilities."
---
# Queue Package

A powerful job queue system built on bun-queue, providing job dispatching, workers, failed job management, and scheduling capabilities.

## Installation

```bash
bun add @stacksjs/queue
```

## Basic Usage

```typescript
import { Job, dispatch, Queue, Worker } from '@stacksjs/queue'

// Dispatch a job
await dispatch('send-email', { to: 'user@example.com', subject: 'Welcome' })

// Or use file-based jobs
await job('SendWelcomeEmail').dispatch({ userId: 1 })
```

## Defining Jobs

### File-Based Jobs

Create jobs in `app/Jobs/`:

```typescript
// app/Jobs/SendWelcomeEmail.ts
import { Job } from '@stacksjs/queue'

export default class SendWelcomeEmail extends Job {
  // Job configuration
  queue = 'emails'
  tries = 3
  backoff = 60 // seconds
  timeout = 120 // seconds

  async handle(data: { userId: number }) {
    const user = await User.find(data.userId)
    await sendEmail({
      to: user.email,
      template: 'welcome',
      data: { name: user.name }
    })
  }

  async failed(error: Error, data: any) {
    // Handle failure after all retries exhausted
    await logFailure('SendWelcomeEmail', error, data)
  }
}
```

### Inline Jobs

```typescript
import { dispatch, JobBase } from '@stacksjs/queue'

// Simple inline job
await dispatch('process-order', {
  orderId: 123,
  handler: async (data) => {
    await processOrder(data.orderId)
  }
})

// Using JobBase
class ProcessPayment extends JobBase {
  queue = 'payments'
  tries = 5

  async handle(data: { paymentId: number }) {
    await processPayment(data.paymentId)
  }
}

await dispatch(new ProcessPayment(), { paymentId: 456 })
```

## Dispatching Jobs

### Basic Dispatch

```typescript
import { dispatch, dispatchSync } from '@stacksjs/queue'

// Async dispatch (queued)
await dispatch('job-name', { key: 'value' })

// Sync dispatch (immediate)
await dispatchSync('job-name', { key: 'value' })
```

### Conditional Dispatch

```typescript
import { dispatchIf, dispatchUnless } from '@stacksjs/queue'

// Dispatch only if condition is true
await dispatchIf(user.isActive, 'send-notification', { userId: user.id })

// Dispatch unless condition is true
await dispatchUnless(user.optedOut, 'send-marketing', { userId: user.id })
```

### Delayed Dispatch

```typescript
import { dispatchAfter } from '@stacksjs/queue'

// Dispatch after 60 seconds
await dispatchAfter(60, 'reminder-email', { userId: 1 })

// Dispatch at specific time
await dispatchAfter(new Date('2024-12-25'), 'christmas-promo', {})
```

### Job Chains

```typescript
import { dispatchChain, chain } from '@stacksjs/queue'

// Execute jobs in sequence
await dispatchChain([
  { job: 'validate-order', data: { orderId: 1 } },
  { job: 'process-payment', data: { orderId: 1 } },
  { job: 'send-confirmation', data: { orderId: 1 } }
])

// Using chain helper
await chain()
  .add('step-1', { data: 'a' })
  .add('step-2', { data: 'b' })
  .add('step-3', { data: 'c' })
  .dispatch()
```

### Batch Processing

```typescript
import { jobBatch } from '@stacksjs/queue'

// Process jobs in batch
const result = await jobBatch([
  { job: 'process-user', data: { userId: 1 } },
  { job: 'process-user', data: { userId: 2 } },
  { job: 'process-user', data: { userId: 3 } }
])
  .allowFailures() // Continue even if some fail
  .onSuccess(() => console.log('All succeeded'))
  .onFailure(() => console.log('Some failed'))
  .dispatch()

console.log(result.successful) // Number of successful jobs
console.log(result.failed)     // Number of failed jobs
```

### Unique Jobs

Keep a second copy of a job from being queued while the first holds its lock:

```ts
const result = await job('RebuildIndex', { country: 'de' }).unique().dispatch()
// { status: 'queued' }, or { status: 'skipped', reason: 'unique' } while one is pending or running

await job('SyncAccount', { id }).unique({ key: p => String(p.id), until: 'processing', for: 600 }).dispatch()
```

A job file can declare `unique: true` (or the options) to apply it to every dispatch. `until: 'processed'` (the default) holds the lock until the job finishes or fails for good; `'processing'` releases it when the job starts, so one copy may wait while another runs. The lock lives in the app's database (`queue_unique_locks`) with a lifetime (`for`, default an hour) that a running job renews on every heartbeat, so a dead worker's lock expires. `unlockUniqueJob('RebuildIndex', key)` clears one by hand, as does the CLI:

```bash
buddy queue:unlock RebuildIndex de   # the lock for key "de"
buddy queue:unlock RebuildIndex      # every lock the job holds
```

The key is the one the lock was taken with: your `key`, or, without one, a hash of the payload.

How it differs from the alternatives: `withIdempotencyKey(key)` deduplicates the same dispatch for good (a retried webhook never queues twice); `unique()` only keeps copies from overlapping; the scheduler's `withoutOverlapping` does that for scheduled runs. Unique locks are released by every driver's worker: the database worker, the Redis worker and the sync driver. With `until: 'processed'`, the lock is held between retries and released once the job succeeds or its last attempt fails.

### Long-Running Jobs

The database worker renews a running job's reservation every third of the reservation TTL (`STACKS_QUEUE_RESERVATION_TTL_SEC`, an hour by default), so a job may run for many TTLs on a live worker without being handed to a second one; the job row's `reserved_at` is its last heartbeat. A worker that is killed stops renewing, and the sweep requeues its job within one TTL of the last beat. A handler that blocks the event loop in a long native call should renew between phases, since a blocked loop runs no timers:

```ts
import { heartbeat } from '@stacksjs/queue'

export default { name: 'BuildTiles', async handle(payload) {
  for (const phase of phases) {
    runNativeStep(phase)
    await heartbeat()
  }
} }
```

#### A job's own lease

The reservation TTL suits most jobs, but it is one number for the whole app: an hour is a long wait before a crashed worker's quick job runs again, and a job that may legitimately sit in one native call for longer than the TTL needs more. A job can set its own lease, on the dispatch or in its job file:

```ts
await job('SendReceipt', { orderId }).lease(60).dispatch()   // recovered within a minute of a crash

export default {
  name: 'BuildTiles',
  lease: { ttlSeconds: 4 * 3600 },                              // every BuildTiles dispatch
  async handle(payload) { /* ... */ },
}
```

The worker renews a leased job every third of its own lease, and the sweep judges it by that lease rather than the TTL; a lease set on the dispatch wins over the job file's. Jobs without one keep the TTL.

`buddy queue:status` lists running jobs with their last heartbeat and lease. A job whose heartbeat is older than its lease is shown as overdue: its worker has stopped, and the next sweep returns it to the queue.

On the Redis driver the same applies through bun-queue: the worker heartbeats each running job, a job is stalled once it goes `stalledThreshold` milliseconds (`config/queue.ts`, default 30 seconds) or its own `lease` without one, and `heartbeat()` renews it from inside a handler.

On the SQS driver a lease extends the message's visibility timeout. A message that keeps coming back because its worker died mid-run is given three recoveries beyond the job's own tries, as on the database driver, and is then recorded in `failed_jobs` and deleted. Times a rate limit or overlap lock held it back do not count.

## Queue Workers

### Starting Workers

```bash
# Start queue worker
buddy queue:work

# Specify queue
buddy queue:work --queue=emails

# Multiple queues with priority
buddy queue:work --queue=high,default,low

# Take jobs from another connection than the app's default
buddy queue:work --connection=redis

# Stop by itself after 100 jobs, after an hour, or above 512 MB
buddy queue:work --max-jobs=100
buddy queue:work --max-time=3600
buddy queue:work --memory=512

# Stop by itself once no job is due or waiting for its next try
buddy queue:work --stop-when-empty
```

A worker that reaches a limit, or sees `buddy queue:restart`, finishes the jobs it has and exits with code 0, so run it under something that starts it again: a process manager, or the queue supervisor, which sets these limits itself. The memory limit is checked after the first job, and an idle worker already needs around 250 MB.

### Programmatic Workers

```typescript
import { Worker, QueueWorker, WorkerManager } from '@stacksjs/queue'

// Start a worker
const worker = new QueueWorker({
  queues: ['default', 'emails'],
  concurrency: 5,
  maxJobs: 1000
})

await worker.start()

// Worker manager for multiple workers
const manager = new WorkerManager()
manager.addWorker('default', { concurrency: 3 })
manager.addWorker('emails', { concurrency: 2 })
await manager.start()

// Graceful shutdown
process.on('SIGTERM', async () => {
  await manager.stop()
})
```

### Worker Functions

```typescript
import {
  startProcessor,
  stopProcessor,
  isWorkerRunning,
  getActiveJobCount
} from '@stacksjs/queue'

// Start processing
await startProcessor({
  queues: ['default'],
  concurrency: 5
})

// Check status
const running = isWorkerRunning()
const activeJobs = getActiveJobCount()

// Stop processing
await stopProcessor()
```

Operator controls accept `--queue name` and `--queue=name` with identical
scoping. A missing queue value is rejected. `queue:clear --queue name --force`
removes only that queue's control messages; `queue:flush` applies the same
filter to failed-job records. Omitting `--force` refuses either deletion.

## Failed Jobs

### Managing Failed Jobs

```typescript
import {
  executeFailedJobs,
  retryFailedJob,
  FailedJobManager,
} from '@stacksjs/queue'

// Get failed jobs
const manager = new FailedJobManager()
const failedJobs = await manager.all()

// Retry a specific failed job
await retryFailedJob(failedJobId)

// Retry all failed jobs
await executeFailedJobs()

// Delete a failed job
await manager.delete(failedJobId)

// Clear all failed jobs
await manager.flush()
```

### Failed Job Notifications

```typescript
import {
  configureFailedJobNotifications,
  FailedJobNotifier,
  notifyJobFailed
} from '@stacksjs/queue'

// Configure notifications
configureFailedJobNotifications({
  channels: ['email', 'slack'],
  email: {
    to: 'admin@example.com'
  },
  slack: {
    webhook: 'https://hooks.slack.com/...'
  }
})

// Get notifier instance
const notifier = getFailedJobNotifier()

// Manual notification
await notifyJobFailed({
  job: 'SendEmail',
  error: new Error('SMTP connection failed'),
  data: { to: 'user@test.com' },
  attempts: 3
})
```

## Middleware

### Built-in Middleware

```typescript
import {
  middleware,
  RateLimitMiddleware,
  UniqueJobMiddleware,
  ThrottleMiddleware,
  WithoutOverlappingMiddleware,
  SkipIfMiddleware,
  FailureMiddleware,
} from '@stacksjs/queue'

// Rate limiting
export default class SendNotification extends Job {
  middleware = [
    new RateLimitMiddleware({
      key: 'notifications',
      maxAttempts: 100,
      decayMinutes: 1
    })
  ]
}

// Unique jobs (prevent duplicates)
export default class ProcessOrder extends Job {
  middleware = [
    new UniqueJobMiddleware({
      key: (data) => `order:${data.orderId}`,
      ttl: 3600
    })
  ]
}

// Throttle
export default class SendEmail extends Job {
  middleware = [
    new ThrottleMiddleware({
      maxAttempts: 10,
      seconds: 60
    })
  ]
}

// Prevent overlapping
export default class GenerateReport extends Job {
  middleware = [
    new WithoutOverlappingMiddleware({
      key: 'report-generation',
      releaseAfter: 300
    })
  ]
}

// Skip if condition
export default class SyncData extends Job {
  middleware = [
    new SkipIfMiddleware(async (data) => {
      return await isMaintenanceMode()
    })
  ]
}
```

## Priority Queues

```typescript
import { PriorityQueue } from '@stacksjs/queue'

const queue = new PriorityQueue('orders')

// Add with priority (higher = more important)
await queue.add({ orderId: 1 }, { priority: 10 }) // High priority
await queue.add({ orderId: 2 }, { priority: 5 })  // Normal
await queue.add({ orderId: 3 }, { priority: 1 })  // Low priority

// Jobs are processed in priority order
```

## Dead Letter Queue

```typescript
import { DeadLetterQueue } from '@stacksjs/queue'

const dlq = new DeadLetterQueue({
  maxRetries: 3,
  retentionDays: 7
})

// Failed jobs automatically move to DLQ
// Review and reprocess
const deadJobs = await dlq.list()
await dlq.retry(deadJobId)
await dlq.discard(deadJobId)
```

## Queue Events

```typescript
import {
  QueueEvents,
  onQueueEvent,
  OnQueueEvent,
  emitQueueEvent,
  QueueMetrics
} from '@stacksjs/queue'

// Listen to events
onQueueEvent('job:completed', (payload) => {
  console.log(`Job ${payload.jobId} completed`)
})

onQueueEvent('job:failed', (payload) => {
  console.log(`Job ${payload.jobId} failed: ${payload.error}`)
})

// Available events
// - job:dispatched
// - job:started
// - job:completed
// - job:failed
// - job:retrying
// - worker:started
// - worker:stopped

// Get metrics
const metrics = new QueueMetrics()
console.log(await metrics.getJobStats())
console.log(await metrics.getQueueDepth('default'))
```

### The `@OnQueueEvent` decorator

`@OnQueueEvent` subscribes an **instance method**, and it subscribes it on `new` —
not when the class is declared. A class you never construct never receives events,
so the decorator on its own does nothing:

```typescript
import type { QueueEventPayload } from '@stacksjs/queue'
import { getQueueEvents, OnQueueEvent } from '@stacksjs/queue'

class OrderNotifications {
  private failures = 0

  @OnQueueEvent('job:failed')
  onJobFailed(payload: QueueEventPayload) {
    this.failures++ // `this` is the OrderNotifications instance
  }
}

// Required. Two things happen here: the subscription is created, and the binding
// keeps the listener alive.
export const orderNotifications = new OrderNotifications()
```

Keeping the binding matters. The global emitter is process-wide and would otherwise
own every listener ever constructed, so it holds them **weakly**: a listener that
nothing else references is garbage, and once it is collected it stops receiving
events. Hold it in a module-level binding, a container, or a registry.

For deterministic teardown, unsubscribe everything an instance subscribed:

```typescript
getQueueEvents().unsubscribeListener(orderNotifications) // → number removed
getQueueEvents().listenerCount('job:failed')             // live handlers
getQueueEvents().off('job:failed')                       // clear the event wholesale
```

The decorator throws a `TypeError` at class-definition time rather than misbehave
quietly. It rejects static methods, fields, accessors and whole classes — none of
them have an instance to bind to, so call `onQueueEvent(event, handler)` directly
instead — and it rejects legacy `experimentalDecorators` decoration, which gives a
method decorator no construction-time hook at all.

## Health Checks

```typescript
import {
  checkQueueHealth,
  isQueueHealthy,
  createHealthCheckHandler
} from '@stacksjs/queue'

// Check health
const health = await checkQueueHealth()
console.log(health.status)  // 'healthy' | 'degraded' | 'unhealthy'
console.log(health.queues)  // Queue-specific status
console.log(health.workers) // Worker status

// Simple boolean check
const healthy = await isQueueHealthy()

// Create HTTP handler for health endpoint
const handler = createHealthCheckHandler()
// Returns Response with health status JSON
```

## Job Scheduling

```typescript
import {
  startScheduler,
  stopScheduler,
  getSchedulerStatus,
  triggerJob,
  getRegisteredJobs
} from '@stacksjs/queue'

// Start the scheduler
await startScheduler()

// Check status
const status = getSchedulerStatus()
console.log(status.running)
console.log(status.nextRunTimes)

// Get registered scheduled jobs
const jobs = getRegisteredJobs()

// Manually trigger a scheduled job
await triggerJob('daily-report')

// Stop scheduler
await stopScheduler()
```

## Testing

```typescript
import {
  fake,
  restore,
  QueueTester,
  createQueueTester,
  getFakeQueue,
  isFaked,
  expectJobToFail,
  runTestJob
} from '@stacksjs/queue'

// Fake the queue (jobs aren't actually processed)
fake()

// Dispatch job during test
await dispatch('send-email', { to: 'test@example.com' })

// Get dispatched jobs
const fakeQueue = getFakeQueue()
const jobs = fakeQueue.dispatched('send-email')
expect(jobs).toHaveLength(1)

// Assert job was dispatched
expect(fakeQueue.hasDispatched('send-email')).toBe(true)

// Assert job data
expect(fakeQueue.dispatched('send-email')[0].data).toEqual({
  to: 'test@example.com'
})

// Run job in test (actually execute)
const result = await runTestJob('send-email', { to: 'test@example.com' })

// Test job failure
await expectJobToFail('invalid-job', { data: 'bad' })

// Restore real queue
restore()
```

## Job Discovery

```typescript
import {
  discoverJobs,
  getAllJobs,
  getJob,
  executeJob,
  getScheduledJobs,
  jobRegistry
} from '@stacksjs/queue'

// Discover all jobs in app/Jobs
await discoverJobs()

// Get all discovered jobs
const jobs = getAllJobs()

// Get specific job
const job = getJob('SendWelcomeEmail')

// Execute a job directly
await executeJob('SendWelcomeEmail', { userId: 1 })

// Get only scheduled jobs
const scheduledJobs = getScheduledJobs()
```

## Rate Limiting & Locking

```typescript
import { RateLimiter, DistributedLock } from '@stacksjs/queue'

// Rate limiter
const limiter = new RateLimiter({
  key: 'api-calls',
  maxAttempts: 100,
  decaySeconds: 60
})

if (await limiter.attempt()) {
  // Process request
} else {
  // Rate limited
}

// Distributed lock
const lock = new DistributedLock('resource-key')
if (await lock.acquire(30)) { // 30 second lock
  try {
    await doExclusiveWork()
  } finally {
    await lock.release()
  }
}
```

## Leader Election

```typescript
import { LeaderElection } from '@stacksjs/queue'

// For horizontal scaling
const election = new LeaderElection('worker-leader')

// Only leader processes scheduled jobs
if (await election.isLeader()) {
  await processScheduledJobs()
}
```

## Edge Cases

### Handling Job Timeouts

```typescript
export default class LongRunningJob extends Job {
  timeout = 300 // 5 minutes

  async handle(data: any) {
    // If job exceeds timeout, it's marked as failed
    await veryLongProcess()
  }

  async timedOut(data: any) {
    // Called when job times out
    await cleanup(data)
  }
}
```

### Graceful Shutdown

```typescript
import { stopProcessor } from '@stacksjs/queue'

process.on('SIGTERM', async () => {
  // Stop reserving new jobs, then wait out the in-flight ones.
  await stopProcessor({ graceMs: 30_000 })
  process.exit(0)
})
```

There is no force option, because there is nothing to force: a job that is still
running when the grace period expires keeps its reservation, and the next
worker's sweep reclaims it. `graceMs` defaults to 10 seconds.

On Linux, database reservations record the machine, boot and process birth
identity and PID namespace of their worker. A restarted worker can reclaim a
positively dead local owner immediately. PID reuse cannot impersonate the
previous owner. Foreign owners or namespaces, unavailable process information
and older reservations keep the configured reservation TTL. Recovery compares the original reservation
and payload before updating it, so a concurrent claim remains protected.

Application checkpoints can use `captureProcessLeaseOwner()` and
`processLeaseOwnerStatus(owner)` from `@stacksjs/queue` to apply the same
ownership proof to their own durable leases. An `unknown` result never
authorizes early recovery.

### Job Retries with Backoff

```typescript
export default class UnreliableJob extends Job {
  tries = 5
  backoff = [60, 300, 900, 3600] // Exponential backoff

  // Or use backoff strategy
  backoffStrategy = 'exponential' // linear, exponential, or custom
}
```

## API Reference

### Dispatch Functions

| Function | Description |
|----------|-------------|
| `dispatch(job, data)` | Dispatch job to queue |
| `dispatchSync(job, data)` | Execute job immediately |
| `dispatchIf(condition, job, data)` | Conditional dispatch |
| `dispatchUnless(condition, job, data)` | Inverse conditional |
| `dispatchAfter(delay, job, data)` | Delayed dispatch |
| `dispatchChain(jobs)` | Sequential jobs |
| `chain()` | Chain builder |
| `batch(jobs)` | Batch processor |

### Worker Methods

| Method | Description |
|--------|-------------|
| `startProcessor(options)` | Start processing |
| `stopProcessor()` | Stop processing |
| `isWorkerRunning()` | Check worker status |
| `getActiveJobCount()` | Get active jobs |

### Failed Job Methods

| Method | Description |
|--------|-------------|
| `executeFailedJobs()` | Retry all failed |
| `retryFailedJob(id)` | Retry specific job |
| `FailedJobManager.all()` | List failed jobs |
| `FailedJobManager.delete(id)` | Delete failed job |
| `FailedJobManager.flush()` | Clear all failed |

### Job Class Properties

| Property | Description |
|----------|-------------|
| `queue` | Queue name |
| `tries` | Max attempts |
| `backoff` | Retry delay (seconds) |
| `timeout` | Max execution time |
| `middleware` | Job middleware array |

## Related Resources

### Underlying Libraries

The Stacks queue package is built on these zero-dependency libraries from the Stacks ecosystem:

- **[bun-queue](https://github.com/stacksjs/bun-queue)** - Redis-backed job queue for Bun. For advanced configuration or standalone usage, see the [bun-queue documentation](https://github.com/stacksjs/bun-queue).

### Related Stacks Packages

- **[Scheduler Package](/packages/scheduler)** - Schedule recurring tasks using cron expressions
- **[Events Package](/packages/events)** - Dispatch jobs in response to application events
- **[Notifications Package](/packages/notifications)** - Queue notification delivery
- **[Cache Package](/packages/cache)** - Cache job results or use Redis for both caching and queuing
- **[Logging Package](/packages/logging)** - Log job execution and failures

### Related Guides

- **[Jobs & Queues Basics](/basics/jobs)** - Getting started with jobs in Stacks
- **[Error Handling](/basics/error-handling)** - Handling job failures gracefully

### External Resources

- [Redis Pub/Sub](https://redis.io/docs/manual/pubsub/) - Understanding Redis messaging
- [Background Jobs Best Practices](https://devcenter.heroku.com/articles/background-jobs-queueing) - Heroku guide on job queues
