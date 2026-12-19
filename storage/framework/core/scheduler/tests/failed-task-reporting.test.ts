import type { ErrorReport } from '@stacksjs/types'
import { afterEach, describe, expect, it } from 'bun:test'
import { registerErrorReporter } from '@stacksjs/error-handling/reporters'
import { Schedule } from '../src/schedule'

/**
 * A failed scheduled task reaches the error reporters, whether or not it has a
 * `withErrorHandler()` (stacksjs/stacks#3656).
 */

const detach: Array<() => void> = []

function captured(): ErrorReport[] {
  const events: ErrorReport[] = []
  detach.push(registerErrorReporter({ name: 'test', report: event => { events.push(event) } }))
  return events
}

/** Register a task and wait for the deferred `start()` microtask to run. */
async function register(name: string, task: () => unknown, onError?: (error: Error) => void): Promise<void> {
  const schedule = new Schedule(task as () => void)
  if (onError) schedule.withErrorHandler(onError)
  // `yearly()` so no timer fires during the test; `runNow` drives it instead.
  schedule.withName(name).yearly()
  await new Promise(resolve => setTimeout(resolve, 0))
}

afterEach(() => {
  for (const off of detach.splice(0)) off()
})

describe('failed task reporting (stacksjs/stacks#3656)', () => {
  it('reports a failed task that has no error handler', async () => {
    const events = captured()
    await register('ReportedTaskPlain', () => { throw new Error('task boom') })

    await expect(Schedule.runNow('ReportedTaskPlain')).rejects.toThrow('task boom')

    expect(events).toHaveLength(1)
    expect(events[0].error.message).toBe('task boom')
    expect(events[0].context).toMatchObject({
      task: 'ReportedTaskPlain',
      label: '[scheduler] task ReportedTaskPlain failed',
    })
  })

  it('reports and still runs withErrorHandler', async () => {
    const events = captured()
    const handled: string[] = []
    await register('ReportedTaskHandled', () => { throw new Error('handled boom') }, error => handled.push(error.message))

    await expect(Schedule.runNow('ReportedTaskHandled')).rejects.toThrow('handled boom')

    expect(handled).toEqual(['handled boom'])
    expect(events).toHaveLength(1)
  })

  it('reports nothing for a task that succeeds', async () => {
    const events = captured()
    await register('ReportedTaskOk', () => 'fine')
    await Schedule.runNow('ReportedTaskOk')
    expect(events).toHaveLength(0)
  })
})

it('does not repeat after hooks when one of them throws', async () => {
  const calls: string[] = []
  new Schedule(() => 'ok').withName('after-failure').yearly()
    .after(() => { calls.push('first') })
    .after(() => { calls.push('failed'); throw new Error('after failed') })
    .after(() => { calls.push('last') })
  await Promise.resolve()
  await expect(Schedule.runNow('after-failure')).rejects.toThrow('after failed')
  expect(calls).toEqual(['first', 'failed', 'last'])
})

it('reports failures in async task predicates once', async () => {
  const events = captured()
  const handled: string[] = []
  new Schedule(() => {}).withName('predicate-failure').yearly()
    .when(async () => { throw new Error('filter failed') })
    .withErrorHandler(error => handled.push(error.message))
  await Promise.resolve()
  await expect(Schedule.runNow('predicate-failure')).rejects.toThrow('filter failed')
  expect(handled).toEqual(['filter failed'])
  expect(events).toHaveLength(1)
})

it('waits for async error handlers and preserves the original rejection', async () => {
  const calls: string[] = []
  await register('async-handler', () => { throw new Error('task failed') }, async (error) => {
    await Bun.sleep(20)
    calls.push(error.message)
    throw new Error('handler failed')
  })
  await expect(Schedule.runNow('async-handler')).rejects.toThrow('task failed')
  expect(calls).toEqual(['task failed'])
})
