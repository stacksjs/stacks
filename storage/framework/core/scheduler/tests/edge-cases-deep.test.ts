import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoizedCache, createMemoryCache } from '@stacksjs/cache'
import { Context } from '@stacksjs/utils'
import {
  clearScheduleInterrupt,
  emitScheduleHeartbeat,
  getScheduleInterruptTimestamp,
  isInMaintenanceMode,
  recordScheduledTaskObservability,
  runInScheduledTaskScopes,
  runScheduledTaskByName,
  Schedule,
  setMaintenanceModeChecker,
  shouldInterruptSchedule,
  signalScheduleInterrupt,
} from '../src'
import type { ScheduleInterruptStore } from '../src'

function makeMemoryInterruptStore(): ScheduleInterruptStore & { value: number | null } {
  const state = { value: null as number | null }
  return {
    get value() { return state.value },
    set value(v: number | null) { state.value = v },
    get: () => state.value,
    set: (ts: number) => { state.value = ts },
    clear: () => { state.value = null },
  }
}

describe('@stacksjs/scheduler deep edge cases', () => {
  const tempDirs: string[] = []
  const origAppEnv = process.env.APP_ENV

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    setMaintenanceModeChecker(null)
    Schedule.stopInterruptWatcher()
    await Schedule.gracefulShutdown({ timeoutMs: 2_000 })
    if (origAppEnv === undefined)
      delete process.env.APP_ENV
    else
      process.env.APP_ENV = origAppEnv
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  test('fluent cadence axes are order-independent and release sub-minute intervals when switching to cron', () => {
    const a = new Schedule(() => {}).weekly().at('09:30')
    const b = new Schedule(() => {}).at('09:30').weekly()
    expect(a.pattern).toBe('30 9 * * 0')
    expect(b.pattern).toBe('30 9 * * 0')

    const w1 = new Schedule(() => {}).weekdays().at('14:15')
    const w2 = new Schedule(() => {}).at('14:15').weekdays()
    expect(w1.pattern).toBe('15 14 * * 1-5')
    expect(w2.pattern).toBe('15 14 * * 1-5')

    const d1 = new Schedule(() => {}).onDays([1, 3, 5]).at('08:05')
    const d2 = new Schedule(() => {}).at('08:05').onDays([1, 3, 5])
    expect(d1.pattern).toBe('5 8 * * 1,3,5')
    expect(d2.pattern).toBe('5 8 * * 1,3,5')

    // Moving from everySecond() to hourly() replaces the sub-minute pattern cleanly
    const switched = new Schedule(() => {}).everySecond().hourly()
    expect(switched.pattern).toBe('0 * * * *')
  })

  test('validates cron(), at(), onDays(), withInterval(), between(), and onQueue() inputs strictly', () => {
    const s = new Schedule(() => {})

    // 6-field seconds cron: accepts divisors of 60 and leading 0; rejects non-divisors and arbitrary seconds
    expect(new Schedule(() => {}).cron('*/15 * * * * *').pattern).toBe('@every_15_seconds')
    expect(new Schedule(() => {}).cron('* * * * * *').pattern).toBe('@every_second')
    expect(new Schedule(() => {}).cron('0 30 9 * * 1-5').pattern).toBe('30 9 * * 1-5')
    expect(() => s.cron('*/7 * * * * *')).toThrow(/particular seconds/)
    expect(() => s.cron('15 * * * * *')).toThrow(/particular seconds/)
    expect(() => s.cron('* * *')).toThrow(/expected 5 fields/)
    expect(() => s.cron('0 0 31 2 *')).toThrow(/never matches/)
    expect(() => s.cron('99 * * * *')).toThrow(/not a valid cron/)

    // at() bounds
    expect(() => s.at('24:00')).toThrow(/Invalid time/)
    expect(() => s.at('12:60')).toThrow(/Invalid time/)
    expect(() => s.at('-1:00')).toThrow(/Invalid time/)
    expect(() => s.at('09:')).toThrow(/Invalid time format/)
    expect(() => s.at('09')).toThrow(/Invalid time format/)

    // onDays() bounds
    expect(() => s.onDays([])).toThrow(/non-empty array/)
    expect(() => s.onDays([7])).toThrow(/0-6/)
    expect(() => s.onDays([-1])).toThrow(/0-6/)
    expect(() => s.onDays([1.5])).toThrow(/0-6/)

    // withInterval() bounds
    expect(() => s.withInterval(0)).toThrow(/positive number/)
    expect(() => s.withInterval(-10)).toThrow(/positive number/)
    expect(() => s.withInterval(Number.NaN)).toThrow(/positive number/)
    expect(() => s.withInterval(Number.POSITIVE_INFINITY)).toThrow(/positive number/)

    // between() rejects stopAt <= startAt
    expect(() => s.between('2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z')).toThrow(/must be after/)
    expect(() => s.between('2026-06-02T00:00:00Z', '2026-06-01T00:00:00Z')).toThrow(/must be after/)

    // onQueue() requires schedule.job(...) and non-empty queue
    expect(() => s.onQueue('default')).toThrow(/schedule\.job/)
    expect(() => Schedule.job('AnyJob' as never).onQueue('   ')).toThrow(/queue name/)
  })

  test('conditional filters (.when, .skip, .environments, maintenance mode) and lifecycle hooks execute in exact order', async () => {
    const trace: string[] = []
    let allow = false

    const task = new Schedule(() => {
      trace.push('body')
      return 'task-output'
    })
      .everyMinute()
      .withName('filtered-task')
      .when(() => allow)
      .before(() => { trace.push('before') })
      .onSuccess(out => { trace.push(`success:${out}`) })
      .after(out => { trace.push(`after:${out}`) })

    await Bun.sleep(10)

    // Predicate false -> skipped, hooks do not run
    const skippedRes = await runScheduledTaskByName('filtered-task')
    expect(skippedRes.status).toBe('skipped')
    expect(trace).toEqual([])

    // Predicate true -> before -> body -> onSuccess -> after
    allow = true
    const okRes = await runScheduledTaskByName('filtered-task')
    expect(okRes.status).toBe('success')
    expect(okRes.output).toBe('task-output')
    expect(trace).toEqual(['before', 'body', 'success:task-output', 'after:task-output'])

    // Maintenance mode blocks normal tasks but allows .evenInMaintenanceMode()
    setMaintenanceModeChecker(async () => true)
    expect(await isInMaintenanceMode()).toBe(true)

    trace.length = 0
    const maintSkip = await runScheduledTaskByName('filtered-task')
    expect(maintSkip.status).toBe('skipped')
    expect(trace).toEqual([])

    let maintRan = false
    new Schedule(() => { maintRan = true })
      .everyMinute()
      .withName('maint-allowed')
      .evenInMaintenanceMode()
    await Bun.sleep(10)
    await Schedule.runNow('maint-allowed')
    expect(maintRan).toBe(true)

    // .environments() gates by APP_ENV
    setMaintenanceModeChecker(() => false)
    process.env.APP_ENV = 'staging'
    let prodOnlyRan = false
    new Schedule(() => { prodOnlyRan = true })
      .everyMinute()
      .withName('prod-only')
      .environments(['production'])
    await Bun.sleep(10)
    await Schedule.runNow('prod-only')
    expect(prodOnlyRan).toBe(false)

    process.env.APP_ENV = 'production'
    await Schedule.runNow('prod-only')
    expect(prodOnlyRan).toBe(true)
    expect(task.pattern).toBe('* * * * *')
  })

  test('failure hooks run even when one hook throws, and after hooks still execute', async () => {
    const events: string[] = []
    let errorHandlerCaught: Error | undefined

    new Schedule(() => {
      throw new Error('scheduled-boom')
    })
      .everyMinute()
      .withName('failing-task')
      .onFailure((err) => {
        events.push(`fail-1:${err.message}`)
        throw new Error('hook-1-boom')
      })
      .onFailure((err) => {
        events.push(`fail-2:${err.message}`)
      })
      .after(() => {
        events.push('after-ran')
      })
      .withErrorHandler((err) => {
        errorHandlerCaught = err
      })

    await Bun.sleep(10)
    await expect(Schedule.runNow('failing-task')).rejects.toThrow('scheduled-boom')
    expect(events).toEqual(['fail-1:scheduled-boom', 'fail-2:scheduled-boom', 'after-ran'])
    expect(errorHandlerCaught?.message).toBe('scheduled-boom')
  })

  test('withProtection skips overlapping runs and invokes skip callback while in-flight', async () => {
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    let runs = 0
    let skippedCount = 0

    new Schedule(async () => {
      runs++
      await firstGate
    })
      .everyMinute()
      .withName('protected-overlap')
      .withProtection(() => { skippedCount++ })

    await Bun.sleep(10)

    const p1 = Schedule.runNow('protected-overlap')
    // Second run starts while p1 is still in flight -> skipped via withProtection
    await Schedule.runNow('protected-overlap')
    expect(runs).toBe(1)
    expect(skippedCount).toBe(1)

    releaseFirst()
    await p1

    // After first completes, next run executes normally
    await Schedule.runNow('protected-overlap')
    expect(runs).toBe(2)
  })

  test('cross-process interrupt signals reject invalid timestamps, enforce strict > boundary, and trigger watchForInterrupt once', async () => {
    // Reject non-positive / non-finite timestamps
    await expect(signalScheduleInterrupt({ timestampMs: 0 })).rejects.toThrow(/Invalid schedule interrupt/)
    await expect(signalScheduleInterrupt({ timestampMs: -100 })).rejects.toThrow(/Invalid schedule interrupt/)
    await expect(signalScheduleInterrupt({ timestampMs: Number.NaN })).rejects.toThrow(/Invalid schedule interrupt/)
    await expect(signalScheduleInterrupt({ timestampMs: Number.POSITIVE_INFINITY })).rejects.toThrow(/Invalid schedule interrupt/)

    // Corrupt file contents return null safely
    const dir = makeTempDir('stacks-sched-interrupt-')
    const filePath = join(dir, 'interrupt.ts')
    writeFileSync(filePath, 'not-a-timestamp\n', 'utf8')
    expect(await getScheduleInterruptTimestamp({ filePath })).toBeNull()
    writeFileSync(filePath, '-42\n', 'utf8')
    expect(await getScheduleInterruptTimestamp({ filePath })).toBeNull()

    // Strict > comparison and NaN loopStartedAtMs
    const store = makeMemoryInterruptStore()
    await signalScheduleInterrupt({ store, timestampMs: 5_000 })
    expect(await shouldInterruptSchedule(4_999, { store })).toBe(true)
    expect(await shouldInterruptSchedule(5_000, { store })).toBe(false)
    expect(await shouldInterruptSchedule(5_001, { store })).toBe(false)
    expect(await shouldInterruptSchedule(Number.NaN, { store })).toBe(false)

    // watchForInterrupt triggers onInterrupt and gracefulShutdown exactly once
    await clearScheduleInterrupt({ store })
    let interruptCallbacks = 0
    const watcher = Schedule.watchForInterrupt({
      startedAtMs: 10_000,
      pollIntervalMs: 0,
      interruptOptions: { store },
      exitOnInterrupt: false,
      onInterrupt: () => { interruptCallbacks++ },
    })

    expect(await watcher.checkNow()).toBe(false)
    await signalScheduleInterrupt({ store, timestampMs: 10_000 })
    expect(await watcher.checkNow()).toBe(false)

    await signalScheduleInterrupt({ store, timestampMs: 10_001 })
    expect(await watcher.checkNow()).toBe(true)
    expect(interruptCallbacks).toBe(1)

    // Subsequent checkNow after watcher stopped returns false (no duplicate callback)
    expect(await watcher.checkNow()).toBe(false)
    expect(interruptCallbacks).toBe(1)
    watcher.stop()
  })

  test('observability scopes isolate Context and MemoizedCache across concurrent tasks and sanitize non-finite durations', async () => {
    const backing = createMemoryCache({ prefix: 'sched-obs-deep' })
    await backing.set('shared', 'v1', 60)

    const [resA, resB] = await Promise.all([
      runInScheduledTaskScopes({ taskName: 'task-a', expression: '* * * * *' }, async () => {
        Context.add('marker', 'A')
        const memo = createMemoizedCache(backing)
        const first = await memo.get<string>('shared')
        await Bun.sleep(15)
        return {
          task: Context.get('scheduler_task'),
          expr: Context.get('scheduler_expression'),
          marker: Context.get('marker'),
          first,
        }
      }),
      runInScheduledTaskScopes({ taskName: 'task-b', expression: '0 * * * *' }, async () => {
        Context.add('marker', 'B')
        const memo = createMemoizedCache(backing)
        await backing.set('shared', 'v2', 60)
        const second = await memo.get<string>('shared')
        return {
          task: Context.get('scheduler_task'),
          expr: Context.get('scheduler_expression'),
          marker: Context.get('marker'),
          second,
        }
      }),
    ])

    expect(resA).toEqual({ task: 'task-a', expr: '* * * * *', marker: 'A', first: 'v1' })
    expect(resB).toEqual({ task: 'task-b', expr: '0 * * * *', marker: 'B', second: 'v2' })
    // Nothing leaked into outer scope
    expect(Context.get('scheduler_task')).toBeUndefined()
    expect(Context.get('marker')).toBeUndefined()

    // Best-effort heartbeat and observability calls never throw on edge inputs
    await expect(emitScheduleHeartbeat(Date.now())).resolves.toBeUndefined()
    await expect(recordScheduledTaskObservability({
      name: 'edge-obs',
      expression: '*/5 * * * *',
      status: 'failed',
      durationMs: Number.NaN,
      error: new Error('obs-err'),
    })).resolves.toBeUndefined()
    await expect(recordScheduledTaskObservability({
      name: 'edge-obs-neg',
      status: 'ok',
      durationMs: -50,
    })).resolves.toBeUndefined()
  })
})
