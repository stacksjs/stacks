import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { cache, createMemoizedCache } from '@stacksjs/cache'
import { bootDebugbar, Pulse, queryDebugbarEntries, shutdownDebugbar } from '@stacksjs/debugbar'
import { Feature, MemoryFeatureFlagDriver, ROLLOUT_SCOPE } from '@stacksjs/feature-flags'
import {
  Batch,
  clearInlineJobs,
  clearQueueRestartSignal,
  computeBalancedProcesses,
  createQueueSupervisor,
  getQueueRestartTimestamp,
  Job,
  processNextMemoryJob,
  pruneJobBatches,
  QueueSupervisor,
  resetMemoryQueues,
  shouldWorkerRestart,
  signalQueueRestart,
  startProcessor,
  stopProcessor,
} from '../src/index'
import type {
  QueueDepthMetric,
  QueueRestartStore,
  SpawnWorkerContext,
  SupervisedWorkerHandle,
  SupervisedWorkerStats,
} from '../src/index'

function createMemoryRestartStore(): QueueRestartStore & { value: number | null } {
  const state = { value: null as number | null }
  return {
    get value() { return state.value },
    set value(v: number | null) { state.value = v },
    get: () => state.value,
    set: (ts: number) => { state.value = ts },
    clear: () => { state.value = null },
  }
}

interface MockWorker {
  id: string
  queue: string
  stopped: boolean
  killed: boolean
  stats: SupervisedWorkerStats
  triggerExit: (code: number | null, signal?: string | null) => void
  handle: SupervisedWorkerHandle
}

function createMockSpawner() {
  const spawned: MockWorker[] = []
  let seq = 0

  const spawnWorker = (ctx: SpawnWorkerContext): SupervisedWorkerHandle => {
    seq++
    const exitListeners: Array<(code: number | null, signal?: string | null) => void> = []
    const worker: MockWorker = {
      id: ctx.id,
      queue: ctx.queue,
      stopped: false,
      killed: false,
      stats: { jobsProcessed: 0, memoryMb: 32, activeJobs: 0 },
      triggerExit(code, signal = null) {
        for (const cb of exitListeners) cb(code, signal)
      },
      handle: {
        id: ctx.id,
        pid: 10_000 + seq,
        queue: ctx.queue,
        stop: () => { worker.stopped = true },
        kill: () => { worker.killed = true; worker.stopped = true },
        getStats: () => ({ ...worker.stats }),
        onExit: (cb) => { exitListeners.push(cb) },
      },
    }
    spawned.push(worker)
    return worker.handle
  }

  return { spawned, spawnWorker }
}

