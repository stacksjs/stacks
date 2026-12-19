import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { Context } from '@stacksjs/utils'
import {
  Bus,
  clearInlineJobs,
  createEnvelope,
  createSqsQueue,
  decryptEnvelopePayload,
  drainMemoryQueue,
  encryptEnvelopePayload,
  FailOnException,
  fake,
  forgetFailedJob,
  getInlineJob,
  getMemoryQueue,
  Job,
  job,
  jobBatch,
  jobChain,
  MemoryQueue,
  parseEnvelope,
  processNextMemoryJob,
  pruneFailedJobs,
  RateLimited,
  registerInlineJob,
  resetMemoryQueues,
  resetMiddlewareStores,
  restore,
  signAwsV4Request,
  Skip,
  SqsError,
  ThrottlesExceptions,
  WithoutOverlapping,
} from '../src'

const TEST_KEY_1 = `base64:${Buffer.alloc(32, 0x11).toString('base64')}`
const TEST_KEY_2 = `base64:${Buffer.alloc(32, 0x22).toString('base64')}`

describe('Queue Laravel-parity features', () => {
  const savedEnv: Record<string, string | undefined> = {}

  beforeEach(() => {
    savedEnv.QUEUE_DRIVER = process.env.QUEUE_DRIVER
    savedEnv.APP_ENV = process.env.APP_ENV
    savedEnv.APP_KEY = process.env.APP_KEY
    savedEnv.APP_PREVIOUS_KEYS = process.env.APP_PREVIOUS_KEYS
    savedEnv.QUEUE_AFTER_COMMIT = process.env.QUEUE_AFTER_COMMIT
    restore()
    resetMemoryQueues()
    resetMiddlewareStores()
    clearInlineJobs()
    Context.flush()
  })

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    restore()
    resetMemoryQueues()
    resetMiddlewareStores()
    clearInlineJobs()
    Context.flush()
  })

  test('both sync dispatch APIs wait for the requested delay before running the handler', async () => {
    process.env.QUEUE_DRIVER = 'sync'
    let calls = 0
    const definition = { name: 'WaitForDispatch', handle() { calls++ } }
    registerInlineJob(definition.name, definition)
    for (const dispatch of [
      () => new Job(definition).dispatchAfter(1.25),
      () => job(definition.name as never).onConnection('sync').delay(1.25).dispatch(),
    ]) {
      calls = 0
      const scheduled = Promise.withResolvers<() => void>()
      const original = globalThis.setTimeout
      const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, delay?: number, ...args: unknown[]) => {
        if (delay !== 1250) return original(callback, delay, ...args)
        scheduled.resolve(callback)
        return 0 as unknown as ReturnType<typeof setTimeout>
      }) as typeof setTimeout)
      try {
        const pending = dispatch()
        const advance = await Promise.race([scheduled.promise, pending.then(() => undefined)])
        expect(calls).toBe(0)
        expect(advance).toBeFunction()
        advance!()
        await pending
        expect(calls).toBe(1)
      }
      finally {
        timer.mockRestore()
      }
    }
  })

  // ===========================================================================
  // 1. Native Job Chaining (Bus.chain / jobChain / ChainBuilder)
  // ===========================================================================
  describe('Native Job Chaining (Bus.chain / jobChain)', () => {
    test('executes chained jobs strictly in order on sync driver', async () => {
      process.env.QUEUE_DRIVER = 'sync'
      const order: string[] = []

      const j1 = new Job({ name: 'StepOne', handle: async (p: any) => { order.push(`1:${p?.id}`) } })
      const j2 = new Job({ name: 'StepTwo', handle: async (p: any) => { order.push(`2:${p?.id}`) } })
      const j3 = new Job({ name: 'StepThree', handle: async () => { order.push('3') } })

      const res = await Bus.chain([
        { job: j1, payload: { id: 'a' } },
        { job: j2, payload: { id: 'b' } },
        j3,
      ]).dispatch()

      expect(res.status).toBe('completed')
      expect(order).toEqual(['1:a', '2:b', '3'])
    })

    test('stops chain and invokes .catch() handler on failure (sync driver)', async () => {
      process.env.QUEUE_DRIVER = 'sync'
      const order: string[] = []
      let caughtError: Error | null = null

      const j1 = new Job({ name: 'Ok1', handle: async () => { order.push('1') } })
      const j2 = new Job({
        name: 'Boom',
        handle: async () => {
          order.push('2-fail')
          throw new Error('step 2 exploded')
        },
      })
      const j3 = new Job({ name: 'NeverRuns', handle: async () => { order.push('3') } })

      const res = await jobChain([j1, j2, j3])
        .catch((err) => { caughtError = err })
        .dispatch()

      expect(res.status).toBe('failed')
      expect(order).toEqual(['1', '2-fail'])
      expect(caughtError).toBeInstanceOf(Error)
      expect(caughtError!.message).toBe('step 2 exploded')
    })

    test('executes chain step-by-step on memory driver with serializable envelope state', async () => {
      process.env.QUEUE_DRIVER = 'memory'
      const order: string[] = []

      const j1 = new Job({ name: 'MemStep1', handle: async (p: any) => { order.push(`1:${p.v}`) } })
      const j2 = new Job({ name: 'MemStep2', handle: async (p: any) => { order.push(`2:${p.v}`) } })
      const j3 = new Job({ name: 'MemStep3', handle: async (p: any) => { order.push(`3:${p.v}`) } })

      const res = await Bus.chain([
        { job: j1, payload: { v: 'first' } },
        { job: j2, payload: { v: 'second' } },
        { job: j3, payload: { v: 'third' } },
      ])
        .onQueue('chain-q')
        .onConnection('memory')
        .dispatch()

      expect(res.status).toBe('queued')
      const mq = getMemoryQueue('chain-q')
      // Only step 0 is queued up-front; remaining steps live inside its serialized envelope!
      expect(mq.size('chain-q')).toBe(1)

      const firstRaw = mq.peek('chain-q')!
      const parsed = parseEnvelope(firstRaw.payload)
      expect(parsed.ok).toBe(true)
      if (parsed.ok) {
        expect(parsed.envelope.jobName).toBe('MemStep1')
        expect(parsed.envelope.chain?.stepIndex).toBe(0)
        expect(parsed.envelope.chain?.totalSteps).toBe(3)
        expect(parsed.envelope.chain?.remaining.map(s => s.jobName)).toEqual(['MemStep2', 'MemStep3'])
      }

      // Process step 1 -> automatically dispatches step 2
      expect(await processNextMemoryJob('chain-q')).toBe(true)
      expect(order).toEqual(['1:first'])
      expect(mq.size('chain-q')).toBe(1)

      // Process step 2 -> automatically dispatches step 3
      expect(await processNextMemoryJob('chain-q')).toBe(true)
      expect(order).toEqual(['1:first', '2:second'])
      expect(mq.size('chain-q')).toBe(1)

      // Process step 3 -> chain finished
      expect(await processNextMemoryJob('chain-q')).toBe(true)
      expect(order).toEqual(['1:first', '2:second', '3:third'])
      expect(mq.size('chain-q')).toBe(0)
    })

    test('a delayed memory step on a sync chain queues the sync tail until the worker advances it', async () => {
      const order: string[] = []
      registerInlineJob('QueuedStep', { name: 'QueuedStep', handle() { order.push('queued') } })
      const tail = new Job({ name: 'SyncTail', handle() { order.push('tail') } })
      const start = Date.now()
      setSystemTime(start)
      try {
        const result = await Bus.chain([
          job('QueuedStep' as never).onConnection('memory').delay(5),
          tail,
        ]).onConnection('sync').dispatch()
        expect(result.status).toBe('queued')
        expect(getMemoryQueue().size()).toBe(1)
        expect(await processNextMemoryJob()).toBe(false)
        expect(order).toEqual([])
        setSystemTime(start + 5000)
        expect(await processNextMemoryJob()).toBe(true)
        expect(order).toEqual(['queued', 'tail'])
        expect(getMemoryQueue().size()).toBe(0)
      }
      finally {
        setSystemTime()
      }
    })

    test('sync overrides on a memory chain run through the first queued step and preserve the default', async () => {
      const order: string[] = []
      const step = (name: string) => new Job({ name, handle() { order.push(name) } })
      const result = await Bus.chain([
        { job: step('first'), options: { connection: 'sync' } },
        step('second'),
        { job: step('third'), options: { connection: 'sync' } },
        step('fourth'),
      ]).onConnection('memory').dispatch()
      expect(result.status).toBe('queued')
      expect(order).toEqual(['first'])
      const chain = JSON.parse(getMemoryQueue().peek()!.payload).chain
      expect(chain.stepIndex).toBe(1)
      expect(chain.totalSteps).toBe(4)
      expect(await processNextMemoryJob()).toBe(true)
      expect(order).toEqual(['first', 'second', 'third'])
      expect(await processNextMemoryJob()).toBe(true)
      expect(order).toEqual(['first', 'second', 'third', 'fourth'])
      expect(getMemoryQueue().size()).toBe(0)
    })

    test('stops chain and fires .catch() on permanent failure in memory worker', async () => {
      process.env.QUEUE_DRIVER = 'memory'
      const order: string[] = []
      let caught: Error | null = null

      const j1 = new Job({ name: 'M1', handle: async () => { order.push('M1') } })
      const j2 = new Job({ name: 'M2', tries: 1, handle: async () => { order.push('M2'); throw new Error('permanent fail') } })
      const j3 = new Job({ name: 'M3', handle: async () => { order.push('M3') } })

      await Bus.chain([j1, j2, j3])
        .onQueue('fail-chain')
        .onConnection('memory')
        .catch((err) => { caught = err })
        .dispatch()

      await drainMemoryQueue('fail-chain')

      expect(order).toEqual(['M1', 'M2'])
      expect(caught).toBeInstanceOf(Error)
      expect(caught!.message).toBe('permanent fail')
      expect(getMemoryQueue('fail-chain').size('fail-chain')).toBe(0)
      expect(getMemoryQueue('fail-chain').failedJobs('fail-chain')).toHaveLength(1)
    })

    test('FakeQueue records chains and batches with assertChained & assertBatched', async () => {
      const fq = fake()
      const j1 = new Job({ name: 'ResizeImage', handle: async () => {} })
      const j2 = new Job({ name: 'UploadImage', handle: async () => {} })

      await Bus.chain([j1, j2]).onQueue('media').onConnection('database').dispatch()

      fq.assertChained(['ResizeImage', 'UploadImage'])
      fq.assertChained([j1, j2], chain => chain.queue === 'media' && chain.connection === 'database')
      expect(() => fq.assertChained(['UploadImage', 'ResizeImage'])).toThrow()

      await jobBatch([j1, j2]).name('MediaBatch').onQueue('media').dispatch()
      fq.assertBatched(b => b.name === 'MediaBatch' && b.jobs.length === 2)
      fq.assertBatchCount(1)
    })
  })

  // ===========================================================================
  // 2. Native Job Middleware
  // ===========================================================================
  describe('Native Job Middleware', () => {
    test('runs custom middlewares in onion order around Job.dispatchNow()', async () => {
      const trace: string[] = []

      const j = new Job({
        name: 'OnionJob',
        middleware: [
          async (_ctx, next) => {
            trace.push('mw1:before')
            await next()
            trace.push('mw1:after')
          },
          {
            async handle(_ctx, next) {
              trace.push('mw2:before')
              await next()
              trace.push('mw2:after')
            },
          },
        ],
        async handle(payload: { msg: string }) {
          trace.push(`handle:${payload.msg}`)
        },
      })

      await j.dispatchNow({ msg: 'hello' })
      expect(trace).toEqual(['mw1:before', 'mw2:before', 'handle:hello', 'mw2:after', 'mw1:after'])
    })

    test('Skip.when and Skip.unless skip execution cleanly', async () => {
      let runs = 0
      const jSkip = new Job({
        name: 'SkipWhenJob',
        middleware: [Skip.when(async ctx => (ctx.payload as { skip: boolean }).skip)],
        async handle() { runs++ },
      })

      await jSkip.dispatchNow({ skip: true })
      expect(runs).toBe(0)
      await jSkip.dispatchNow({ skip: false })
      expect(runs).toBe(1)

      const jUnless = new Job({
        name: 'SkipUnlessJob',
        middleware: [Skip.unless(ctx => (ctx.payload as { allow: boolean }).allow)],
        async handle() { runs++ },
      })

      await jUnless.dispatchNow({ allow: false })
      expect(runs).toBe(1)
      await jUnless.dispatchNow({ allow: true })
      expect(runs).toBe(2)
    })

    test('fluent middleware stays with its dispatch on sync and memory and rejects durable connections', async () => {
      let calls = 0
      registerInlineJob('Inspire', { name: 'Inspire', handle() { calls++ } })
      for (const connection of ['sync', 'memory']) {
        await job('Inspire').middleware(Skip.when(true)).onConnection(connection).dispatch()
        await drainMemoryQueue()
        expect(calls).toBe(0)
      }

      const attempts: number[] = []
      await job('Inspire').middleware(async (current, next) => {
        attempts.push(current.attempt)
        if (current.attempt === 1) current.release(0)
        else await next()
      }).onConnection('memory').dispatch()
      await drainMemoryQueue()
      expect(calls).toBe(1)
      expect(attempts).toEqual([1, 2])

      for (const connection of ['database', 'redis', 'sqs']) {
        await expect(job('Inspire').middleware(Skip.when(true)).onConnection(connection).dispatch()).rejects.toThrow('middleware')
      }
    })

    test('WithoutOverlapping blocks concurrent runs on same key and releases back to memory queue', async () => {
      process.env.QUEUE_DRIVER = 'memory'
      let releaseFirst!: () => void
      const firstStarted = new Promise<void>((resolve) => {
        // resolved when first handler starts
        releaseFirst = resolve
      })
      let finishFirst!: () => void
      const firstDone = new Promise<void>((resolve) => { finishFirst = resolve })

      let runs = 0
      const lockJob = new Job({
        name: 'OverlapJob',
        middleware: [WithoutOverlapping('order:42', { releaseAfter: 0, expireAfter: 30 })],
        async handle() {
          runs++
          if (runs === 1) {
            releaseFirst()
            await firstDone
          }
        },
      })

      await lockJob.dispatch()
      await lockJob.dispatch()

      // Start first job and wait until it holds the lock
      const p1 = processNextMemoryJob('default')
      await firstStarted

      // Second job runs while lock is held -> middleware releases it back to queue!
      await processNextMemoryJob('default')
      expect(runs).toBe(1)
      expect(getMemoryQueue('default').readySize('default')).toBe(1)

      // Finish first job -> lock released -> second job now runs cleanly
      finishFirst()
      await p1
      await processNextMemoryJob('default')
      expect(runs).toBe(2)
      expect(getMemoryQueue('default').size('default')).toBe(0)
    })

    test('RateLimited allows up to maxAttempts then releases/skips', async () => {
      process.env.QUEUE_DRIVER = 'memory'
      let executed = 0

      const limitedJob = new Job({
        name: 'RateJob',
        middleware: [RateLimited('api:stripe', { maxAttempts: 2, decaySeconds: 60, releaseAfter: 15 })],
        async handle() { executed++ },
      })

      await limitedJob.dispatch()
      await limitedJob.dispatch()
      await limitedJob.dispatch()

      await processNextMemoryJob('default')
      await processNextMemoryJob('default')
      await processNextMemoryJob('default')

      expect(executed).toBe(2)
      // 3rd job was released with delay 15s (so still in queue, not failed, and not ready yet)
      expect(getMemoryQueue('default').size('default')).toBe(1)
      expect(getMemoryQueue('default').readySize('default')).toBe(0)
      expect(getMemoryQueue('default').failedJobs('default')).toHaveLength(0)

      // dontRelease variant skips cleanly
      let skippedExecuted = 0
      const dropJob = new Job({
        name: 'DropRateJob',
        middleware: [RateLimited('api:drop', { maxAttempts: 1, decaySeconds: 60, dontRelease: true })],
        async handle() { skippedExecuted++ },
      })
      await dropJob.dispatchNow()
      await dropJob.dispatchNow()
      expect(skippedExecuted).toBe(1)
    })

    test('ThrottlesExceptions trips after maxAttempts and respects `when` predicate', async () => {
      process.env.QUEUE_DRIVER = 'memory'
      let attempts = 0

      const flakyJob = new Job({
        name: 'FlakyServiceJob',
        tries: 5,
        middleware: [ThrottlesExceptions(2, 60, { backoff: 0, by: 'upstream-x' })],
        async handle() {
          attempts++
          throw new Error('upstream timeout')
        },
      })

      await flakyJob.dispatch()
      // Attempt 1 -> throws -> throttled & released with backoff 0
      await processNextMemoryJob('default')
      expect(attempts).toBe(1)
      expect(getMemoryQueue('default').readySize('default')).toBe(1)

      // Attempt 2 -> throws -> reaches maxAttempts=2 -> released for decaySeconds (60s)
      await processNextMemoryJob('default')
      expect(attempts).toBe(2)
      expect(getMemoryQueue('default').readySize('default')).toBe(0)
      expect(getMemoryQueue('default').size('default')).toBe(1)

      // A new job sharing the same `by` bucket is immediately released WITHOUT running handle!
      await flakyJob.dispatch()
      await processNextMemoryJob('default')
      expect(attempts).toBe(2)
    })

    test('FailOnException immediately fails matching error without retries', async () => {
      process.env.QUEUE_DRIVER = 'memory'
      class FatalDomainError extends Error {}
      class TransientError extends Error {}

      let fatalAttempts = 0
      const fatalJob = new Job({
        name: 'FatalJob',
        tries: 5,
        middleware: [FailOnException([FatalDomainError])],
        async handle(payload: { fatal: boolean }) {
          fatalAttempts++
          if (payload.fatal) throw new FatalDomainError('do not retry')
          throw new TransientError('retry me')
        },
      })

      await fatalJob.dispatch({ fatal: true })
      await processNextMemoryJob('default')
      // Immediately failed on attempt 1 despite tries: 5!
      expect(fatalAttempts).toBe(1)
      expect(getMemoryQueue('default').size('default')).toBe(0)
      expect(getMemoryQueue('default').failedJobs('default')).toHaveLength(1)

      // Non-matching error retries normally
      await fatalJob.dispatch({ fatal: false })
      await processNextMemoryJob('default')
      expect(fatalAttempts).toBe(2)
      expect(getMemoryQueue('default').size('default')).toBe(1)
    })
  })

  // ===========================================================================
  // 3. Encrypted Jobs (APP_KEY & APP_PREVIOUS_KEYS rotation)
  // ===========================================================================
  describe('Encrypted Jobs', () => {
    test('encrypts serialized payload in memory queue and decrypts transparently in worker', async () => {
      process.env.APP_KEY = TEST_KEY_1
      process.env.QUEUE_DRIVER = 'memory'

      let received: any = null
      const secretJob = new Job<{ ssn: string, amount: number }>({
        name: 'ChargeCard',
        encrypted: true,
        async handle(payload) {
          received = payload
        },
      })

      await secretJob.dispatch({ ssn: '123-45-6789', amount: 9900 })

      const raw = getMemoryQueue('default').peek('default')!
      expect(raw.payload).not.toContain('123-45-6789')
      expect(raw.payload).toContain('"encrypted":true')

      const parsed = parseEnvelope(raw.payload)
      expect(parsed.ok).toBe(true)
      if (parsed.ok) {
        expect(parsed.envelope.encrypted).toBe(true)
        expect(typeof parsed.envelope.payload).toBe('string')
      }

      await processNextMemoryJob('default')
      expect(received).toEqual({ ssn: '123-45-6789', amount: 9900 })
    })

    test('decrypts encrypted jobs across APP_KEY rotation using APP_PREVIOUS_KEYS', async () => {
      process.env.APP_KEY = TEST_KEY_1
      delete process.env.APP_PREVIOUS_KEYS

      const env = createEnvelope('RotateTest', { secret: 'rotated-ok' }, undefined, undefined, undefined, { encrypted: true })
      const encrypted = await encryptEnvelopePayload(env)
      expect(encrypted.encrypted).toBe(true)
      expect(typeof encrypted.payload).toBe('string')
      expect(String(encrypted.payload)).not.toContain('rotated-ok')

      // Rotate APP_KEY to TEST_KEY_2 and move TEST_KEY_1 into APP_PREVIOUS_KEYS
      process.env.APP_KEY = TEST_KEY_2
      process.env.APP_PREVIOUS_KEYS = TEST_KEY_1

      const decrypted = await decryptEnvelopePayload(encrypted)
      expect(decrypted.payload).toEqual({ secret: 'rotated-ok' })
    })

    test('job() builder .encrypted() marks envelope encrypted before persisting', async () => {
      process.env.APP_KEY = TEST_KEY_1
      process.env.QUEUE_DRIVER = 'memory'

      await job('SecretBuilderJob' as any, { apiKey: 'sk_live_secret_999' } as any)
        .onQueue('secure')
        .encrypted()
        .dispatch()

      const raw = getMemoryQueue('secure').peek('secure')!
      expect(raw.payload).not.toContain('sk_live_secret_999')
      const parsed = parseEnvelope(raw.payload)
      expect(parsed.ok).toBe(true)
      if (parsed.ok) {
        expect(parsed.envelope.encrypted).toBe(true)
        const decrypted = await decryptEnvelopePayload(parsed.envelope)
        expect(decrypted.payload).toEqual({ apiKey: 'sk_live_secret_999' })
      }
    })
  })

  // ===========================================================================
  // 4. Automatic Context Propagation
  // ===========================================================================
  describe('Automatic Context Propagation', () => {
    test('propagates visible & hidden Context across queued memory jobs and isolates workers', async () => {
      process.env.QUEUE_DRIVER = 'memory'

      let observedVisible: unknown
      let observedHidden: unknown
      let observedInSecondJob: unknown

      const ctxJob = new Job({
        name: 'ContextAwareJob',
        async handle() {
          observedVisible = Context.get('requestId')
          observedHidden = Context.getHidden('tenantToken')
          Context.add('jobOnlyKey', 'should-not-leak')
        },
      })

      const cleanJob = new Job({
        name: 'CleanJob',
        async handle() {
          observedInSecondJob = Context.get('jobOnlyKey')
        },
      })

      await Context.scope(async () => {
        Context.add('requestId', 'req-abc-123')
        Context.addHidden('tenantToken', 'tok-secret-xyz')
        await ctxJob.dispatch()
      })

      // Dispatch second job outside any Context
      await cleanJob.dispatch()

      // Run worker completely outside the original request Context
      await drainMemoryQueue('default')

      expect(observedVisible).toBe('req-abc-123')
      expect(observedHidden).toBe('tok-secret-xyz')
      expect(observedInSecondJob).toBeUndefined()
    })

    test('preserves Context inside dispatchNow without leaking job mutations back to caller', async () => {
      let seenInJob: unknown
      const j = new Job({
        name: 'SyncCtxJob',
        async handle() {
          seenInJob = Context.get('userId')
          Context.add('mutatedInsideJob', true)
        },
      })

      await Context.scope(async () => {
        Context.add('userId', 77)
        await j.dispatchNow()
        expect(Context.get('mutatedInsideJob')).toBeUndefined()
        expect(Context.get('userId')).toBe(77)
      })

      expect(seenInJob).toBe(77)
    })
  })

  // ===========================================================================
  // 5. Memory Driver & Failed Job Helpers
  // ===========================================================================
  describe('Memory Queue Driver & Failed Job Helpers', () => {
    test('a full queue preserves every failure it could not retry', () => {
      const queue = new MemoryQueue('bounded', { isolated: true, maxSize: 1 })
      const first = queue.fail(queue.push('A').id, 'offline')!
      const second = queue.push('B')
      expect(() => queue.retry(first.uuid)).toThrow('capacity')
      expect(queue.failedJobs()).toEqual([first])
      queue.ack(second.id)
      expect(queue.retry(first.id)?.payload).toBe('A')
      expect(queue.failedJobs()).toEqual([])

      queue.fail(queue.pop()!.id, 'offline')
      const last = queue.fail(queue.push('C').id, 'offline')!
      expect(() => queue.retryAll()).toThrow('capacity')
      expect(queue.peek()?.payload).toBe('A')
      expect(queue.failedJobs()).toEqual([last])
    })

    test('supports full FIFO, delayed, ack, release, fail, retry, forget, prune lifecycle', async () => {
      const mq = new MemoryQueue('test-q', { isolated: true })
      const now = 1_700_000_000_000

      const a = mq.push({ n: 1 }, { queue: 'test-q' })
      // Push a delayed item (60s in the future)
      const delayed = mq.push({ n: 2 }, { queue: 'test-q', delay: 60 })
      const b = mq.push({ n: 3 }, { queue: 'test-q' })

      expect(mq.size('test-q')).toBe(3)
      expect(mq.readySize('test-q')).toBe(2)

      const popped1 = mq.pop('test-q')
      expect(popped1?.id).toBe(a.id)
      expect(popped1?.attempts).toBe(1)
      expect(mq.reservedSize('test-q')).toBe(1)

      // Release back with 0 delay -> becomes available again. Released at the
      // instant it was first available, so a clock tick since the pushes
      // cannot put it behind the job pushed after it.
      expect(mq.release(popped1!.id, 0, popped1!.availableAt)).toBe(true)
      expect(mq.reservedSize('test-q')).toBe(0)

      // Ack first and fail third
      const rePopped = mq.pop('test-q')!
      expect(mq.ack(rePopped.id)).toBe(true)

      const poppedB = mq.pop('test-q')!
      expect(poppedB.id).toBe(b.id)
      const failed = mq.fail(poppedB.id, new Error('broken'))!
      expect(failed.queue).toBe('test-q')
      expect(mq.failedJobs('test-q')).toHaveLength(1)

      // Retry failed job -> back in queue
      const retried = mq.retry(failed.id)
      expect(retried).not.toBeNull()
      expect(mq.failedJobs('test-q')).toHaveLength(0)

      // Delayed item becomes poppable once clock advances past availableAt
      const afterDelay = mq.pop('test-q', delayed.availableAt + 1)
      expect(afterDelay).not.toBeNull()

      // Test forgetFailed and pruneFailed
      const nextItem = mq.pop('test-q', now + 200_000_000_000)!
      const f2 = mq.fail(nextItem.id, 'boom-2')!
      expect(mq.forgetFailed(f2.id)).toBe(true)
      expect(mq.forgetFailed('nonexistent')).toBe(false)

      const item3 = mq.push({ n: 99 })
      const popped3 = mq.pop()!
      expect(popped3.id).toBe(item3.id)
      mq.fail(popped3.id, 'old-err')
      expect(mq.pruneFailed(0)).toBe(1)
      expect(mq.failedJobs()).toHaveLength(0)
    })

    test('a rejected memory dispatch never publishes its handler', async () => {
      process.env.QUEUE_DRIVER = 'memory'
      const handler = new Job({ name: 'Rejected', handle() {} })
      const uuid = crypto.randomUUID()
      const random = spyOn(crypto, 'randomUUID').mockReturnValue(uuid)
      try {
        await expect(handler.dispatch({ unsupported: 1n })).rejects.toThrow()
        expect(getMemoryQueue().size()).toBe(0)
        expect(getInlineJob(`inline:Rejected:${uuid}`)).toBeUndefined()
      }
      finally {
        random.mockRestore()
      }
    })

    test('inline handlers live through manual retry and are released on acknowledgment or disposal', async () => {
      process.env.QUEUE_DRIVER = 'memory'
      const mq = getMemoryQueue('inline', { maxFailed: 1 })
      let calls = 0
      const handler = new Job({
        name: 'Transient',
        queue: 'inline',
        handle() {
          if (++calls === 1) throw new Error('retry me')
        },
      })
      const enqueue = async () => {
        await handler.dispatch()
        const item = mq.peek()!
        return { id: item.id, key: JSON.parse(item.payload).inlineJobKey }
      }

      const first = await enqueue()
      await drainMemoryQueue('inline')
      expect(getInlineJob(first.key)).toBeDefined()
      mq.retry(mq.failedJobs('inline')[0]!.uuid)
      await drainMemoryQueue('inline')
      expect(calls).toBe(2)
      expect(getInlineJob(first.key)).toBeUndefined()

      const discarded = await enqueue()
      mq.fail(discarded.id, 'discard')
      const retained = await enqueue()
      const failed = mq.fail(retained.id, 'keep')!
      expect(getInlineJob(discarded.key)).toBeUndefined()
      const pending = await enqueue()
      mq.clear('inline', false)
      expect(getInlineJob(pending.key)).toBeUndefined()
      expect(getInlineJob(retained.key)).toBeDefined()
      mq.forgetFailed(failed.uuid)
      expect(getInlineJob(retained.key)).toBeUndefined()
      const pruned = await enqueue()
      mq.fail(pruned.id, 'prune')
      mq.pruneFailed(0)
      expect(getInlineJob(pruned.key)).toBeUndefined()
      const reset = await enqueue()
      resetMemoryQueues()
      expect(getInlineJob(reset.key)).toBeUndefined()
    })

    test('forgetFailedJob and pruneFailedJobs work on global memory driver', async () => {
      process.env.QUEUE_DRIVER = 'memory'
      const mq = getMemoryQueue('default')
      const i1 = mq.push({ a: 1 })
      const i2 = mq.push({ a: 2 })
      mq.pop()
      mq.pop()
      const f1 = mq.fail(i1.id, 'err1')!
      mq.fail(i2.id, 'err2')

      expect(await forgetFailedJob(f1.id)).toBe(true)
      expect(mq.failedJobs()).toHaveLength(1)

      const pruned = await pruneFailedJobs(0)
      expect(pruned).toBe(1)
      expect(mq.failedJobs()).toHaveLength(0)
    })
  })

  // ===========================================================================
  // 6. SQS Queue Driver (Offline SigV4 + JSON Protocol)
  // ===========================================================================
  describe('SQS Queue Driver (SigV4 + JSON protocol)', () => {
    test('signAwsV4Request produces valid AWS4-HMAC-SHA256 Authorization & required headers', () => {
      const signed = signAwsV4Request({
        method: 'POST',
        url: 'https://sqs.us-east-1.amazonaws.com/',
        region: 'us-east-1',
        service: 'sqs',
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        headers: {
          'content-type': 'application/x-amz-json-1.0',
          'x-amz-target': 'AmazonSQS.SendMessage',
        },
        body: JSON.stringify({ QueueUrl: 'https://sqs.us-east-1.amazonaws.com/123456789012/default', MessageBody: '{}' }),
        date: new Date('2026-01-15T12:00:00.000Z'),
      })

      expect(signed.headers['x-amz-date']).toBe('20260115T120000Z')
      expect(signed.headers.host).toBe('sqs.us-east-1.amazonaws.com')
      expect(signed.headers.authorization).toStartWith(
        'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20260115/us-east-1/sqs/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-target, Signature=',
      )
      expect(signed.headers.authorization.split('Signature=')[1]).toMatch(/^[a-f0-9]{64}$/)
    })

    test('supports SendMessage (standard & FIFO), ReceiveMessage, DeleteMessage, ChangeMessageVisibility, GetQueueAttributes', async () => {
      const calls: Array<{ url: string, headers: Record<string, string>, body: Record<string, unknown> }> = []

      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>
        const target = headers['x-amz-target'] ?? ''
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        calls.push({ url: String(input), headers, body })

        if (target === 'AmazonSQS.SendMessage') {
          return new Response(JSON.stringify({ MessageId: 'msg-123', SequenceNumber: '1' }), { status: 200 })
        }
        if (target === 'AmazonSQS.ReceiveMessage') {
          return new Response(JSON.stringify({
            Messages: [{
              MessageId: 'msg-123',
              ReceiptHandle: 'rcpt-xyz',
              Body: '{"jobName":"TestJob","payload":{"ok":true},"envelopeVersion":1}',
              Attributes: { ApproximateReceiveCount: '1' },
            }],
          }), { status: 200 })
        }
        if (target === 'AmazonSQS.DeleteMessage' || target === 'AmazonSQS.ChangeMessageVisibility') {
          return new Response('{}', { status: 200 })
        }
        if (target === 'AmazonSQS.GetQueueAttributes') {
          return new Response(JSON.stringify({
            Attributes: {
              ApproximateNumberOfMessages: '4',
              ApproximateNumberOfMessagesDelayed: '2',
            },
          }), { status: 200 })
        }
        return new Response(JSON.stringify({ __type: 'com.amazonaws.sqs#QueueDoesNotExist', message: 'Not found' }), { status: 400 })
      }) as typeof fetch

      const sqs = createSqsQueue({
        key: 'AKIA_TEST',
        secret: 'SECRET_TEST',
        region: 'us-west-2',
        prefix: 'https://sqs.us-west-2.amazonaws.com/123456789012',
        queue: 'orders',
        fetch: mockFetch,
      })

      // Standard SendMessage with delay
      const sendRes = await sqs.sendMessage('{"hello":"world"}', { delaySeconds: 45 })
      expect(sendRes.messageId).toBe('msg-123')
      expect(calls[0]!.headers['x-amz-target']).toBe('AmazonSQS.SendMessage')
      expect(calls[0]!.body.QueueUrl).toBe('https://sqs.us-west-2.amazonaws.com/123456789012/orders')
      expect(calls[0]!.body.DelaySeconds).toBe(45)

      // FIFO queue auto-populates MessageGroupId & MessageDeduplicationId
      await sqs.sendMessage('{"fifo":true}', { queue: 'payments.fifo', messageGroupId: 'grp-1' })
      expect(calls[1]!.body.QueueUrl).toBe('https://sqs.us-west-2.amazonaws.com/123456789012/payments.fifo')
      expect(calls[1]!.body.MessageGroupId).toBe('grp-1')
      expect(typeof calls[1]!.body.MessageDeduplicationId).toBe('string')

      // ReceiveMessage with long polling
      const messages = await sqs.receiveMessage({ maxNumberOfMessages: 5, waitTimeSeconds: 20 })
      expect(messages).toHaveLength(1)
      expect(messages[0]!.receiptHandle).toBe('rcpt-xyz')
      expect(calls[2]!.body.WaitTimeSeconds).toBe(20)
      expect(calls[2]!.body.MaxNumberOfMessages).toBe(5)

      // ChangeMessageVisibility (release)
      await sqs.release('rcpt-xyz', 60)
      expect(calls[3]!.headers['x-amz-target']).toBe('AmazonSQS.ChangeMessageVisibility')
      expect(calls[3]!.body.VisibilityTimeout).toBe(60)

      // DeleteMessage (ack)
      await sqs.ack('rcpt-xyz')
      expect(calls[4]!.headers['x-amz-target']).toBe('AmazonSQS.DeleteMessage')
      expect(calls[4]!.body.ReceiptHandle).toBe('rcpt-xyz')

      // GetQueueAttributes / size()
      expect(await sqs.size()).toBe(6)
    })

    test('throws SqsError on non-2xx AWS response', async () => {
      const sqs = createSqsQueue({
        key: 'AKIA_TEST',
        secret: 'SECRET_TEST',
        region: 'us-east-1',
        prefix: 'https://sqs.us-east-1.amazonaws.com/123456789012',
        fetch: (async () => new Response(
          JSON.stringify({ __type: 'com.amazonaws.sqs#QueueDoesNotExist', message: 'The specified queue does not exist.' }),
          { status: 400 },
        )) as typeof fetch,
      })

      await expect(sqs.sendMessage('hello')).rejects.toBeInstanceOf(SqsError)
    })
  })

  // ===========================================================================
  // 7. Transaction Awareness (`afterCommit`) on `Job.dispatch()` & DB failed helpers
  // ===========================================================================
  describe('Transaction awareness & DB failed job helpers', () => {
    test('new Job().dispatch() defers until DB transaction commits and discards on rollback', async () => {
      const { db, initializeDbConfig } = await import('@stacksjs/database/runtime')
      initializeDbConfig({
        app: { env: 'test' },
        database: { default: 'sqlite', connections: { sqlite: { database: ':memory:' } }, queryLogging: { enabled: false } },
      })

      process.env.QUEUE_DRIVER = 'memory'
      process.env.QUEUE_AFTER_COMMIT = 'true'

      const ran: string[] = []
      const txJob = new Job({
        name: 'TxAwareJob',
        async handle(p: { step: string }) { ran.push(p.step) },
      })

      // Rolled-back transaction: job must NOT be enqueued
      await expect(
        db.transaction(async () => {
          await txJob.dispatch({ step: 'rolled-back' })
          expect(getMemoryQueue('default').size('default')).toBe(0)
          throw new Error('rollback now')
        }),
      ).rejects.toThrow('rollback now')

      expect(getMemoryQueue('default').size('default')).toBe(0)

      // Committed transaction: job is buffered until commit, then enqueued
      await db.transaction(async () => {
        await txJob.dispatch({ step: 'committed' })
        // Not yet in queue before commit!
        expect(getMemoryQueue('default').size('default')).toBe(0)
      })

      expect(getMemoryQueue('default').size('default')).toBe(1)
      await drainMemoryQueue('default')
      expect(ran).toEqual(['committed'])

      // Explicit afterCommit: false dispatches immediately even inside transaction
      const immediateJob = new Job({
        name: 'ImmediateTxJob',
        afterCommit: false,
        async handle() {},
      })
      await db.transaction(async () => {
        await immediateJob.dispatch()
        expect(getMemoryQueue('default').size('default')).toBe(1)
      })
    })

    test('forgetFailedJob and pruneFailedJobs operate on SQLite failed_jobs table', async () => {
      const { db, initializeDbConfig } = await import('@stacksjs/database/runtime')
      initializeDbConfig({
        app: { env: 'test' },
        database: { default: 'sqlite', connections: { sqlite: { database: ':memory:' } }, queryLogging: { enabled: false } },
      })
      process.env.QUEUE_DRIVER = 'database'

      await (db as any).unsafe(`
        CREATE TABLE IF NOT EXISTS failed_jobs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          uuid TEXT,
          connection TEXT,
          queue TEXT,
          payload TEXT,
          exception TEXT,
          attempts INTEGER DEFAULT 1,
          max_attempts INTEGER DEFAULT 1,
          duration_ms INTEGER DEFAULT 0,
          failed_at TEXT
        )
      `)
      await (db as any).unsafe('DELETE FROM failed_jobs')

      const oldDate = new Date(Date.now() - 48 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ')
      const recentDate = new Date().toISOString().slice(0, 19).replace('T', ' ')

      await db.insertInto('failed_jobs').values({
        uuid: 'uuid-1',
        connection: 'database',
        queue: 'default',
        payload: '{}',
        exception: 'err 1',
        failed_at: recentDate,
      }).execute()
      await db.insertInto('failed_jobs').values({
        uuid: 'uuid-2',
        connection: 'database',
        queue: 'default',
        payload: '{}',
        exception: 'err 2',
        failed_at: oldDate,
      }).execute()
      await db.insertInto('failed_jobs').values({
        uuid: 'uuid-3',
        connection: 'database',
        queue: 'default',
        payload: '{}',
        exception: 'err 3',
        failed_at: recentDate,
      }).execute()

      // Forget by uuid
      expect(await forgetFailedJob('uuid-1')).toBe(true)
      expect(await forgetFailedJob('uuid-missing')).toBe(false)

      // Prune older than 24h -> deletes uuid-2, keeps uuid-3
      const pruned = await pruneFailedJobs(24)
      expect(pruned).toBe(1)

      const remaining = await db.selectFrom('failed_jobs').selectAll().execute() as Array<{ uuid: string }>
      expect(remaining.map(r => r.uuid)).toEqual(['uuid-3'])
    })
  })
})
