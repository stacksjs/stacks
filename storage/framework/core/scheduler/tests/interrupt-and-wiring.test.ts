import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cache, createMemoizedCache } from '@stacksjs/cache'
import { bootDebugbar, Pulse, queryDebugbarEntries, shutdownDebugbar } from '@stacksjs/debugbar'
import { Feature, MemoryFeatureFlagDriver, ROLLOUT_SCOPE } from '@stacksjs/feature-flags'
import { getScheduleHeartbeat, resetScheduleHeartbeat, ScheduleCheck } from '@stacksjs/health'
import { Context } from '@stacksjs/utils'
import {
  clearScheduleInterrupt,
  getScheduleInterruptTimestamp,
  Schedule,
  shouldInterruptSchedule,
  signalScheduleInterrupt,
} from '../src/index'
import type { ScheduleInterruptStore } from '../src/index'

function createMemoryInterruptStore(): ScheduleInterruptStore & { value: number | null } {
  const state = { value: null as number | null }
  return {
    get value() { return state.value },
    set value(v: number | null) { state.value = v },
    get: () => state.value,
    set: (ts: number) => { state.value = ts },
    clear: () => { state.value = null },
  }
}

describe('Cross-process schedule:interrupt signal (interrupt.ts)', () => {
  let tempDir: string
  let signalFile: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'stacks-schedule-interrupt-'))
    signalFile = join(tempDir, 'schedule-interrupt.timestamp')
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('persists, reads, evaluates, and clears file-backed interrupt signals', async () => {
    expect(await getScheduleInterruptTimestamp({ filePath: signalFile })).toBeNull()
    expect(await shouldInterruptSchedule(1000, { filePath: signalFile })).toBe(false)

    const ts = await signalScheduleInterrupt({ filePath: signalFile, timestampMs: 2500 })
    expect(ts).toBe(2500)
    expect(await getScheduleInterruptTimestamp({ filePath: signalFile })).toBe(2500)

    // Loop started BEFORE interrupt -> should interrupt
    expect(await shouldInterruptSchedule(2000, { filePath: signalFile })).toBe(true)
    // Loop started AT or AFTER interrupt -> should NOT interrupt
    expect(await shouldInterruptSchedule(2500, { filePath: signalFile })).toBe(false)
    expect(await shouldInterruptSchedule(3000, { filePath: signalFile })).toBe(false)

    await clearScheduleInterrupt({ filePath: signalFile })
    expect(await getScheduleInterruptTimestamp({ filePath: signalFile })).toBeNull()
    expect(await shouldInterruptSchedule(2000, { filePath: signalFile })).toBe(false)
  })

  it('supports injectable interrupt stores', async () => {
    const store = createMemoryInterruptStore()
    expect(await shouldInterruptSchedule(1000, { store })).toBe(false)

    await signalScheduleInterrupt({ store, timestampMs: 4200 })
    expect(await getScheduleInterruptTimestamp({ store })).toBe(4200)
    expect(await shouldInterruptSchedule(4199, { store })).toBe(true)
    expect(await shouldInterruptSchedule(4200, { store })).toBe(false)

    await clearScheduleInterrupt({ store })
    expect(await getScheduleInterruptTimestamp({ store })).toBeNull()
  })
})

