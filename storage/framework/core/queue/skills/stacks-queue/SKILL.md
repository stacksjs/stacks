---
name: stacks-queue
description: Use for background jobs/queues - app/Jobs/, dispatch, workers, batches, failed jobs, Redis/DB. Covers @stacksjs/queue.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Queue System

`@stacksjs/queue` owns job definitions (`app/Jobs/`), fluent dispatch, job batching, DB/Redis workers, failed-job handling, and queue fakes. Pair with `stacks-jobs` for job authoring conventions.

## Disclosed References

Load only when your task touches that area:

- [Job Batching, Discovery, Queue Workers, and `config/queue.ts`](references/batching-and-workers.md) - `Batch`/`jobBatch`, `discoverJobs`/`jobRegistry`, DB/Redis worker loops, `captureProcessLeaseOwner()`, and `config/queue.ts`.
- [Queue Events, Health, Failed Notifications, Testing, and Redis Driver](references/events-health-and-redis.md) - `QueueEvents`, `checkQueueHealth`, webhook notifications, `FakeQueue`, and Redis leases/heartbeats.
- [Durable Workflows](DURABLE-WORKFLOWS.md) - transaction-aware dispatch, idempotency, payload serialization, trace propagation, persistent batch handlers, and dead letters.

## Key Paths

- Core source: `storage/framework/core/queue/src/` (all public imports come from `@stacksjs/queue`; narrow transactional insert: `@stacksjs/queue/utils` `storeJob`)
- App jobs & config: `app/Jobs/`, `config/queue.ts`
- Models: `Job` and `FailedJob` under `storage/framework/defaults/app/Models/`

## Creating and Dispatching Jobs

```typescript
// app/Jobs/SendWelcomeEmail.ts (always import Job from @stacksjs/queue - global `Job` is the model!)
import { Job } from '@stacksjs/queue'

export default new Job({
  name: 'SendWelcomeEmail',
  queue: 'emails',
  tries: 3,
  backoff: [10, 30, 60],
  timeout: 30,
  async handle(payload: { email: string; name: string }, context) {
    // ...
  },
})
```

```typescript
// Fluent builder (job name is compile-time checked against app/Jobs/)
import { job } from '@stacksjs/queue'

await job('SendWelcomeEmail', { email, name })
  .onQueue('emails')
  .delay(60)
  .tries(5)
  .timeout(30)
  .backoff([10, 30, 60])
  .withContext({ userId })
  .dispatch() // also: dispatchIf(cond), dispatchUnless(cond), dispatchAfter(sec), dispatchNow()
```

For transactional DB dispatch on the active SQL transaction, call `storeJob` from `@stacksjs/queue/utils`.

## Driver Policy and Evidence

Check `core/config/src/capabilities.ts`:

- **Production default is `database`:** setting `QUEUE_DRIVER=sync`, `memory`, `beanstalkd`, or an unknown driver in production throws loudly (never falls back to sync).
- **Local/dev default is `sync`** (runs inline; `dispatchAfter` uses `setTimeout`).
- **Supported/retained contracts:** `database` (embedded SQLite worker contract), `redis` (core persistence via `bun-queue`), `sqs` (partial - endpoint-mocked tests).

## Gotchas

- **Always `import { Job } from '@stacksjs/queue'`:** bare global `Job` is the database model, not the queue job class.
- **Import from `@stacksjs/queue` root, never `@stacksjs/queue/bun-queue`:** the old `bun-queue` subpath has no complete published runtime entry.
- **`fake()` is process-global:** always call `restore()` in `afterEach`/`afterAll` so later test files are not trapped on `FakeQueue`.
- **In-memory batch callbacks do not survive restarts:** see `DURABLE-WORKFLOWS.md` for persistent handlers.
- **Operator commands accept `--queue name` or `--queue=name`:** `queue:clear` and `queue:flush` require `--force` and only touch the named queue.
- **`worker.ts` attaches `unhandledRejection`/`uncaughtException` handlers on module load:** keep worker imports out of non-worker request paths.
