import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import {
  assertEnvelopeSerializable,
  clearEnvelopeWarnings,
  createEnvelope,
  JOB_ENVELOPE_VERSION,
  parseEnvelope,
  serializeEnvelope,
} from '../src/envelope'
import {
  computeBalancedProcesses,
  createQueueSupervisor,
} from '../src/supervisor'
import type {
  QueueDepthMetric,
  SpawnWorkerContext,
  SupervisedWorkerHandle,
  SupervisedWorkerStats,
  SupervisorEvent,
} from '../src/supervisor'
import {
  buildScheduledJobRow,
  resolveAfterCommitDefault,
  updatedRowCount,
} from '../src/utils'
import {
  defineWorkflow,
  MemoryWorkflowStore,
  Workflow,
  WorkflowTimeoutError,
} from '../src/workflow'

describe('@stacksjs/queue deep edge cases — Workflows & Sagas', () => {
  test('diamond dependency workflow memoizes parallel branches across pause/resume and compensates in reverse LIFO order', async () => {
    const store = new MemoryWorkflowStore()
    let nowMs = 10_000
    const now = () => nowMs
    const executed: string[] = []
    const compensated: string[] = []

    const diamondWorkflow = defineWorkflow<{ failAtJoin?: boolean }, { total: number }>({
      name: 'diamond-order-flow',
      async handle(ctx, input) {
        const root = await ctx.step('fetch-order', () => {
          executed.push('fetch-order')
          return { base: 100 }
        }, {
          compensate: () => { compensated.push('fetch-order') },
        })

        // Parallel diamond fan-out (B and C both depend on A)
        const [tax, shipping] = await Promise.all([
          ctx.step('calc-tax', async () => {
            executed.push('calc-tax')
            return root.base * 0.1
          }, {
            compensate: () => { compensated.push('calc-tax') },
          }),
          ctx.step('calc-shipping', async () => {
            executed.push('calc-shipping')
            return root.base * 0.05
          }, {
            compensate: () => { compensated.push('calc-shipping') },
          }),
        ])

        await ctx.sleep(5_000, 'cooling-off')

        // Diamond fan-in (D depends on B and C)
        const total = await ctx.step('finalize-charge', () => {
          executed.push('finalize-charge')
          if (input.failAtJoin)
            throw new Error('payment gateway declined')
          return root.base + tax + shipping
        })

        return { total }
      },
    })

    // Happy path through diamond + sleep + resume
    const paused = await Workflow.start(diamondWorkflow, {}, { store, now })
    expect(paused.status).toBe('sleeping')
    expect(paused.wakeAt).toBe(15_000)
    expect(executed).toEqual(['fetch-order', 'calc-tax', 'calc-shipping'])

    nowMs = 15_000
    const completed = await Workflow.resume(paused.id, diamondWorkflow, { store, now })
    expect(completed.status).toBe('completed')
    expect(completed.output).toEqual({ total: 115 })
    // A, B, C must NOT re-execute on resume
    expect(executed).toEqual(['fetch-order', 'calc-tax', 'calc-shipping', 'finalize-charge'])

    // Failure at diamond join triggers reverse-LIFO compensation including memoized steps
    executed.length = 0
    compensated.length = 0
    const failingPaused = await Workflow.start(diamondWorkflow, { failAtJoin: true }, { store, now })
    expect(failingPaused.status).toBe('sleeping')

    nowMs = 20_000
    const failedJoin = await Workflow.resume(failingPaused.id, diamondWorkflow, { store, now })
    expect(failedJoin.status).toBe('compensated')
    expect(failedJoin.error).toBe('payment gateway declined')
    expect(compensated.length).toBe(3)
    // Root was registered first so it MUST be compensated last
    expect(compensated[compensated.length - 1]).toBe('fetch-order')
    expect(new Set(compensated)).toEqual(new Set(['fetch-order', 'calc-tax', 'calc-shipping']))
  })

  test('empty workflow completes immediately with zero steps and preserves input/output', async () => {
    const store = new MemoryWorkflowStore()
    const emptyWf = defineWorkflow<{ ping: string }, { pong: string }>({
      name: 'empty-wf',
      handle: (_ctx, input) => ({ pong: input.ping.toUpperCase() }),
    })

    const res = await Workflow.start(emptyWf, { ping: 'hello' }, { store, now: 42_000 })
    expect(res.status).toBe('completed')
    expect(res.output).toEqual({ pong: 'HELLO' })
    expect(res.createdAt).toBe(42_000)
    expect(res.completedAt).toBe(42_000)

    const inspected = await Workflow.status(res.id, { store })
    expect(inspected?.steps).toEqual([])
  })

  test('duplicate step IDs within a single execution return the memoized result without re-running fn', async () => {
    const store = new MemoryWorkflowStore()
    let secondRan = false

    const dupStepWf = defineWorkflow<void, [string, string]>({
      name: 'dup-step-wf',
      async handle(ctx) {
        const first = await ctx.step('shared-id', () => 'first-value')
        const second = await ctx.step('shared-id', () => {
          secondRan = true
          return 'second-value'
        })
        return [first, second]
      },
    })

    const res = await Workflow.start(dupStepWf, undefined, { store })
    expect(res.status).toBe('completed')
    expect(res.output).toEqual(['first-value', 'first-value'])
    expect(secondRan).toBe(false)
  })

  test('cancellation halts sleeping, waiting, and mid-execution workflows cleanly without running compensations', async () => {
    const store = new MemoryWorkflowStore()
    let nowMs = 1_000
    const now = () => nowMs
    const compensations: string[] = []
    let step2Ran = false

    const midCancelWf = defineWorkflow<void, string>({
      name: 'mid-cancel-wf',
      async handle(ctx) {
        await ctx.step('step-1', async () => {
          // Cancel this workflow while it is running before step-2 begins
          await Workflow.cancel(ctx.workflowId, { store, now })
          return 's1'
        }, {
          compensate: () => { compensations.push('step-1') },
        })
        await ctx.step('step-2', () => {
          step2Ran = true
          return 's2'
        })
        return 'done'
      },
    })

    const cancelledMid = await Workflow.start(midCancelWf, undefined, { store, now })
    expect(cancelledMid.status).toBe('cancelled')
    expect(step2Ran).toBe(false)
    expect(compensations).toEqual([])

    // Resuming a cancelled workflow is a no-op
    const afterResume = await Workflow.resume(cancelledMid.id, midCancelWf, { store, now })
    expect(afterResume.status).toBe('cancelled')
    expect(step2Ran).toBe(false)

    // Cancelling a completed workflow preserves 'completed' status
    const instantWf = defineWorkflow<void, number>({ name: 'instant', handle: () => 7 })
    const done = await Workflow.start(instantWf, undefined, { store, now })
    const afterCancel = await Workflow.cancel(done.id, { store, now })
    expect(afterCancel?.status).toBe('completed')

    // Cancelling nonexistent workflow returns null
    expect(await Workflow.cancel('does-not-exist', { store })).toBeNull()
  })

  test('error propagation short-circuits subsequent steps, continues remaining compensations if one fails, and respects rethrow', async () => {
    const store = new MemoryWorkflowStore()
    const compLog: string[] = []
    let step4Ran = false

    const partialCompWf = defineWorkflow<void, void>({
      name: 'partial-comp-wf',
      async handle(ctx) {
        await ctx.step('s1', () => 'r1', {
          compensate: (val) => { compLog.push(`comp:s1:${val}`) },
        })
        await ctx.step('s2', () => 'r2', {
          compensate: () => {
            compLog.push('comp:s2:throwing')
            throw new Error('compensation-s2-boom')
          },
        })
        await ctx.step('s3', () => {
          throw new Error('step-3-boom')
        }, { retries: 2 })
        await ctx.step('s4', () => {
          step4Ran = true
        })
      },
    })

    const res = await Workflow.start(partialCompWf, undefined, { store })
    expect(step4Ran).toBe(false)
    // Because s2's compensation threw, status is 'failed' (not 'compensated'), yet s1 still compensated!
    expect(res.status).toBe('failed')
    expect(res.error).toBe('step-3-boom')
    expect(compLog).toEqual(['comp:s2:throwing', 'comp:s1:r1'])
    expect(res.compensations).toHaveLength(2)
    expect(res.compensations[0]).toMatchObject({ stepName: 's2', status: 'failed', error: 'compensation-s2-boom' })
    expect(res.compensations[1]).toMatchObject({ stepName: 's1', status: 'completed' })

    const details = await Workflow.status(res.id, { store })
    const s3 = details?.steps.find(s => s.stepName === 's3')
    expect(s3?.status).toBe('failed')
    expect(s3?.attempts).toBe(3) // 1 initial + 2 retries

    // rethrow: true rethrows original error after running compensations
    compLog.length = 0
    await expect(Workflow.start(partialCompWf, undefined, { store, rethrow: true })).rejects.toThrow('step-3-boom')
    expect(compLog).toEqual(['comp:s2:throwing', 'comp:s1:r1'])
  })

  test('sleep(0), negative sleep, pre-delivered signals, signal timeout, and registry lookup forms', async () => {
    const store = new MemoryWorkflowStore()
    let nowMs = 50_000
    const now = () => nowMs

    const zeroSleepWf = defineWorkflow<void, string>({
      name: 'zero-sleep',
      async handle(ctx) {
        await ctx.sleep(0)
        await ctx.sleep(-100)
        return 'awake'
      },
    })
    const awake = await Workflow.start(zeroSleepWf, undefined, { store, now })
    expect(awake.status).toBe('completed')
    expect(awake.output).toBe('awake')

    // Signal timeout triggers compensation and sets WorkflowTimeoutError
    const timeoutComp: string[] = []
    const sigWf = defineWorkflow<void, string>({
      name: 'sig-timeout',
      async handle(ctx) {
        await ctx.step('reserve', () => 'seat-1', {
          compensate: v => { timeoutComp.push(`release:${v}`) },
        })
        return await ctx.waitForSignal<string>('confirm', { timeoutMs: 1_000 })
      },
    })

    const waiting = await Workflow.start(sigWf, undefined, { store, now })
    expect(waiting.status).toBe('waiting')
    expect(waiting.signalTimeoutAt).toBe(51_000)

    // Before deadline: remains waiting
    nowMs = 50_999
    const stillWaiting = await Workflow.resume(waiting.id, sigWf, { store, now })
    expect(stillWaiting.status).toBe('waiting')

    // At deadline: times out with WorkflowTimeoutError and compensates
    nowMs = 51_000
    await expect(Workflow.resume(waiting.id, sigWf, { store, now, rethrow: true }))
      .rejects.toThrow(WorkflowTimeoutError)
    expect(timeoutComp).toEqual(['release:seat-1'])
    const timedOut = await Workflow.status(waiting.id, { store })
    expect(timedOut?.status).toBe('compensated')
    expect(timedOut?.errorName).toBe('WorkflowTimeoutError')

    // defineWorkflow input validation
    expect(() => defineWorkflow({ name: '', handle: () => {} })).toThrow(TypeError)
    expect(() => defineWorkflow({ name: 'bad', handle: null as never })).toThrow(TypeError)

    // resumeDueSleeping with Map registry skips unknown workflow names
    const sleepA = defineWorkflow<void, string>({
      name: 'sleep-a',
      async handle(ctx) {
        await ctx.sleep(500)
        return 'a-done'
      },
    })
    const sleepB = defineWorkflow<void, string>({
      name: 'sleep-b',
      async handle(ctx) {
        await ctx.sleep(500)
        return 'b-done'
      },
    })
    await Workflow.start(sleepA, undefined, { store, now })
    await Workflow.start(sleepB, undefined, { store, now })

    nowMs = 52_000
    const registryMap = new Map([[sleepA.name, sleepA]])
    const woken = await Workflow.resumeDueSleeping(registryMap, { store, now })
    expect(woken).toHaveLength(1)
    expect(woken[0]?.name).toBe('sleep-a')
    expect(woken[0]?.status).toBe('completed')
  })
})