describe('Queue restart signal (restart.ts)', () => {
  let tempDir: string
  let signalFile: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'stacks-queue-restart-'))
    signalFile = join(tempDir, 'queue-restart.timestamp')
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('persists, reads, evaluates, and clears file-backed restart signals', async () => {
    expect(await getQueueRestartTimestamp({ filePath: signalFile })).toBeNull()
    expect(await shouldWorkerRestart(1000, { filePath: signalFile })).toBe(false)

    const ts = await signalQueueRestart({ filePath: signalFile, timestampMs: 2000 })
    expect(ts).toBe(2000)
    expect(await getQueueRestartTimestamp({ filePath: signalFile })).toBe(2000)

    // Worker started BEFORE signal -> should restart
    expect(await shouldWorkerRestart(1500, { filePath: signalFile })).toBe(true)
    // Worker started AT or AFTER signal -> should NOT loop
    expect(await shouldWorkerRestart(2000, { filePath: signalFile })).toBe(false)
    expect(await shouldWorkerRestart(2500, { filePath: signalFile })).toBe(false)

    await clearQueueRestartSignal({ filePath: signalFile })
    expect(await getQueueRestartTimestamp({ filePath: signalFile })).toBeNull()
    expect(await shouldWorkerRestart(1500, { filePath: signalFile })).toBe(false)
  })

  it('supports injectable restart stores', async () => {
    const store = createMemoryRestartStore()
    expect(await shouldWorkerRestart(1000, { store })).toBe(false)

    await signalQueueRestart({ store, timestampMs: 5000 })
    expect(await getQueueRestartTimestamp({ store })).toBe(5000)
    expect(await shouldWorkerRestart(4999, { store })).toBe(true)
    expect(await shouldWorkerRestart(5000, { store })).toBe(false)

    await clearQueueRestartSignal({ store })
    expect(await getQueueRestartTimestamp({ store })).toBeNull()
  })

  it('stops a running startProcessor() loop cleanly when signalQueueRestart fires', async () => {
    const prevDriver = process.env.QUEUE_DRIVER
    process.env.QUEUE_DRIVER = 'memory'
    resetMemoryQueues()
    clearInlineJobs()

    const store = createMemoryRestartStore()
    const ran: string[] = []

    try {
      const workerPromise = startProcessor('restart-test', {
        concurrency: 1,
        pollIntervalMs: 10,
        restartOptions: { store },
      })

      // Dispatch a job while the worker is running
      await new Job({
        name: 'RestartTestJob',
        queue: 'restart-test',
        handle: () => { ran.push('ran-1') },
      }).dispatch()

      // Wait briefly for the job to be processed
      const deadline = Date.now() + 2000
      while (ran.length === 0 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      expect(ran).toEqual(['ran-1'])

      // Trigger restart signal strictly after worker startup
      await signalQueueRestart({ store, timestampMs: Date.now() + 5000 })

      const result = await workerPromise
      expect(result.isOk).toBe(true)
    }
    finally {
      await stopProcessor({ graceMs: 0 })
      resetMemoryQueues()
      clearInlineJobs()
      if (prevDriver === undefined)
        delete process.env.QUEUE_DRIVER
      else
        process.env.QUEUE_DRIVER = prevDriver
    }
  })
})

describe('Horizon balancing algorithm (computeBalancedProcesses)', () => {
  it('keeps fixed minProcesses in "false" mode regardless of load', () => {
    const metrics: QueueDepthMetric[] = [
      { queue: 'high', pending: 500, waitTimeSeconds: 120 },
      { queue: 'default', pending: 200, waitTimeSeconds: 60 },
    ]
    const target = computeBalancedProcesses(metrics, {
      queues: ['high', 'default'],
      minProcesses: 2,
      maxProcesses: 10,
      balance: 'false',
    })
    expect(target).toEqual({ 'high,default': 2 })
  })

  it('distributes maxProcesses evenly across queues in "simple" mode', () => {
    const metrics: QueueDepthMetric[] = [
      { queue: 'high', pending: 1000, waitTimeSeconds: 300 },
      { queue: 'default', pending: 0, waitTimeSeconds: 0 },
      { queue: 'low', pending: 0, waitTimeSeconds: 0 },
    ]
    const target = computeBalancedProcesses(metrics, {
      queues: ['high', 'default', 'low'],
      minProcesses: 1,
      maxProcesses: 5,
      balance: 'simple',
    })
    expect(target).toEqual({ high: 2, default: 2, low: 1 })
  })

  it('settles to minProcesses per queue in "auto" mode when idle', () => {
    const metrics: QueueDepthMetric[] = [
      { queue: 'high', pending: 0, waitTimeSeconds: 0 },
      { queue: 'default', pending: 0, waitTimeSeconds: 0 },
    ]
    const target = computeBalancedProcesses(metrics, {
      queues: ['high', 'default'],
      minProcesses: 1,
      maxProcesses: 10,
      balance: 'auto',
    })
    expect(target).toEqual({ high: 1, default: 1 })
  })

  it('scales loaded queues proportionally by depth & wait time without exceeding maxProcesses', () => {
    const metrics: QueueDepthMetric[] = [
      { queue: 'emails', pending: 200, waitTimeSeconds: 90 },
      { queue: 'default', pending: 40, waitTimeSeconds: 10 },
      { queue: 'low', pending: 0, waitTimeSeconds: 0 },
    ]
    const target = computeBalancedProcesses(metrics, {
      queues: ['emails', 'default', 'low'],
      minProcesses: 1,
      maxProcesses: 10,
      balance: 'auto',
    })
    const total = target.emails + target.default + target.low
    expect(total).toBeLessThanOrEqual(10)
    expect(target.low).toBe(1)
    expect(target.emails).toBeGreaterThan(target.default)
    expect(target.default).toBeGreaterThanOrEqual(2)
  })

  it('clamps scaling shifts by balanceMaxShift when currentProcesses is provided', () => {
    const metrics: QueueDepthMetric[] = [
      { queue: 'emails', pending: 300, waitTimeSeconds: 120 },
      { queue: 'default', pending: 0, waitTimeSeconds: 0 },
    ]
    const step1 = computeBalancedProcesses(metrics, {
      queues: ['emails', 'default'],
      minProcesses: 1,
      maxProcesses: 10,
      balance: 'auto',
      balanceMaxShift: 2,
      currentProcesses: { emails: 1, default: 1 },
    })
    expect(step1).toEqual({ emails: 3, default: 1 })

    const stepDown = computeBalancedProcesses(
      [{ queue: 'emails', pending: 0, waitTimeSeconds: 0 }, { queue: 'default', pending: 0, waitTimeSeconds: 0 }],
      {
        queues: ['emails', 'default'],
        minProcesses: 1,
        maxProcesses: 10,
        balance: 'auto',
        balanceMaxShift: 2,
        currentProcesses: { emails: 7, default: 1 },
      },
    )
    expect(stepDown).toEqual({ emails: 5, default: 1 })
  })
})

