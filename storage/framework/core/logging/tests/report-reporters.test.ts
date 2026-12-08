import type { ErrorReport } from '@stacksjs/types'
import { afterEach, describe, expect, it } from 'bun:test'
import { registerErrorReporter, reporters } from '@stacksjs/error-handling/reporters'
import { log, report, setScrubbing, withLogContext } from '../src/index'

/**
 * What report() hands the error reporters (stacksjs/stacks#3656): the ambient
 * log context under the caller's, scrubbed like a log line, and 4xx errors only
 * when the caller has no client to blame.
 */

const realError = log.error
const realDebug = log.debug
const detach: Array<() => void> = []

function captured(): ErrorReport[] {
  const events: ErrorReport[] = []
  log.error = (async () => {}) as typeof log.error
  log.debug = (async () => {}) as typeof log.debug
  // The reporters this checkout's config/monitoring.ts attaches are not under
  // test, and they keep working after it: the local error store writes each
  // fixture error to the database later, and a failed write is logged as a
  // failed query into whichever test file is running by then.
  for (const configured of reporters()) {
    const deliver = configured.report
    configured.report = () => {}
    detach.push(() => { configured.report = deliver })
  }
  detach.push(registerErrorReporter({ name: 'test', report: event => { events.push(event) } }))
  return events
}

afterEach(() => {
  for (const off of detach.splice(0)) off()
  log.error = realError
  log.debug = realDebug
  setScrubbing(false)
})

describe('report() and the error reporters (stacksjs/stacks#3656)', () => {
  it('sends the ambient log context, with the explicit context winning', () => {
    const events = captured()
    withLogContext({ trace_id: 'trace-1', tenant: 'acme', job: 'ambient' }, () => {
      report(new Error('boom'), { label: 'POST /orders', context: { job: 'explicit' } })
    })
    expect(events).toHaveLength(1)
    expect(events[0].context).toMatchObject({ trace_id: 'trace-1', tenant: 'acme', job: 'explicit', label: 'POST /orders' })
  })

  it('scrubs the captured context when scrubbing is on', () => {
    const events = captured()
    setScrubbing(true)
    withLogContext({ password: 'hunter2' }, () => {
      report(new Error('boom'), { context: { authorization: 'Bearer abc', orderId: 7 } })
    })
    const context = events[0].context as Record<string, unknown>
    expect(context.password).not.toBe('hunter2')
    expect(context.authorization).not.toBe('Bearer abc')
    expect(context.orderId).toBe(7)
  })

  it('leaves the context as given when scrubbing is off', () => {
    const events = captured()
    report(new Error('boom'), { context: { authorization: 'Bearer abc' } })
    expect((events[0].context as Record<string, unknown>).authorization).toBe('Bearer abc')
  })

  it('does not report a request 4xx', () => {
    const events = captured()
    report({ status: 404, message: 'Not Found' })
    expect(events).toHaveLength(0)
  })

  it('reports a 4xx when the caller has no client', () => {
    const events = captured()
    report({ status: 404, message: 'upstream said Not Found' }, { reportClientErrors: true, label: '[Queue] Sync failed' })
    expect(events).toHaveLength(1)
    expect(events[0].context).toMatchObject({ status: 404, label: '[Queue] Sync failed' })
  })
})
