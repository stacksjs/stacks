# Job Batching, Discovery, Queue Workers, and `config/queue.ts`

Deep reference for `stacks-queue`. Load when using `Batch`/`jobBatch`, `discoverJobs`/`jobRegistry`, queue-level scheduling, DB/Redis worker loop mechanics, or `config/queue.ts` options.

## Table of Contents

- [Job batching (`Batch` & `jobBatch`)](#job-batching-batch--jobbatch)
- [Job discovery and backoff config](#job-discovery-and-backoff-config)
- [Running one job directly](#running-one-job-directly)
- [Queue workers (database & Redis)](#queue-workers-database--redis)
- [Queue-level scheduler and `config/queue.ts`](#queue-level-scheduler-and-configqueuets)

## Job batching (`Batch` & `jobBatch`)

```typescript
import { Batch, jobBatch } from '@stacksjs/queue'

const dispatched = await Batch.create([
  { job: SendEmail, payload: { to: 'a@b.com' } },
  { job: ProcessImage, payload: { id: 1 } },
])
  .name('welcome-batch')
  .onQueue('default')
  .allowFailures()
  .then(async (b) => {})
  .catch(async (b, err) => {})
  .finally(async (b) => {})
  .progress(async (b) => {})
  .dispatch()

const b = await Batch.find(dispatched.id)
// b.progress(), pendingJobs(), failedJobs(), completedJobs(), finished(), cancelled(), cancel(), add([...]), delete(), fresh()
// Static: Batch.all(), Batch.prune(olderThanHours = 24)
```

- Stored in `job_batches` (DB) or `stacks:batch:{id}` (Redis). Callbacks live in an in-memory `Map` (dispatching process only; see `DURABLE-WORKFLOWS.md` for persistent batch handlers).
- Without `allowFailures()`, first failure cancels remaining batch jobs (workers skip cancelled `_batchId`).

## Job discovery and backoff config

- `discoverJobs()` scans `app/Jobs/**/*.{ts,js}` (skips `.test.`, `.spec.`, `index`). Helpers: `getJob(name)`, `getScheduledJobs()`, `getAllJobs()`, `executeJob(name, payload)`, singleton `jobRegistry`.
- `backoffConfig`: `{ strategy?: 'fixed' | 'linear' | 'exponential' | 'random', initialDelay?, factor?, maxDelay?, jitter?: { enabled?, factor?, minDelay?, maxDelay? } }`, in milliseconds (`backoff` is in seconds). Every driver computes a retry's delay from it.
- Precedence: a dispatch's `.backoff()` beats the job file; within one place `backoffConfig` beats `backoff`. `maxDelay` (default 12 hours) caps the wait after jitter. `jitter: { enabled: false }` makes waits exact; without a `jitter` block `STACKS_QUEUE_RETRY_JITTER` (0.2) applies.
- Database and SQS wait whole seconds, rounded up. Redis stores the waits with the job at dispatch, and `RedisQueue.requeue()` carries on with the schedule.

## Running one job directly

- **In an app or script:** `await runJob('SendInvoice', { payload, context })` from `@stacksjs/queue` loads `app/Jobs/SendInvoice.ts` and runs it in-process with its middleware. A missing job throws.
- **In a test:** `runTestJob(jobModule, data)` and `expectJobToFail(jobModule, data, /message/)` take the imported module, not a name.
- `isBatchCancelled(batchId)` lets a long handler stop early; `moveToFailedJobs(job, error, metrics)` is the worker's own path, not something a handler calls.

## Queue workers (database & Redis)

```typescript
import { executeFailedJobs, getActiveJobCount, isWorkerRunning, retryFailedJob, startProcessor, stopProcessor } from '@stacksjs/queue'

await startProcessor('default', { concurrency: 5 })
await stopProcessor()
```

- **Database worker:** polls `jobs` every 1s, refreshes distinct queues every 10s, claims atomically via `SELECT` + `UPDATE ... WHERE reserved_at IS NULL`, deletes on success, retries with `available_at = now + backoff`, or moves to `failed_jobs` once attempts reach `tries`. Records Linux process incarnation ownership (`captureProcessLeaseOwner()` / `processLeaseOwnerStatus()`) so dead local worker leases recover early before TTL.
- **Redis worker:** wraps `bun-queue` (`RedisQueue.process(concurrency, handler)`); handler throws on failure for built-in retries.
- **Pausing:** `pauseQueue(name, seconds = 300)` / `resumeQueue(name)`, `buddy queue:pause --queue=<name> [--for=seconds]` / `queue:resume`, and the circuit breaker stop every worker (database, Redis, SQS, memory) from taking new jobs of that queue; running jobs finish. State is in `queue_circuit_state` in the app's database, by queue name, for every connection; without the table nothing pauses. The breaker counts jobs that succeed and jobs that fail for good on each driver. `RedisQueue.pause()` is a separate bun-queue flag: a queue runs only when neither pause is set, and neither resume lifts the other.
- **CLI flags:** `buddy queue:work --connection <name> --queue <name> --max-jobs N --max-time S --memory MB` (exits 0 when a bound is reached for supervisor restart). `--stop-when-empty` exits 0 once no job is due, waiting for a retry, or running in that worker: use it for scripts and CI, not under a supervisor. `queue:clear` and `queue:flush` require `--force` and preserve unrelated queues.

## Queue-level scheduler and `config/queue.ts`

- Queue scheduler (`queue/src/scheduler.ts`): `startScheduler({ checkInterval: 60000, timezone: 'UTC', preventOverlapping: true })`, `stopScheduler()`, `getSchedulerStatus()`, `triggerJob(name)`.
- `config/queue.ts`: `default` (`env.QUEUE_DRIVER || (prod ? 'database' : 'sync')`), `connections` (`sync`, `database` with `retryAfter: 90`, `redis` with `prefix: 'stacks:queue'`, `sqs`, `memory`), `failed`, `batching`, `worker: { concurrency: 5, shutdownTimeout: 30000 }`.
- `redis` tuning keys: `distributedLock`, `stalledJobCheckInterval`, `maxStalledJobRetries`, `limiter` (with `QUEUE_RATE_LIMIT_ENABLED`), `metrics`, `defaultDeadLetterOptions`, `horizontalScaling` (`leaderElection`), and `defaultJobOptions`.
- `RateLimited` and `ThrottlesExceptions` middleware share counters across workers when `config/cache.ts` uses Redis or database (per-process under memory cache).