describe('QueueSupervisor lifecycle, autoscaling, recycling, crash recovery & rolling restart', () => {
  it('scales up and down smoothly while enforcing balanceCooldownMs and balanceMaxShift', async () => {
    let clock = 10_000
    const spawner = createMockSpawner()
    let currentMetrics: QueueDepthMetric[] = [
      { queue: 'high', pending: 0, waitTimeSeconds: 0 },
      { queue: 'default', pending: 0, waitTimeSeconds: 0 },
    ]

    const supervisor = createQueueSupervisor({
      name: 'sup-auto',
      queues: ['high', 'default'],
      minProcesses: 1,
      maxProcesses: 8,
      balance: 'auto',
      balanceMaxShift: 2,
      balanceCooldownMs: 3000,
      sleepMs: 0,
      now: () => clock,
      spawnWorker: spawner.spawnWorker,
      getQueueMetrics: () => currentMetrics,
    })

    expect(supervisor).toBeInstanceOf(QueueSupervisor)
    await supervisor.start()

    let status = supervisor.status()
    expect(status.state).toBe('running')
    expect(status.processesByQueue).toEqual({ high: 1, default: 1 })
    expect(status.totalProcesses).toBe(2)

    // Backlog spike on `high`
    currentMetrics = [
      { queue: 'high', pending: 150, waitTimeSeconds: 90 },
      { queue: 'default', pending: 0, waitTimeSeconds: 0 },
    ]

    // Within cooldown (only +1000ms) -> no scaling yet
    clock += 1000
    await supervisor.tick()
    expect(supervisor.status().processesByQueue).toEqual({ high: 1, default: 1 })

    // Past cooldown (+3000ms total) -> scales up by balanceMaxShift (2): 1 -> 3
    clock += 2500
    await supervisor.tick()
    expect(supervisor.status().processesByQueue).toEqual({ high: 3, default: 1 })

    // Next cooldown window -> scales up again: 3 -> 5
    clock += 3500
    await supervisor.tick()
    expect(supervisor.status().processesByQueue).toEqual({ high: 5, default: 1 })

    // Queue drains -> scales down by balanceMaxShift (2): 5 -> 3
    currentMetrics = [
      { queue: 'high', pending: 0, waitTimeSeconds: 0 },
      { queue: 'default', pending: 0, waitTimeSeconds: 0 },
    ]
    clock += 3500
    await supervisor.tick()
    status = supervisor.status()
    expect(status.processesByQueue).toEqual({ high: 3, default: 1 })
    expect(status.totalProcesses).toBe(4)

    await supervisor.terminate()
    expect(supervisor.status().state).toBe('terminated')
    expect(supervisor.status().totalProcesses).toBe(0)
  })

  it('recycles workers exceeding maxJobs, maxMemoryMb, and maxTimeSeconds', async () => {
    let clock = 50_000
    const spawner = createMockSpawner()
    const recycledReasons: string[] = []

    const supervisor = createQueueSupervisor({
      name: 'sup-recycle',
      queues: ['default'],
      minProcesses: 1,
      maxProcesses: 2,
      balance: 'false',
      maxJobs: 50,
      maxMemoryMb: 128,
      maxTimeSeconds: 60,
      sleepMs: 0,
      now: () => clock,
      spawnWorker: spawner.spawnWorker,
      getQueueMetrics: () => [{ queue: 'default', pending: 0 }],
      onEvent: (event) => {
        if (event.type === 'worker:recycled' && event.reason)
          recycledReasons.push(event.reason)
      },
    })

    await supervisor.start()
    expect(spawner.spawned).toHaveLength(1)

    // 1. Trigger maxJobs recycle
    spawner.spawned[0]!.stats.jobsProcessed = 50
    await supervisor.tick()
    expect(spawner.spawned[0]!.stopped).toBe(true)
    expect(spawner.spawned).toHaveLength(2)
    expect(recycledReasons[0]).toContain('maxJobs')

    // 2. Trigger maxMemoryMb recycle on worker #2
    spawner.spawned[1]!.stats.memoryMb = 256
    await supervisor.tick()
    expect(spawner.spawned[1]!.stopped).toBe(true)
    expect(spawner.spawned).toHaveLength(3)
    expect(recycledReasons[1]).toContain('maxMemoryMb')

    // 3. Trigger maxTimeSeconds recycle on worker #3
    clock += 65_000
    await supervisor.tick()
    expect(spawner.spawned[2]!.stopped).toBe(true)
    expect(spawner.spawned).toHaveLength(4)
    expect(recycledReasons[2]).toContain('maxTimeSeconds')

    const status = supervisor.status()
    expect(status.stats.recycled).toBe(3)
    expect(status.stats.restarted).toBe(3)
    expect(status.totalProcesses).toBe(1)

    await supervisor.terminate()
  })

  it('restarts crashed workers with exponential backoff', async () => {
    let clock = 100_000
    const spawner = createMockSpawner()

    const supervisor = createQueueSupervisor({
      name: 'sup-crash',
      queues: ['default'],
      minProcesses: 1,
      maxProcesses: 2,
      balance: 'false',
      balanceCooldownMs: 60_000,
      crashBackoffMs: 500,
      maxCrashBackoffMs: 4000,
      sleepMs: 0,
      now: () => clock,
      spawnWorker: spawner.spawnWorker,
      getQueueMetrics: () => [{ queue: 'default', pending: 0 }],
    })

    await supervisor.start()
    expect(spawner.spawned).toHaveLength(1)

    // Crash #1 -> backoff = 500ms
    spawner.spawned[0]!.triggerExit(1)
    expect(supervisor.status().totalProcesses).toBe(0)
    expect(supervisor.status().pendingRestarts).toBe(1)
    expect(supervisor.status().stats.crashed).toBe(1)

    // Before 500ms -> still waiting
    clock += 300
    await supervisor.tick()
    expect(spawner.spawned).toHaveLength(1)

    // At 500ms -> restarted!
    clock += 250
    await supervisor.tick()
    expect(spawner.spawned).toHaveLength(2)
    expect(supervisor.status().totalProcesses).toBe(1)
    expect(supervisor.status().stats.restarted).toBe(1)

    // Immediate crash #2 (< 5s uptime) -> backoff doubles to 1000ms
    clock += 100
    spawner.spawned[1]!.triggerExit(137, 'SIGKILL')
    expect(supervisor.status().stats.crashed).toBe(2)

    clock += 700
    await supervisor.tick()
    expect(spawner.spawned).toHaveLength(2) // still in 1000ms backoff

    clock += 400
    await supervisor.tick()
    expect(spawner.spawned).toHaveLength(3)
    expect(supervisor.status().totalProcesses).toBe(1)

    await supervisor.terminate()
  })

  it('performs rolling restarts on signalQueueRestart() and supports pause()/continue()', async () => {
    let clock = 200_000
    const store = createMemoryRestartStore()
    const spawner = createMockSpawner()

    const supervisor = createQueueSupervisor({
      name: 'sup-roll',
      queues: ['high', 'default'],
      minProcesses: 1,
      maxProcesses: 4,
      balance: 'simple',
      sleepMs: 0,
      restartOptions: { store },
      now: () => clock,
      spawnWorker: spawner.spawnWorker,
      getQueueMetrics: () => [
        { queue: 'high', pending: 0 },
        { queue: 'default', pending: 0 },
      ],
    })

    await supervisor.start()
    expect(supervisor.status().totalProcesses).toBe(4)
    expect(spawner.spawned).toHaveLength(4)

    // Signal restart strictly after supervisor start
    clock += 1000
    await signalQueueRestart({ store, timestampMs: clock })

    await supervisor.tick()
    // All 4 original workers stopped, 4 fresh replacements spawned
    expect(spawner.spawned.slice(0, 4).every(w => w.stopped)).toBe(true)
    expect(spawner.spawned).toHaveLength(8)
    expect(supervisor.status().totalProcesses).toBe(4)
    expect(supervisor.status().stats.rollingRestarts).toBe(1)

    // Subsequent tick does NOT re-trigger rolling restart
    clock += 1000
    await supervisor.tick()
    expect(spawner.spawned).toHaveLength(8)
    expect(supervisor.status().stats.rollingRestarts).toBe(1)

    // Pause stops all workers cleanly
    await supervisor.pause()
    expect(supervisor.status().state).toBe('paused')
    expect(supervisor.status().totalProcesses).toBe(0)

    // Continue brings workers back up
    await supervisor.continue()
    expect(supervisor.status().state).toBe('running')
    expect(supervisor.status().totalProcesses).toBe(4)

    await supervisor.terminate()
  })
})