describe('@stacksjs/queue deep edge cases — Supervisor Autoscaling & Lifecycle', () => {
  test('computeBalancedProcesses handles 0 queues, whitespace/duplicate queues, and balance strategies', () => {
    // 0 queues normalizes to ['default']
    expect(computeBalancedProcesses([], {
      queues: [],
      minProcesses: 2,
      maxProcesses: 6,
      balance: 'auto',
    })).toEqual({ default: 2 })

    // Duplicate and blank queues deduplicated
    expect(computeBalancedProcesses([], {
      queues: ['  ', 'high', 'high', 'low'],
      minProcesses: 1,
      maxProcesses: 5,
      balance: 'simple',
    })).toEqual({ high: 3, low: 2 })

    // balance: 'false' collapses into single comma-joined priority pool sized to minProcesses
    expect(computeBalancedProcesses(
      [{ queue: 'high', pending: 500 }],
      { queues: ['high', 'default', 'low'], minProcesses: 3, maxProcesses: 10, balance: 'false' },
    )).toEqual({ 'high,default,low': 3 })
  })

  test('computeBalancedProcesses when maxProcesses < queues.length assigns 1 to highest-priority queues within budget', () => {
    const result = computeBalancedProcesses(
      [
        { queue: 'q1', pending: 0 },
        { queue: 'q2', pending: 0 },
        { queue: 'q3', pending: 50 },
        { queue: 'q4', pending: 100 },
      ],
      { queues: ['q1', 'q2', 'q3', 'q4'], minProcesses: 1, maxProcesses: 2, balance: 'auto' },
    )
    expect(result).toEqual({ q1: 1, q2: 1, q3: 0, q4: 0 })
    const total = Object.values(result).reduce((a, b) => a + b, 0)
    expect(total).toBe(2)
  })

  test('computeBalancedProcesses clamps baseline floor when minProcesses * queues.length > maxProcesses', () => {
    // 3 queues, minProcesses=3, maxProcesses=5 -> affordableMin = floor(5/3) = 1, remaining = 2
    const idle = computeBalancedProcesses([], {
      queues: ['a', 'b', 'c'],
      minProcesses: 3,
      maxProcesses: 5,
      balance: 'auto',
    })
    expect(idle).toEqual({ a: 1, b: 1, c: 1 })

    // When 'b' has heavy demand, it receives the remaining capacity up to maxProcesses=5
    const busy = computeBalancedProcesses(
      { b: { pending: 100, waitTimeSeconds: 0 } },
      { queues: ['a', 'b', 'c'], minProcesses: 3, maxProcesses: 5, balance: 'auto', jobsPerProcess: 10 },
    )
    expect(busy).toEqual({ a: 1, b: 3, c: 1 })
  })

  test('computeBalancedProcesses enforces balanceMaxShift up/down clamping and never exceeds maxProcesses', () => {
    // Scaling UP clamped by balanceMaxShift=2
    const up = computeBalancedProcesses(
      [{ queue: 'a', pending: 200 }, { queue: 'b', pending: 0 }],
      {
        queues: ['a', 'b'],
        minProcesses: 1,
        maxProcesses: 10,
        balance: 'auto',
        balanceMaxShift: 2,
        currentProcesses: { a: 1, b: 1 },
        jobsPerProcess: 10,
      },
    )
    expect(up).toEqual({ a: 3, b: 1 })

    // Scaling DOWN clamped by balanceMaxShift=1
    const down = computeBalancedProcesses(
      [{ queue: 'a', pending: 0 }, { queue: 'b', pending: 0 }],
      {
        queues: ['a', 'b'],
        minProcesses: 1,
        maxProcesses: 10,
        balance: 'auto',
        balanceMaxShift: 1,
        currentProcesses: { a: 6, b: 4 },
      },
    )
    expect(down).toEqual({ a: 5, b: 3 })

    // Simultaneous scale-up on 'a' and slow scale-down on 'b' must still trim to maxProcesses=6
    const capped = computeBalancedProcesses(
      [{ queue: 'a', pending: 100 }, { queue: 'b', pending: 0 }],
      {
        queues: ['a', 'b'],
        minProcesses: 1,
        maxProcesses: 6,
        balance: 'auto',
        balanceMaxShift: 2,
        currentProcesses: { a: 1, b: 6 },
        jobsPerProcess: 10,
      },
    )
    const total = capped.a! + capped.b!
    expect(total).toBeLessThanOrEqual(6)
    expect(capped.a).toBeGreaterThanOrEqual(1)
    expect(capped.b).toBeGreaterThanOrEqual(1)
  })

  test('computeBalancedProcesses tie-breaks equal pressure scores by queue priority order and sanitizes negative/NaN metrics', () => {
    // 3 queues with identical pressure competing for 2 leftover slots (maxProcesses=5, baseline=1 each)
    const tied = computeBalancedProcesses(
      [
        { queue: 'first', pending: 50, waitTimeSeconds: 0 },
        { queue: 'second', pending: 50, waitTimeSeconds: 0 },
        { queue: 'third', pending: 50, waitTimeSeconds: 0 },
      ],
      {
        queues: ['first', 'second', 'third'],
        minProcesses: 1,
        maxProcesses: 5,
        balance: 'auto',
        jobsPerProcess: 10,
      },
    )
    // Remainder slots go to 'first' and 'second' before 'third'
    expect(tied).toEqual({ first: 2, second: 2, third: 1 })

    // Negative / NaN metrics sanitize to 0 and never produce NaN process counts
    const sanitized = computeBalancedProcesses(
      [
        { queue: 'first', pending: -50, waitTimeSeconds: Number.NaN },
        { queue: 'second', pending: Number.NaN, waitTimeSeconds: -10 },
      ],
      { queues: ['first', 'second'], minProcesses: 1, maxProcesses: 4, balance: 'auto' },
    )
    expect(sanitized).toEqual({ first: 1, second: 1 })

    // Wait time pressure scales even when pending is small
    const waitDriven = computeBalancedProcesses(
      [
        { queue: 'fast', pending: 5, waitTimeSeconds: 0 },
        { queue: 'slow', pending: 5, waitTimeSeconds: 180 },
      ],
      {
        queues: ['fast', 'slow'],
        minProcesses: 1,
        maxProcesses: 6,
        balance: 'auto',
        jobsPerProcess: 10,
        targetWaitTimeSeconds: 30,
      },
    )
    expect(waitDriven.slow).toBeGreaterThan(waitDriven.fast!)
  })

  test('QueueSupervisor enforces cooldown, worker recycling (maxJobs/maxMemoryMb/maxTimeSeconds), crash backoff, and pause/continue', async () => {
    let clock = 100_000
    const events: SupervisorEvent[] = []
    let metrics: QueueDepthMetric[] = [{ queue: 'default', pending: 0 }]

    interface FakeWorker {
      id: string
      stopped: boolean
      stats: SupervisedWorkerStats
      crash: (code: number) => void
    }
    const workers: FakeWorker[] = []

    const supervisor = createQueueSupervisor({
      name: 'deep-sup',
      queues: ['default'],
      minProcesses: 1,
      maxProcesses: 4,
      balance: 'auto',
      balanceMaxShift: 1,
      balanceCooldownMs: 5_000,
      maxJobs: 10,
      maxMemoryMb: 128,
      maxTimeSeconds: 60,
      sleepMs: 0,
      crashBackoffMs: 1_000,
      maxCrashBackoffMs: 4_000,
      now: () => clock,
      getQueueMetrics: () => metrics,
      onEvent: e => events.push(e),
      spawnWorker: (ctx: SpawnWorkerContext): SupervisedWorkerHandle => {
        const exitCbs: Array<(code: number | null, signal?: string | null) => void> = []
        const rec: FakeWorker = {
          id: ctx.id,
          stopped: false,
          stats: { jobsProcessed: 0, memoryMb: 32, activeJobs: 0 },
          crash: code => { for (const cb of exitCbs) cb(code, null) },
        }
        workers.push(rec)
        return {
          id: ctx.id,
          queue: ctx.queue,
          stop: () => { rec.stopped = true },
          getStats: () => ({ ...rec.stats }),
          onExit: cb => exitCbs.push(cb),
        }
      },
    })

    await supervisor.start()
    expect(supervisor.status().totalProcesses).toBe(1)

    // Cooldown prevents scaling before 5_000ms elapses
    metrics = [{ queue: 'default', pending: 100 }]
    clock += 2_000
    await supervisor.scale()
    expect(supervisor.status().totalProcesses).toBe(1)

    // After cooldown elapses, scales up by balanceMaxShift=1 (1 -> 2)
    clock += 3_000
    await supervisor.scale()
    expect(supervisor.status().totalProcesses).toBe(2)

    // Recycle worker[0] via maxJobs and worker[1] via maxMemoryMb
    workers[0]!.stats.jobsProcessed = 10
    workers[1]!.stats.memoryMb = 256
    await supervisor.tick()
    expect(workers[0]!.stopped).toBe(true)
    expect(workers[1]!.stopped).toBe(true)
    expect(supervisor.status().stats.recycled).toBe(2)
    expect(supervisor.status().totalProcesses).toBe(2)

    // Crash worker[2] -> exponential backoff schedules pending restart (1000ms)
    workers[2]!.crash(1)
    expect(supervisor.status().stats.crashed).toBe(1)
    expect(supervisor.status().pendingRestarts).toBe(1)

    // Before backoff expires -> not restarted yet
    clock += 500
    await supervisor.tick()
    expect(supervisor.status().pendingRestarts).toBe(1)

    // After backoff expires -> restarted
    clock += 500
    await supervisor.tick()
    expect(supervisor.status().pendingRestarts).toBe(0)
    expect(supervisor.status().stats.restarted).toBeGreaterThanOrEqual(3)

    // Pause stops all workers; continue scales back up
    await supervisor.pause()
    expect(supervisor.status().state).toBe('paused')
    expect(supervisor.status().totalProcesses).toBe(0)

    await supervisor.continue()
    expect(supervisor.status().state).toBe('running')
    expect(supervisor.status().totalProcesses).toBeGreaterThan(0)

    await supervisor.terminate()
    expect(supervisor.status().state).toBe('terminated')
    expect(supervisor.status().totalProcesses).toBe(0)
    // Idempotent double terminate
    await supervisor.terminate()
    expect(events.some(e => e.type === 'supervisor:terminated')).toBe(true)
  })
})