describe('Scheduler interrupt watcher integration', () => {
  afterEach(async () => {
    Schedule.stopInterruptWatcher()
    await Schedule.gracefulShutdown({ timeoutMs: 2000 })
  })

  it('gracefully stops scheduled jobs and waits for in-flight tasks when signalScheduleInterrupt fires', async () => {
    const store = createMemoryInterruptStore()
    let startedInFlight = false
    let finishedInFlight = false
    let releaseTask!: () => void
    const gate = new Promise<void>((resolve) => { releaseTask = resolve })

    new Schedule(async () => {
      startedInFlight = true
      await gate
      finishedInFlight = true
    }).daily().withName('interrupt-inflight-task')

    // Let constructor queueMicrotask register the task
    await Promise.resolve()
    expect(Schedule.listJobs().some(j => j.name === 'interrupt-inflight-task')).toBe(true)

    let interruptCallbackCalled = false
    const loopStart = 10_000
    const watcher = Schedule.watchForInterrupt({
      startedAtMs: loopStart,
      pollIntervalMs: 0,
      interruptOptions: { store },
      exitOnInterrupt: false,
      timeoutMs: 2000,
      onInterrupt: () => {
        interruptCallbackCalled = true
      },
    })

    // No signal yet -> checkNow returns false
    expect(await watcher.checkNow()).toBe(false)

    // Start the task in-flight
    const runPromise = Schedule.runNow('interrupt-inflight-task')
    while (!startedInFlight) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }

    // Signal interrupt while task is in-flight
    await signalScheduleInterrupt({ store, timestampMs: loopStart + 500 })

    // Trigger checkNow; gracefulShutdown should wait for the in-flight task
    const checkPromise = watcher.checkNow()
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(finishedInFlight).toBe(false)

    // Release the in-flight task -> gracefulShutdown finishes cleanly
    releaseTask()
    await runPromise
    const interrupted = await checkPromise

    expect(interrupted).toBe(true)
    expect(finishedInFlight).toBe(true)
    expect(interruptCallbackCalled).toBe(true)
    expect(Schedule.listJobs()).toHaveLength(0)
  })

  it('auto-detects interrupt signal on polling interval', async () => {
    const store = createMemoryInterruptStore()
    new Schedule(() => 'ok').daily().withName('interrupt-poll-task')
    await Promise.resolve()
    expect(Schedule.listJobs()).toHaveLength(1)

    let interrupted = false
    const startedAt = Date.now()
    Schedule.watchForInterrupt({
      startedAtMs: startedAt,
      pollIntervalMs: 15,
      interruptOptions: { store },
      exitOnInterrupt: false,
      onInterrupt: () => { interrupted = true },
    })

    await signalScheduleInterrupt({ store, timestampMs: startedAt + 1000 })

    const deadline = Date.now() + 1500
    while (!interrupted && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }

    expect(interrupted).toBe(true)
    expect(Schedule.listJobs()).toHaveLength(0)
  })
})

