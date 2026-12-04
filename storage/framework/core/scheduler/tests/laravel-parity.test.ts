import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { ScheduleMailPayload } from '../src'
import {
  isInMaintenanceMode,
  listScheduledTasks,
  runScheduledTaskByName,
  Schedule,
  schedule,
  setMaintenanceModeChecker,
} from '../src'

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

describe('Scheduler Laravel-parity fluent methods & helpers', () => {
  const savedAppEnv = process.env.APP_ENV
  const savedMaintenance = process.env.APP_MAINTENANCE

  beforeEach(async () => {
    await Schedule.gracefulShutdown({ timeoutMs: 1000 })
    setMaintenanceModeChecker(null)
    Schedule.setFetch(null)
    Schedule.setMailer(null)
    delete process.env.APP_MAINTENANCE
  })

  afterEach(async () => {
    await Schedule.gracefulShutdown({ timeoutMs: 1000 })
    setMaintenanceModeChecker(null)
    Schedule.setFetch(null)
    Schedule.setMailer(null)
    if (savedAppEnv === undefined) delete process.env.APP_ENV
    else process.env.APP_ENV = savedAppEnv
    if (savedMaintenance === undefined) delete process.env.APP_MAINTENANCE
    else process.env.APP_MAINTENANCE = savedMaintenance
  })

  // ===========================================================================
  // 1. Named sub-minute helpers
  // ===========================================================================
  describe('Named sub-minute cadence helpers', () => {
    test('everyTwoSeconds / everyFiveSeconds / everyTenSeconds / everyFifteenSeconds / everyTwentySeconds / everyThirtySeconds', async () => {
      // eslint-disable-next-line pickier/no-unused-vars
      const cases: Array<[string, (s: Schedule) => unknown, string, string]> = [
        ['s2', s => s.everyTwoSeconds(), '@every_2_seconds', 'every 2s'],
        ['s5', s => s.everyFiveSeconds(), '@every_5_seconds', 'every 5s'],
        ['s10', s => s.everyTenSeconds(), '@every_10_seconds', 'every 10s'],
        ['s15', s => s.everyFifteenSeconds(), '@every_15_seconds', 'every 15s'],
        ['s20', s => s.everyTwentySeconds(), '@every_20_seconds', 'every 20s'],
        ['s30', s => s.everyThirtySeconds(), '@every_30_seconds', 'every 30s'],
      ]

      for (const [name, apply, expectedPattern, expectedListed] of cases) {
        const inst = new Schedule(() => {})
        inst.withName(name)
        apply(inst)
        expect(inst.pattern).toBe(expectedPattern)
        await flushMicrotasks()
        const listed = listScheduledTasks().find(t => t.name === name)
        expect(listed?.pattern).toBe(expectedListed)
      }
    })
  })

  // ===========================================================================
  // 2. Conditional filters: .when(), .skip(), .environments()
  // ===========================================================================
  describe('Conditional filters (.when, .skip, .environments)', () => {
    test('.when() supports sync/async predicates and combines multiple with logical AND', async () => {
      let runs = 0
      let gateA = true
      let gateB = false

      new Schedule(() => { runs++ })
        .withName('when-task')
        .daily()
        .when(() => gateA)
        .when(async () => gateB)

      await flushMicrotasks()

      await Schedule.runNow('when-task')
      expect(runs).toBe(0)

      gateB = true
      await Schedule.runNow('when-task')
      expect(runs).toBe(1)

      gateA = false
      await Schedule.runNow('when-task')
      expect(runs).toBe(1)
    })

    test('.skip() skips execution when any predicate returns truthy', async () => {
      let runs = 0
      let shouldSkip = true

      new Schedule(() => { runs++ })
        .withName('skip-task')
        .daily()
        .skip(false)
        .skip(async () => shouldSkip)

      await flushMicrotasks()

      await Schedule.runNow('skip-task')
      expect(runs).toBe(0)

      shouldSkip = false
      await Schedule.runNow('skip-task')
      expect(runs).toBe(1)
    })

    test('.environments() restricts execution to specified APP_ENV values', async () => {
      let runs = 0

      new Schedule(() => { runs++ })
        .withName('prod-only-task')
        .daily()
        .environments('production', ['staging'])

      await flushMicrotasks()

      process.env.APP_ENV = 'development'
      await Schedule.runNow('prod-only-task')
      expect(runs).toBe(0)

      process.env.APP_ENV = 'staging'
      await Schedule.runNow('prod-only-task')
      expect(runs).toBe(1)

      process.env.APP_ENV = 'production'
      await Schedule.runNow('prod-only-task')
      expect(runs).toBe(2)

      const listed = listScheduledTasks().find(t => t.name === 'prod-only-task')
      expect(listed?.environments).toEqual(['production', 'staging'])
    })
  })

  // ===========================================================================
  // 3. Maintenance mode & .evenInMaintenanceMode()
  // ===========================================================================
  describe('Maintenance mode', () => {
    test('skips tasks by default during maintenance mode unless .evenInMaintenanceMode() is set', async () => {
      let normalRuns = 0
      let maintenanceRuns = 0

      new Schedule(() => { normalRuns++ })
        .withName('normal-task')
        .daily()

      new Schedule(() => { maintenanceRuns++ })
        .withName('maintenance-safe-task')
        .daily()
        .evenInMaintenanceMode()

      await flushMicrotasks()

      setMaintenanceModeChecker(() => true)
      expect(await isInMaintenanceMode()).toBe(true)

      await Schedule.runNow('normal-task')
      await Schedule.runNow('maintenance-safe-task')
      expect(normalRuns).toBe(0)
      expect(maintenanceRuns).toBe(1)

      setMaintenanceModeChecker(() => false)
      expect(await isInMaintenanceMode()).toBe(false)

      await Schedule.runNow('normal-task')
      expect(normalRuns).toBe(1)
    })
  })

  // ===========================================================================
  // 4. Lifecycle hooks: .before(), .after(), .onSuccess(), .onFailure()
  // ===========================================================================
  describe('Lifecycle hooks (.before, .after, .onSuccess, .onFailure)', () => {
    test('fires before -> task -> onSuccess -> after in order on success', async () => {
      const trace: string[] = []

      new Schedule(async () => {
        trace.push('body')
        return 'task-result-text'
      })
        .withName('hook-success')
        .daily()
        .before(async () => { trace.push('before') })
        .onSuccess(async (out) => { trace.push(`onSuccess:${out}`) })
        .onFailure(async () => { trace.push('onFailure') })
        .after(async (out) => { trace.push(`after:${out}`) })

      await flushMicrotasks()
      await Schedule.runNow('hook-success')

      expect(trace).toEqual([
        'before',
        'body',
        'onSuccess:task-result-text',
        'after:task-result-text',
      ])
    })

    test('fires before -> task(throws) -> onFailure -> after on failure without onSuccess', async () => {
      const trace: string[] = []

      new Schedule(async () => {
        trace.push('body')
        throw new Error('disk full')
      })
        .withName('hook-failure')
        .daily()
        .before(() => { trace.push('before') })
        .onSuccess(() => { trace.push('onSuccess') })
        .onFailure((err) => { trace.push(`onFailure:${err.message}`) })
        .after(() => { trace.push('after') })
        .withErrorHandler(() => {})

      await flushMicrotasks()
      await expect(Schedule.runNow('hook-failure')).rejects.toThrow('disk full')

      expect(trace).toEqual([
        'before',
        'body',
        'onFailure:disk full',
        'after',
      ])
    })
  })

  // ===========================================================================
  // 5. HTTP Ping hooks
  // ===========================================================================
  describe('HTTP ping hooks', () => {
    test('fires pingBefore, pingBeforeIf, pingOnSuccess, thenPing, thenPingIf in order', async () => {
      const pinged: string[] = []
      Schedule.setFetch((async (url: string | URL | Request) => {
        pinged.push(String(url))
        return new Response('ok', { status: 200 })
      }) as typeof fetch)

      new Schedule(async () => {
        pinged.push('TASK_BODY')
      })
        .withName('ping-success-task')
        .daily()
        .pingBefore('https://hc.example/start')
        .pingBeforeIf(true, 'https://hc.example/start-if-true')
        .pingBeforeIf(false, 'https://hc.example/start-if-false')
        .pingOnSuccess('https://hc.example/ok')
        .pingOnFailure('https://hc.example/fail')
        .thenPing('https://hc.example/after')
        .thenPingIf(async () => true, 'https://hc.example/after-if-true')
        .thenPingIf(async () => false, 'https://hc.example/after-if-false')

      await flushMicrotasks()
      await Schedule.runNow('ping-success-task')

      expect(pinged).toEqual([
        'https://hc.example/start',
        'https://hc.example/start-if-true',
        'TASK_BODY',
        'https://hc.example/ok',
        'https://hc.example/after',
        'https://hc.example/after-if-true',
      ])
    })

    test('fires pingOnFailure and stays non-throwing when fetch rejects', async () => {
      const pinged: string[] = []
      Schedule.setFetch((async (url: string | URL | Request) => {
        pinged.push(String(url))
        throw new Error('network unreachable')
      }) as typeof fetch)

      let bodyRan = false
      new Schedule(async () => {
        bodyRan = true
        throw new Error('job crashed')
      })
        .withName('ping-fail-task')
        .daily()
        .pingBefore('https://hc.example/before')
        .pingOnFailure('https://hc.example/fail')
        .thenPing('https://hc.example/after')
        .withErrorHandler(() => {})

      await flushMicrotasks()
      // Original task error still surfaces (NOT the ping fetch error)
      await expect(Schedule.runNow('ping-fail-task')).rejects.toThrow('job crashed')
      expect(bodyRan).toBe(true)
      expect(pinged).toEqual([
        'https://hc.example/before',
        'https://hc.example/fail',
        'https://hc.example/after',
      ])
    })
  })

  // ===========================================================================
  // 6. Email output hooks (.emailOutputTo / .emailOutputOnFailure)
  // ===========================================================================
  describe('Email output hooks', () => {
    test('emailOutputTo emails captured stdout from schedule.command()', async () => {
      const sent: ScheduleMailPayload[] = []
      Schedule.setMailer((payload) => { sent.push(payload) })

      schedule.command('echo "backup complete"')
        .withName('cmd-email-ok')
        .daily()
        .emailOutputTo(['ops@example.com', 'admin@example.com'])

      await flushMicrotasks()
      await Schedule.runNow('cmd-email-ok')

      expect(sent).toHaveLength(1)
      expect(sent[0]!.to).toEqual(['ops@example.com', 'admin@example.com'])
      expect(sent[0]!.failed).toBe(false)
      expect(sent[0]!.text).toContain('backup complete')
    })

    test('emailOutputOnFailure emails only on failure and includes captured stderr/output', async () => {
      const sent: ScheduleMailPayload[] = []
      Schedule.setMailer((payload) => { sent.push(payload) })

      schedule.command('echo "all good"')
        .withName('cmd-fail-only-ok')
        .daily()
        .emailOutputOnFailure('alerts@example.com')

      schedule.command('echo "fatal detail" >&2 && exit 1')
        .withName('cmd-fail-only-boom')
        .daily()
        .emailOutputOnFailure('alerts@example.com')
        .withErrorHandler(() => {})

      await flushMicrotasks()

      await Schedule.runNow('cmd-fail-only-ok')
      expect(sent).toHaveLength(0)

      await expect(Schedule.runNow('cmd-fail-only-boom')).rejects.toThrow('exited with code 1')
      expect(sent).toHaveLength(1)
      expect(sent[0]!.to).toEqual(['alerts@example.com'])
      expect(sent[0]!.failed).toBe(true)
      expect(sent[0]!.text).toContain('fatal detail')
    })
  })

  // ===========================================================================
  // 7. listScheduledTasks() & runScheduledTaskByName()
  // ===========================================================================
  describe('listScheduledTasks() & runScheduledTaskByName()', () => {
    test('lists tasks and runs a task by exact or case-insensitive name', async () => {
      let ran = 0
      new Schedule(async () => {
        ran++
        return 'ok-output'
      })
        .withName('DailyDigest')
        .dailyAt('08:00')

      new Schedule(() => {})
        .withName('SkippedTask')
        .hourly()
        .skip(true)

      await flushMicrotasks()

      const tasks = listScheduledTasks()
      expect(tasks.map(t => t.name)).toContain('DailyDigest')
      expect(tasks.map(t => t.name)).toContain('SkippedTask')

      const res = await runScheduledTaskByName('dailydigest')
      expect(ran).toBe(1)
      expect(res.name).toBe('DailyDigest')
      expect(res.status).toBe('success')
      expect(res.output).toBe('ok-output')
      expect(res.durationMs).toBeGreaterThanOrEqual(0)

      const skipRes = await runScheduledTaskByName('SkippedTask')
      expect(skipRes.status).toBe('skipped')

      await expect(runScheduledTaskByName('DoesNotExist')).rejects.toThrow('was not found')
    })
  })
})