describe('@stacksjs/queue deep edge cases — Envelope & Utils', () => {
  const origAfterCommit = process.env.QUEUE_AFTER_COMMIT

  afterEach(() => {
    clearEnvelopeWarnings()
    if (origAfterCommit === undefined)
      delete process.env.QUEUE_AFTER_COMMIT
    else
      process.env.QUEUE_AFTER_COMMIT = origAfterCommit
  })

  test('serializeEnvelope locates deeply nested BigInt paths and handles cyclic + BigInt graphs without hanging', () => {
    const nested = createEnvelope('ChargeInvoice', {
      invoice: { lines: [{ cents: 100 }, { cents: 200 }, { cents: 999999999999999999n }] },
    })
    expect(() => serializeEnvelope(nested)).toThrow(/payload\.invoice\.lines\[2\]\.cents.*BigInt/)

    // Graph with BOTH a cycle AND a BigInt must not hang during diagnostics
    const hybrid: Record<string, unknown> = { count: 1n }
    hybrid.self = hybrid
    const env = createEnvelope('HybridJob', hybrid)
    expect(() => assertEnvelopeSerializable(env)).toThrow(/BigInt|circular/i)
  })

  test('serializeEnvelope distinguishes throwing toJSON/getter from BigInt even when a BigInt exists elsewhere', () => {
    const payload = {
      badField: {
        toJSON() {
          throw new Error('custom toJSON explosion')
        },
      },
      unrelatedBigInt: 123n,
    }
    const env = createEnvelope('ToJsonJob', payload)
    let caught: Error | undefined
    try {
      serializeEnvelope(env)
    }
    catch (err) {
      caught = err as Error
    }
    expect(caught).toBeInstanceOf(Error)
    expect(caught!.message).toContain('custom toJSON explosion')
    expect(caught!.message).not.toContain('is a BigInt')
    expect(caught!.cause).toBeInstanceOf(Error)
  })

  test('parseEnvelope handles v0-implicit, Laravel legacy, whitespace job names, warn-once, and corrupt optional fields', () => {
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      clearEnvelopeWarnings()

      // v0-implicit warns once even across multiple parses
      const v0a = parseEnvelope({ jobName: 'OldJob', payload: { x: 1 }, options: { tries: 2 } })
      const v0b = parseEnvelope({ jobName: 'OldJob2', payload: { x: 2 } })
      expect(v0a.ok && v0a.source === 'v0-implicit' && v0a.envelope.envelopeVersion === JOB_ENVELOPE_VERSION).toBe(true)
      expect(v0b.ok && v0b.source === 'v0-implicit').toBe(true)
      expect(warnSpy).toHaveBeenCalledTimes(1)

      // Whitespace-only jobName in v0-implicit MUST be rejected as missing-job-name
      const v0Blank = parseEnvelope({ jobName: '   ', payload: {} })
      expect(v0Blank).toEqual({ ok: false, reason: 'missing-job-name' })

      // Laravel legacy strips App\Jobs\ prefix and rejects empty stripped name
      const lar = parseEnvelope({ job: 'App\\Jobs\\Billing\\SyncStripe', data: { id: 9 } })
      expect(lar.ok).toBe(true)
      if (lar.ok) {
        expect(lar.source).toBe('laravel-legacy')
        expect(lar.envelope.jobName).toBe('SyncStripe')
        expect(lar.envelope.payload).toEqual({ id: 9 })
      }
      const larEmpty = parseEnvelope({ job: 'App\\Jobs\\', data: {} })
      expect(larEmpty).toEqual({ ok: false, reason: 'missing-job-name' })

      // v1 with malformed contextSnapshot/chain drops invalid metadata cleanly instead of crashing
      const v1CorruptMeta = parseEnvelope({
        envelopeVersion: JOB_ENVELOPE_VERSION,
        jobName: 'CleanJob',
        payload: { ok: true },
        contextSnapshot: 'not-a-snapshot',
        chain: { chainId: 123 },
        encrypted: 'yes',
      })
      expect(v1CorruptMeta.ok).toBe(true)
      if (v1CorruptMeta.ok) {
        expect(v1CorruptMeta.envelope.contextSnapshot).toBeUndefined()
        expect(v1CorruptMeta.envelope.chain).toBeUndefined()
        expect(v1CorruptMeta.envelope.encrypted).toBeUndefined()
        expect(v1CorruptMeta.envelope.dispatchedAt).toBe('1970-01-01T00:00:00.000Z')
      }
    }
    finally {
      warnSpy.mockRestore()
    }
  })

  test('updatedRowCount, buildScheduledJobRow, and resolveAfterCommitDefault handle all input shapes', async () => {
    expect(updatedRowCount(3)).toBe(3)
    expect(updatedRowCount({ changes: 4, lastInsertRowid: 10 })).toBe(4)
    expect(updatedRowCount({ numUpdatedRows: 2n })).toBe(2)
    expect(updatedRowCount([{ numUpdatedRows: 5n }])).toBe(5)
    expect(updatedRowCount(null)).toBe(0)
    expect(updatedRowCount(undefined)).toBe(0)
    expect(updatedRowCount({})).toBe(0)

    const beforeSec = Math.floor(Date.now() / 1000)
    const row = buildScheduledJobRow('DigestJob', {
      queue: 'mail',
      delay: 60,
      maxTries: 4,
      timeout: 30,
      backoff: [5, 15, 45],
      payload: { region: 'us' },
    })
    expect(row.queue).toBe('mail')
    expect(row.attempts).toBe(0)
    expect(row.available_at).toBeGreaterThanOrEqual(beforeSec + 60)
    expect(row.payload).toContain('"jobName":"DigestJob"')
    const parsed = parseEnvelope(row.payload)
    expect(parsed.ok && parsed.source === 'v1').toBe(true)
    if (parsed.ok) {
      expect(parsed.envelope.options?.backoff).toEqual([5, 15, 45])
      expect(parsed.envelope.options?.tries).toBe(4)
    }

    // Object backoff form is narrowed to undefined; BigInt payload throws clearly
    const rowObjBackoff = buildScheduledJobRow('ObjBackoff', {
      backoff: { type: 'exponential', delay: 10 } as never,
    })
    const parsedObj = parseEnvelope(rowObjBackoff.payload)
    expect(parsedObj.ok && parsedObj.envelope.options?.backoff).toBeUndefined()
    expect(() => buildScheduledJobRow('BigIntJob', { payload: { id: 10n } })).toThrow(/BigInt/)

    // resolveAfterCommitDefault env overrides
    process.env.QUEUE_AFTER_COMMIT = 'true'
    expect(await resolveAfterCommitDefault()).toBe(true)
    process.env.QUEUE_AFTER_COMMIT = '1'
    expect(await resolveAfterCommitDefault()).toBe(true)
    process.env.QUEUE_AFTER_COMMIT = 'false'
    expect(await resolveAfterCommitDefault()).toBe(false)
    process.env.QUEUE_AFTER_COMMIT = '0'
    expect(await resolveAfterCommitDefault()).toBe(false)
  })
})
