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

A job is a file in `app/Jobs/`. Queue it by its file name:

```typescript
import { job } from '@stacksjs/queue'

await job('SendWelcomeEmail', { userId: 1 }).dispatch()
```

A worker (`buddy queue:work`) then runs it. In an app, `job` is imported for you.

## Defining Jobs

### File-Based Jobs

```typescript
// app/Jobs/SendWelcomeEmail.ts
import { mail } from '@stacksjs/email'
import { Job } from '@stacksjs/queue'

export default new Job({
  name: 'SendWelcomeEmail',
  description: 'Welcome a new user',
  queue: 'emails',
  tries: 3,
  backoff: 60, // seconds between tries, or an array: [60, 300, 900]
  timeout: 120, // seconds

  async handle(payload: { userId: number }) {
    const user = User.find(payload.userId)
    if (!user)
      return

    await mail.send({ to: user.email, subject: 'Welcome', text: `Hello ${user.name}` })
  },
})
```

`name` is optional and defaults to the file name. Instead of `handle`, a job can name an action to run: `action: 'SendWelcomeEmail'`. There is no `failed` method on a job: see [Reacting to a failure](#reacting-to-a-failure).

### Dispatching the Job Itself

A job you have imported can be dispatched directly, and TypeScript then checks the payload:

```typescript
import SendWelcomeEmail from '../Jobs/SendWelcomeEmail'

await SendWelcomeEmail.dispatch({ userId: 1 })
```

## Dispatching Jobs

### Basic Dispatch

```typescript
import { job } from '@stacksjs/queue'

// Queued, for a worker to run
await job('ProcessOrder', { orderId: 1 }).dispatch()

// Run here and now, without the queue
await job('ProcessOrder', { orderId: 1 }).dispatchNow()

// Options of this one dispatch win over the job file's
await job('ProcessOrder', { orderId: 1 })
  .onQueue('orders')
  .tries(5)
  .timeout(300)
  .backoff([60, 300, 900])
  .dispatch()
```

### Conditional Dispatch

```typescript
await job('SendNotification', { userId }).dispatchIf(isActive)
await job('SendMarketing', { userId }).dispatchUnless(optedOut)
```

### Delayed Dispatch

```typescript
// Runs no earlier than 60 seconds from now
await job('SendReminder', { userId }).delay(60).dispatch()
```

### Job Chains

Each step starts once the one before it has succeeded. A step that fails for good stops the chain:

```typescript
import { jobChain } from '@stacksjs/queue'

await jobChain([
  { job: 'ValidateOrder', payload: { orderId: 1 } },
  { job: 'ProcessPayment', payload: { orderId: 1 }, options: { tries: 5 } },
  { job: 'SendConfirmation', payload: { orderId: 1 } },
])
  .onQueue('orders')
  .catchJob('RefundOrder', { orderId: 1 })
  .dispatch()
```

The remaining steps travel with the job, so a chain survives a worker restart. `catchJob` does too; `catch(error => ...)` takes a function, which only the process that dispatched the chain can call.

### Batch Processing

A batch takes imported jobs and runs them in parallel:

```typescript
import { jobBatch } from '@stacksjs/queue'
import ProcessUser from '../Jobs/ProcessUser'

const batch = await jobBatch([
  { job: ProcessUser, payload: { userId: 1 } },
  { job: ProcessUser, payload: { userId: 2 } },
])
  .name('Process users')
  .allowFailures() // carry on when one fails
  .thenHandler({ kind: 'job', name: 'NotifyComplete' })
  .dispatch()

await batch.progress() // percentage done
await batch.failedJobs() // how many failed
await batch.cancel()
```

`thenHandler`, `catchHandler` and `finallyHandler` are stored with the batch and run whichever worker finishes it. `then`, `catch`, `finally` and `progress` take functions, which run only in the process that dispatched the batch.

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

### Starting a Worker from Code

`buddy queue:work` is a thin wrapper around `startProcessor`:

```typescript
import { getActiveJobCount, isWorkerRunning, startProcessor, stopProcessor } from '@stacksjs/queue'

// Resolves once the worker has stopped, so do not await it before going on
void startProcessor('high,default', {
  concurrency: 5,
  maxJobs: 1000,
  maxTimeSeconds: 3600,
  maxMemoryMb: 512,
})

isWorkerRunning()
getActiveJobCount()

// Take no more jobs, and give the running ones up to 30 seconds
await stopProcessor({ graceMs: 30_000 })
```

Operator controls accept `--queue name` and `--queue=name` with identical
scoping. A missing queue value is rejected. `queue:clear --queue name --force`
removes only that queue's control messages; `queue:flush` applies the same
filter to failed-job records. Omitting `--force` refuses either deletion.

### Pausing a Queue

A paused queue keeps its jobs, and accepts new ones, while no worker starts any of them:

```bash
buddy queue:pause --queue=emails # for five minutes
buddy queue:pause --queue=emails --for=3600
buddy queue:resume --queue=emails
```

```typescript
import { pauseQueue, resumeQueue } from '@stacksjs/queue'

await pauseQueue('emails', 3600) // seconds, 300 by default
await resumeQueue('emails')
```

The database, Redis, SQS and memory workers all follow it. A worker stops taking jobs the next time it looks for one, at most a second later for Redis and the database, and finishes the jobs it is running. The queue goes on by itself when the time is up. A worker started with `--stop-when-empty` waits for a paused queue that still holds jobs.

A pause goes by the name of the queue, whatever connection it is on, and is stored in the `queue_circuit_state` table of the app's database. So Redis and SQS workers need that database too: `buddy migrate` creates the table, and without it nothing can be paused. While the database cannot be reached, a worker leaves each queue as it last saw it.

**The circuit breaker** pauses a queue in the same way, for five minutes, when at least half of the jobs that ended within five minutes failed for good, and at least ten ended. Workers on every connection count towards it. A failure that is tried again does not count, and `resumeQueue()` starts the count again.

**`RedisQueue.pause()`** is another pause: a flag in Redis that belongs to bun-queue, without an end. The two do not touch each other. A queue runs when neither is set, and each is lifted only by its own `resume`. Use `pauseQueue()` unless something other than Stacks takes jobs from the same Redis queue.

## Failed Jobs

### Managing Failed Jobs

A job that has used up its tries is kept in `failed_jobs`.

```bash
buddy queue:failed                    # list them
buddy queue:failed --since 1h
buddy queue:retry 42                  # one job
buddy queue:retry --all
buddy queue:forget 42                 # delete one
buddy queue:prune-failed              # delete the old ones
buddy queue:flush --force             # delete them all
```

The same from code:

```typescript
import { executeFailedJobs, forgetFailedJob, pruneFailedJobs, retryFailedJob } from '@stacksjs/queue'

await retryFailedJob(42)
const retried = await executeFailedJobs('emails') // or every queue, without a name
const deleted = await forgetFailedJob(42) // false when there was no such job
const pruned = await pruneFailedJobs(24 * 7) // failed more than a week ago
```

### Reacting to a Failure

Listen for `job:failed` in the worker's process. It fires for every failed try, with the number of tries so far:

```typescript
import { onQueueEvent } from '@stacksjs/queue'

onQueueEvent('job:failed', ({ jobId, queueName, error, attemptsMade }) => {
  console.error(`Job ${jobId} on ${queueName} failed (try ${attemptsMade}): ${error?.message}`)
})
```

### Failed Job Notifications

`configureFailedJobNotifications` says where to send word of a failure, and `notifyJobFailed` sends it. The worker does not call it by itself, so call it where you decide a failure matters:

```typescript
import { configureFailedJobNotifications, notifyJobFailed, onQueueEvent } from '@stacksjs/queue'

configureFailedJobNotifications({
  channels: ['email', 'slack'], // also 'discord', 'webhook' and 'log'
  email: { to: 'admin@example.com' },
  slack: { webhookUrl: process.env.SLACK_WEBHOOK_URL! },
})

onQueueEvent('job:failed', async ({ jobId, queueName, error, attemptsMade = 1 }) => {
  if (attemptsMade < 3)
    return

  await notifyJobFailed({
    id: jobId ?? '',
    name: `Job ${jobId}`, // the event names the job's queue and id, not its class
    queue: queueName ?? 'default',
    payload: {},
    exception: error?.stack ?? '',
    failedAt: new Date(),
    attempts: attemptsMade,
    maxAttempts: 3,
  })
})
```

## Middleware

Middleware wraps `handle`. Declare it on the job, or add it to one dispatch with `.middleware(...)`:

```typescript
import { FailOnException, Job, RateLimited, Skip, ThrottlesExceptions, WithoutOverlapping } from '@stacksjs/queue'

export default new Job({
  name: 'SyncAccount',
  middleware: [
    // Skip the run while a condition holds
    Skip.when(() => process.env.SYNC_PAUSED === 'true'),

    // One run per account at a time; a second goes back to the queue for 30 seconds
    WithoutOverlapping(({ payload }) => `account:${(payload as { accountId: number }).accountId}`, { releaseAfter: 30 }),

    // At most 100 runs a minute, counted together by every worker
    RateLimited('sync', { maxAttempts: 100, decaySeconds: 60 }),

    // After 5 exceptions in 10 minutes, wait before trying again
    ThrottlesExceptions(5, 600, { backoff: 120 }),

    // An error retrying cannot fix fails the job at once
    FailOnException(TypeError),
  ],

  async handle(payload: { accountId: number }) {
    await syncAccount(payload.accountId)
  },
})
```

`RateLimited` and `WithoutOverlapping` put a held-back job on the queue again; pass `dontRelease: true` to drop it instead. To keep a second copy from being queued at all, use a [unique job](#unique-jobs).

Your own middleware is a function:

```typescript
import type { JobMiddlewareFn } from '@stacksjs/queue'

export const timed: JobMiddlewareFn = async (context, next) => {
  const started = performance.now()
  await next()
  console.log(`${context.jobName} took ${Math.round(performance.now() - started)}ms`)
}
```

## Priorities

Give urgent work its own queue and name the queues in order. A worker looks at the later ones only when the earlier ones are empty:

```bash
buddy queue:work --queue=high,default,low
```

```typescript
await job('ChargeCard', { orderId }).onQueue('high').dispatch()
```

## Dead Letters

A job that keeps failing, or whose payload is found to be poisonous, is moved to `dead_letter_jobs` instead of being tried forever:

```typescript
import { listDeadLetterJobs, purgeDeadLetterJobs, retryDeadLetterJob } from '@stacksjs/queue'

const letters = await listDeadLetterJobs({ queue: 'emails', limit: 50 })
for (const letter of letters)
  console.log(letter.id, letter.reason, letter.exception)

await retryDeadLetterJob(letters[0]!.id) // back onto its queue, with its tries reset
await purgeDeadLetterJobs(30) // older than 30 days
```

## Queue Events

```typescript
import { onQueueEvent, QueueMetrics } from '@stacksjs/queue'

const stop = onQueueEvent('job:completed', ({ jobId, duration }) => {
  console.log(`Job ${jobId} completed in ${duration}ms`)
})
stop() // stop listening

// What this process has seen since the object was made
const metrics = new QueueMetrics()
const { counts, averageDuration, throughputPerMinute, recentErrors } = metrics.getMetrics()
```

| Event | When |
|-------|------|
| `job:added` | A job was queued |
| `job:processing` | A worker started a try |
| `job:completed`, `job:failed` | How a try ended. A job that fails three times raises `job:failed` three times |
| `job:retrying` | A failed job went back on the queue, with the `error`, the tries used (`attemptsMade`) and the wait in seconds (`delay`) |
| `job:stalled` | A job came back because its worker disappeared (see below) |
| `job:progress` | `setJobProgress()` stored a new value, in `progress` |
| `queue:paused`, `queue:resumed` | A queue was [paused or resumed](#pausing-a-queue), by hand or by the circuit breaker. Once for each change, however many workers follow it |
| `queue:error` | A worker could not reach its queue. At most once a minute for each queue |
| `worker:started`, `worker:stopped` | A worker began, and stopped after its last job, with its `workerId` |
| `batch:added` | A batch was dispatched |
| `batch:completed`, `batch:failed` | How a batch ended, once. A batch that allows failures completes |

Events are raised in the process that does the work: a listener in the web server hears `job:added`, not `job:completed`. The database, Redis, SQS and memory workers all raise them. The sync driver runs the job where it is dispatched, without a worker, and raises only `job:added`.

`job:stalled` depends on what a driver can tell:

- **Database**: the worker that takes the job back from a dead one raises it, before the job runs again.
- **Redis**: the process whose check puts the job back raises it. That can be one that only dispatches.
- **SQS**: the message returns by itself, and SQS does not say why. It is raised only for a job received again after its last try, which no failure or retry explains.
- **Memory**: the jobs are gone with the process, so it is never raised.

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

A job with a `rate` runs on a schedule:

```typescript
// app/Jobs/DailyReport.ts
import { Job } from '@stacksjs/queue'

export default new Job({
  name: 'DailyReport',
  rate: '0 8 * * *', // every day at 8:00; `Every` from @stacksjs/types names the common ones
  async handle() {
    await sendDailyReport()
  },
})
```

```bash
buddy queue:schedule           # run the scheduler
buddy queue:schedule --list    # show what is scheduled
```

From code:

```typescript
import { getSchedulerStatus, startScheduler, stopScheduler, triggerJob } from '@stacksjs/queue'

await startScheduler()

const { isRunning, jobs } = getSchedulerStatus()
for (const { name, schedule, nextRun } of jobs)
  console.log(name, schedule, nextRun)

await triggerJob('DailyReport') // queue it now, whatever its schedule
await stopScheduler()
```

## Testing

While the queue is faked, dispatched jobs are recorded and not run:

```typescript
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { expectJobToFail, fake, getFakeQueue, job, restore, runTestJob } from '@stacksjs/queue'
import SendWelcomeEmail from '../../app/Jobs/SendWelcomeEmail'

beforeEach(() => { fake() })
afterEach(() => restore())

test('registering queues the welcome email', async () => {
  await job('SendWelcomeEmail', { userId: 1 }).dispatch()

  const queue = getFakeQueue()!
  queue.assertDispatched('SendWelcomeEmail', dispatched => dispatched.data.userId === 1)
  queue.assertDispatchedTimes('SendWelcomeEmail', 1)
  queue.assertNotDispatched('SendInvoice')
  expect(queue.dispatched('SendWelcomeEmail')).toHaveLength(1)
})

test('the job itself', async () => {
  // Runs `handle` directly, in this process
  await runTestJob({ handle: SendWelcomeEmail.handle! }, { userId: 1 })
  await expectJobToFail({ handle: async () => { throw new Error('No connection') } }, {}, 'No connection')
})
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

## Locks and Leader Election on Redis

These come from bun-queue, take a Redis client, and work whatever queue driver the app uses:

```typescript
import { DistributedLock, LeaderElection } from '@stacksjs/queue'
import { RedisClient } from 'bun'

const redis = new RedisClient(process.env.REDIS_URL)

// Runs the function while no other process holds the lock
const lock = new DistributedLock(redis)
await lock.withLock('nightly-import', async () => {
  await importCatalogue()
})

// One process of many is the leader at any time
const election = new LeaderElection(redis)
await election.start()
if (election.isCurrentLeader())
  await compactIndexes()
```

## Edge Cases

### Handling Job Timeouts

A job that runs past its `timeout` (in seconds) fails that try with a timeout error, and is tried again like any other failure. Clean up in a `finally`, or listen for `job:failed`: a job has no timeout hook of its own.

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
import { Job } from '@stacksjs/queue'

export default new Job({
  name: 'CallPartnerApi',
  tries: 5,
  backoff: [60, 300, 900, 3600], // seconds before the 2nd, 3rd, 4th and 5th try
  handle: async () => { await callPartner() },
})
```

A number waits the same time before every try. With an array shorter than the number of tries, the last delay repeats.

For a delay that is computed, use `backoffConfig`. Its times are in **milliseconds**:

```typescript
import { Job } from '@stacksjs/queue'

export default new Job({
  name: 'CallPartnerApi',
  tries: 6,
  backoffConfig: {
    strategy: 'exponential',
    initialDelay: 1000,
    factor: 2,
    maxDelay: 10_000,
    jitter: { enabled: false },
  }, // waits 1, 2, 4, 8 and 10 seconds
  handle: async () => { await callPartner() },
})
```

| Strategy | The wait before each retry | `factor` by default |
|----------|----------------------------|---------------------|
| `fixed` | `initialDelay` | Not used |
| `linear` | `initialDelay`, and `factor` times `initialDelay` more for every retry | 1 |
| `exponential` | `initialDelay`, multiplied by `factor` for every retry | 2 |
| `random` | Anything from `initialDelay` to `maxDelay`, or to `factor` times `initialDelay` without a `maxDelay` | 2 |

- **Defaults**: `strategy` is `exponential` and `initialDelay` is 1000.
- **Maximum**: no wait computed from the strategy is longer than `maxDelay`, jitter included. It is 12 hours by default, the most SQS can hold a message back.
- **Jitter**: `jitter` moves each wait up or down by at most its `factor` (0.2 is 20%, the default), within its own `minDelay` and `maxDelay`. Without a `jitter` block the wait is spread like a plain `backoff`: up to 20% longer, or what `STACKS_QUEUE_RETRY_JITTER` says. `jitter: { enabled: false }` keeps the waits exact.
- **Precedence**: `backoffConfig` is used when a job sets both. What a dispatch sets comes before the job file, so `.backoff([10])` replaces the file's `backoffConfig`.
- **Retry-After**: on the database and SQS drivers, an error with a longer `retryAfter` (seconds) wins, even over `maxDelay`.
- **Precision**: the database and SQS drivers wait whole seconds, rounded up. Memory and Redis keep the milliseconds.
- **Redis**: the waits are worked out when the job is dispatched and stored with it, up to 100 of them. A job a middleware holds back goes on where its schedule was.

## API Reference

### Dispatching

| Call | Description |
|------|-------------|
| `job(name, payload)` | Build a dispatch of the job file called `name` |
| `.dispatch()` | Queue it |
| `.dispatchNow()` | Run it here, without the queue |
| `.dispatchIf(condition)`, `.dispatchUnless(condition)` | Queue it conditionally |
| `.delay(seconds)` | Not before then |
| `.onQueue(name)`, `.onConnection(name)` | Where it goes |
| `.tries(n)`, `.timeout(seconds)`, `.backoff([...])`, `.lease(seconds)` | Override the job file |
| `.unique(options)`, `.withIdempotencyKey(key)` | Keep copies out |
| `.afterCommit()`, `.withoutCommit()` | Wait for the open transaction, or do not |
| `.middleware(...)`, `.encrypted()` | Wrap the run, or encrypt the stored payload |
| `jobChain([...])` | One after another |
| `jobBatch([...])` | In parallel, tracked together |

### Workers and Failed Jobs

| Function | Description |
|----------|-------------|
| `startProcessor(queues, options)` | Run a worker until it is stopped |
| `stopProcessor({ graceMs })` | Stop it, letting running jobs finish |
| `isWorkerRunning()`, `getActiveJobCount()` | What this process is doing |
| `retryFailedJob(id)`, `executeFailedJobs(queue?)` | Retry one, or all |
| `forgetFailedJob(id)`, `pruneFailedJobs(hours)` | Delete one, or the old ones |

### Job Options

| Option | Description |
|--------|-------------|
| `name`, `description` | What it is called; the name defaults to the file's |
| `handle` or `action` | What it does |
| `queue` | The queue it goes on |
| `tries`, `backoff` | How often, and how many seconds apart, it is tried |
| `backoffConfig` | A computed delay in milliseconds, instead of `backoff` |
| `timeout` | The longest one try may take, in seconds |
| `rate` | A cron expression to run it on |
| `middleware` | What wraps it |
| `encrypted` | Encrypt the stored payload |
| `enabled` | `false` takes a scheduled job off the schedule |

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