describe('Per-task scopes, health heartbeat & observability wiring (schedule.ts)', () => {
  let debugbarDir: string

  beforeEach(() => {
    Pulse.reset()
    resetScheduleHeartbeat()
    Feature.use(new MemoryFeatureFlagDriver())
    Feature.flush()
    Feature.purge()
    Context.flush()
    debugbarDir = mkdtempSync(join(tmpdir(), 'stacks-scheduler-telescope-'))
  })

  afterEach(async () => {
    Schedule.stopInterruptWatcher()
    await Schedule.gracefulShutdown({ timeoutMs: 2000 })
    shutdownDebugbar()
    Pulse.reset()
    resetScheduleHeartbeat()
    Feature.use(new MemoryFeatureFlagDriver())
    Feature.flush()
    Feature.purge()
    Context.flush()
    rmSync(debugbarDir, { recursive: true, force: true })
  })

  it('wraps every task execution in isolated Context.scope, runWithCacheMemoScope, and runWithFeatureCache', async () => {
    let backingReads = 0
    let featureDriverReads = 0
    let featureBackingValue = true
    const observedContexts: Array<{ task: unknown, leaked: unknown }> = []
    const observedMemoValues: Array<[unknown, unknown]> = []
    const observedFlags: boolean[][] = []

    const backingStore = {
      get: async () => {
        backingReads++
        return `sched-val-${backingReads}`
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
      stored: async () => ['sched-scoped-flag'],
    })

    new Schedule(async () => {
      observedContexts.push({
        task: Context.get('scheduler_task'),
        leaked: Context.get('ephemeral_secret'),
      })
      Context.add('ephemeral_secret', 'only-for-this-run')

      // Two separate createMemoizedCache() calls inside ONE run share the per-task memo scope
      const m1 = await createMemoizedCache(backingStore).get('sched-memo-key')
      const m2 = await createMemoizedCache(backingStore).get('sched-memo-key')
      observedMemoValues.push([m1, m2])

      // Two feature checks inside ONE run share the per-task feature cache -> 1 driver read
      const f1 = await Feature.active('sched-scoped-flag')
      const f2 = await Feature.active('sched-scoped-flag')
      observedFlags.push([f1, f2])
    }).daily().withName('isolated-scopes-task')

    await Promise.resolve()

    await Schedule.runNow('isolated-scopes-task')

    // Context must NOT leak outside the task scope
    expect(Context.get('ephemeral_secret')).toBeUndefined()

    // Flip backing flag externally between run 1 and run 2 (without flushCache)
    featureBackingValue = false
    await Schedule.runNow('isolated-scopes-task')

    expect(observedContexts).toEqual([
      { task: 'isolated-scopes-task', leaked: undefined },
      { task: 'isolated-scopes-task', leaked: undefined },
    ])
    expect(backingReads).toBe(2)
    expect(observedMemoValues).toEqual([
      ['sched-val-1', 'sched-val-1'],
      ['sched-val-2', 'sched-val-2'],
    ])
    expect(featureDriverReads).toBe(2)
    expect(observedFlags).toEqual([[true, true], [false, false]])
  })

  it('emits live recordScheduleHeartbeat() on task execution so ScheduleCheck passes', async () => {
    expect(getScheduleHeartbeat()).toBeNull()

    const checkBefore = await new ScheduleCheck().run()
    expect(checkBefore.status).toBe('failed')

    new Schedule(() => 'heartbeat-ok').hourly().withName('heartbeat-task')
    await Promise.resolve()

    await Schedule.runNow('heartbeat-task')

    const heartbeat = getScheduleHeartbeat()
    expect(heartbeat).not.toBeNull()
    expect(typeof heartbeat).toBe('number')

    const checkAfter = await new ScheduleCheck().run()
    expect(checkAfter.status).toBe('ok')
  })

  it('records successful and failed scheduled tasks into Pulse and Telescope when debugbar is active', async () => {
    bootDebugbar('api', {
      config: {
        enabled: true,
        storage: { path: debugbarDir, maxRequests: 50 },
      },
      env: { APP_ENV: 'local' },
    })

    new Schedule(async () => {
      await new Promise(resolve => setTimeout(resolve, 5))
      return 'pruned 42 rows'
    }).daily().withName('prune-expired-tokens')

    new Schedule(() => {
      throw new Error('upstream billing API timeout')
    }).hourly().withName('sync-billing-usage').withErrorHandler(() => {})

    await Promise.resolve()

    await Schedule.runNow('prune-expired-tokens')
    await expect(Schedule.runNow('sync-billing-usage')).rejects.toThrow('upstream billing API timeout')

    // Verify Pulse recorded both under queue 'scheduler'
    const pulseSnap = Pulse.snapshot()
    expect(pulseSnap.queueStats.processed).toBe(1)
    expect(pulseSnap.queueStats.failed).toBe(1)
    expect(pulseSnap.queueStats.total).toBe(2)

    // Verify Telescope recorded both scheduled task entries
    const telescope = await queryDebugbarEntries({
      type: 'schedule',
      storageDir: debugbarDir,
    })
    expect(telescope.total).toBe(2)

    const okEntry = telescope.entries.find(e => e.name === 'prune-expired-tokens')
    expect(okEntry).toBeDefined()
    expect(okEntry?.status).toBe('ok')

    const failedEntry = telescope.entries.find(e => e.name === 'sync-billing-usage')
    expect(failedEntry).toBeDefined()
    expect(failedEntry?.status).toBe('failed')
    expect(failedEntry?.error).toContain('upstream billing API timeout')
  })
})