describe('Batch pruning export', () => {
  it('exports pruneJobBatches wrapping Batch.prune', async () => {
    const originalPrune = Batch.prune
    let capturedHours: number | undefined
    Batch.prune = async (hours = 24) => {
      capturedHours = hours
      return 7
    }
    try {
      const deletedDefault = await pruneJobBatches()
      expect(deletedDefault).toBe(7)
      expect(capturedHours).toBe(24)

      const deletedCustom = await pruneJobBatches(48)
      expect(deletedCustom).toBe(7)
      expect(capturedHours).toBe(48)
    }
    finally {
      Batch.prune = originalPrune
    }
  })
})

describe('Per-job scopes & observability wiring in worker.ts', () => {
  let prevDriver: string | undefined
  let debugbarDir: string

  beforeEach(() => {
    prevDriver = process.env.QUEUE_DRIVER
    process.env.QUEUE_DRIVER = 'memory'
    resetMemoryQueues()
    clearInlineJobs()
    Pulse.reset()
    Feature.use(new MemoryFeatureFlagDriver())
    Feature.flush()
    Feature.purge()
    debugbarDir = mkdtempSync(join(tmpdir(), 'stacks-queue-telescope-'))
  })

  afterEach(() => {
    shutdownDebugbar()
    resetMemoryQueues()
    clearInlineJobs()
    Pulse.reset()
    Feature.use(new MemoryFeatureFlagDriver())
    Feature.flush()
    Feature.purge()
    rmSync(debugbarDir, { recursive: true, force: true })
    if (prevDriver === undefined)
      delete process.env.QUEUE_DRIVER
    else
      process.env.QUEUE_DRIVER = prevDriver
  })

  it('isolates cache.memo() and Feature cache per job execution', async () => {
    let backingReads = 0
    let featureDriverReads = 0
    let featureBackingValue = true

    // Backing cache store that counts every underlying get() call
    const backingStore = {
      get: async () => {
        backingReads++
        return `backing-val-${backingReads}`
      },
      getTtl: async () => 0,
      set: async () => true,
      del: async () => 1,
      has: async () => true,
      clear: async () => {},
      mget: async () => ({}),
      mset: async () => true,
      keys: async () => [],
      getStats: async () => ({ hits: 0, misses: 0, keys: 0, ksize: 0, vsize: 0 }),
    } as unknown as typeof cache

    // Backing feature driver that counts reads and reflects external flag flips between jobs
    Feature.use({
      // The flag has no rollout; only reads of the flag's own row are counted.
      get: async (_name: string, scope: string) => {
        if (scope === ROLLOUT_SCOPE) return undefined
        featureDriverReads++
        return featureBackingValue
      },
      getAll: async () => ({}),
      set: async () => {},
      setForAllScopes: async () => {},
      delete: async () => {},
      purge: async () => {},
      stored: async () => ['job-scoped-flag'],
    })

    const observedMemoValues: Array<[unknown, unknown]> = []
    const observedFlags: boolean[][] = []

    const makeJob = (label: string) => new Job({
      name: `ScopedJob-${label}`,
      queue: 'scopes',
      handle: async () => {
        // Two separate createMemoizedCache() instances inside ONE job must share the
        // job's `runWithCacheMemoScope` AsyncLocalStorage map -> only 1 backing read!
        const a = await createMemoizedCache(backingStore).get('job-memo-test-key')
        const b = await createMemoizedCache(backingStore).get('job-memo-test-key')
        observedMemoValues.push([a, b])

        // Two Feature.active calls inside ONE job hit the per-job `runWithFeatureCache`
        // map -> only 1 driver read!
        const f1 = await Feature.active('job-scoped-flag')
        const f2 = await Feature.active('job-scoped-flag')
        observedFlags.push([f1, f2])
      },
    })

    await makeJob('1').dispatch()
    await makeJob('2').dispatch()

    expect(await processNextMemoryJob('scopes')).toBe(true)
    // Flip backing flag externally between job 1 and job 2 (without calling flushCache)
    featureBackingValue = false
    expect(await processNextMemoryJob('scopes')).toBe(true)

    // Each job performed exactly ONE cache backing read (shared within job, isolated across jobs)
    expect(backingReads).toBe(2)
    expect(observedMemoValues).toEqual([
      ['backing-val-1', 'backing-val-1'],
      ['backing-val-2', 'backing-val-2'],
    ])
    // Each job performed exactly ONE feature driver read and observed the fresh value
    expect(featureDriverReads).toBe(2)
    expect(observedFlags).toEqual([[true, true], [false, false]])
  })

  it('records completed and failed jobs into Pulse and Telescope when debugbar is active', async () => {
    bootDebugbar('api', {
      config: {
        enabled: true,
        storage: { path: debugbarDir, maxRequests: 50 },
      },
      env: { APP_ENV: 'local' },
    })

    await new Job({
      name: 'InvoiceSendJob',
      queue: 'billing',
      handle: async () => {
        await new Promise(resolve => setTimeout(resolve, 5))
      },
    }).dispatch()

    await new Job({
      name: 'FailingWebhookJob',
      queue: 'billing',
      tries: 1,
      handle: () => {
        throw new Error('webhook endpoint 503')
      },
    }).dispatch()

    expect(await processNextMemoryJob('billing')).toBe(true)
    expect(await processNextMemoryJob('billing')).toBe(true)

    // Verify Pulse recorded both processed and failed jobs
    const snap = Pulse.snapshot()
    expect(snap.queueStats.processed).toBe(1)
    expect(snap.queueStats.failed).toBe(1)
    expect(snap.queueStats.total).toBe(2)

    // Verify Telescope recorded both job entries
    const telescope = await queryDebugbarEntries({
      type: 'job',
      storageDir: debugbarDir,
    })
    expect(telescope.total).toBe(2)
    const names = telescope.entries.map(e => e.name).sort()
    expect(names).toEqual(['FailingWebhookJob', 'InvoiceSendJob'])

    const failedEntry = telescope.entries.find(e => e.name === 'FailingWebhookJob')
    expect(failedEntry?.status).toBe('failed')
    expect(failedEntry?.error).toContain('webhook endpoint 503')

    const okEntry = telescope.entries.find(e => e.name === 'InvoiceSendJob')
    expect(okEntry?.status).toBe('ok')
  })
})
