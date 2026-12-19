import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Schedule } from '../src/schedule'

// A missed slot is a run like any other: it goes through the guards a live
// tick goes through. runMissed() used to call the task directly, so a paused
// task caught up on boot, a between() window was ignored, and a slot ran
// while the same task was already running under withoutOverlapping().

const NOW = new Date('2026-06-15T10:05:30Z').getTime()
const realNow = Date.now.bind(Date)
const internals = Schedule as unknown as { lockDir: string, stateFile: string, activeLocks: Map<string, unknown> }
const saved = { lockDir: internals.lockDir, stateFile: internals.stateFile }
let directory = ''

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'stacks-run-missed-'))
  internals.lockDir = join(directory, 'locks')
  internals.stateFile = join(directory, 'scheduler-state.json')
})
afterEach(() => { Date.now = realNow })
afterAll(() => {
  internals.lockDir = saved.lockDir
  internals.stateFile = saved.stateFile
  rmSync(directory, { recursive: true, force: true })
})

function everyMinute(name: string, task: () => void): Schedule {
  const schedule = new Schedule(task).withName(name)
  ;(schedule as unknown as { cronPattern: string }).cronPattern = '* * * * *'
  return schedule
}

describe('runMissed() keeps the live guards', () => {
  test('a paused task runs no missed slots', async () => {
    Date.now = () => NOW
    let calls = 0
    const schedule = everyMinute('paused-report', () => { calls++ })
    Schedule.setEnabled('paused-report', false)
    expect(await schedule.runMissed({ since: NOW - 5 * 60_000 })).toBe(0)
    expect(calls).toBe(0)
    Schedule.setEnabled('paused-report', true)
  })

  test('only slots inside the between() window run', async () => {
    Date.now = () => NOW
    const slots: number[] = []
    const schedule = everyMinute('campaign', () => { slots.push(Date.now()) })
      .between(new Date('2026-06-15T10:03:00Z'), new Date('2026-06-15T10:04:00Z'))
    expect(await schedule.runMissed({ since: NOW - 5 * 60_000 })).toBe(2)
    expect(slots).toHaveLength(2)
  })

  test('a slot does not run while the task already holds its overlap lock', async () => {
    Date.now = () => NOW
    let calls = 0
    const schedule = everyMinute('nightly-sync', () => { calls++ }).withoutOverlapping()
    internals.activeLocks.set('nightly-sync', { release: async () => {} })
    try {
      expect(await schedule.runMissed({ since: NOW - 3 * 60_000 })).toBe(0)
      expect(calls).toBe(0)
    }
    finally {
      internals.activeLocks.delete('nightly-sync')
    }
    expect(await schedule.runMissed({ since: NOW - 3 * 60_000 })).toBe(3)
    expect(calls).toBe(3)
  })
})

test('replayed slots obey async predicates and the same run budget as live jobs', async () => {
  Date.now = () => NOW
  let checks = 0
  let calls = 0
  const schedule = everyMinute('filtered-replay', () => { calls++ })
    .when(async () => ++checks > 1)
    .withMaxRuns(1)
  expect(await schedule.runMissed({ since: NOW - 3 * 60_000 })).toBe(1)
  expect(checks).toBe(2)
  await Schedule.runNow('filtered-replay')
  expect(calls).toBe(1)
})

test('replay refuses invalid caps and honors a zero budget', async () => {
  Date.now = () => NOW
  const schedule = everyMinute('capped-replay', () => {})
  const since = NOW - 3 * 60_000
  expect(await schedule.runMissed({ since, max: 0 })).toBe(0)
  for (const max of [-1, 0.5, Number.NaN, Infinity])
    await expect(schedule.runMissed({ since, max })).rejects.toThrow('max')
  await expect(schedule.runMissed({ since: new Date(Number.NaN) })).rejects.toThrow('since')
})

test('replay does not scan years of excluded slots for a future window', async () => {
  Date.now = () => NOW
  const schedule = everyMinute('future-campaign', () => {})
    .between(new Date(NOW + 60_000), new Date(NOW + 120_000))
  const started = performance.now()
  expect(await schedule.runMissed({ since: NOW - 365 * 86_400_000 })).toBe(0)
  expect(performance.now() - started).toBeLessThan(1000)
})

test('a locked-out attempt runs no before hooks and leaves no phantom running record', async () => {
  const name = 'busy-campaign'
  everyMinute('history-barrier', () => {})
  let starts = 0
  everyMinute(name, () => {}).before(() => { starts++ }).withoutOverlapping()
  await Promise.resolve()
  const previous = Schedule.lastRuns()[name]
  internals.activeLocks.set(name, { release: async () => {} })
  try {
    await Schedule.runNow(name)
    // A completed run flushes earlier writes to the shared history.
    await Schedule.runNow('history-barrier')
    expect(starts).toBe(0)
    expect(Schedule.lastRuns()[name]).toEqual(previous)
  }
  finally {
    internals.activeLocks.delete(name)
  }
})

test('deduplicated timers keep replay predicates, callbacks and context on their owner', async () => {
  Date.now = () => NOW
  const calls: string[] = []
  const first = new Schedule(() => { calls.push('first') }).withName('report-a')
  first.everyMinute()
  let enabled = false
  const second = new Schedule<string>((context) => { calls.push(context ?? 'missing') })
    .withName('reporta').withContext('second').when(() => enabled)
  second.everyMinute()
  const since = NOW - 60_000
  expect(await second.runMissed({ since })).toBe(0)
  enabled = true
  expect(await second.runMissed({ since })).toBe(1)
  expect(calls).toEqual(['second'])
})
