import type { ErrorReport } from '@stacksjs/types'
import { afterEach, describe, expect, it } from 'bun:test'
import { Exceptions } from '@stacksjs/error-handling/exceptions'
import { HttpError } from '@stacksjs/error-handling/http-error'
import { registerErrorReporter, reporters } from '@stacksjs/error-handling/reporters'
import { log, report } from '../src/index'

class ExpectedDomainError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ExpectedDomainError'
  }
}

class MappableDomainError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MappableDomainError'
  }
}

describe('logging report() respects declarative Exceptions rules', () => {
  const realError = log.error
  const realDebug = log.debug
  const detach: Array<() => void> = []

  function restoreReporters() {
    while (detach.length > 0)
      detach.pop()?.()
  }

  afterEach(() => {
    log.error = realError
    log.debug = realDebug
    Exceptions.reset()
    restoreReporters()
  })

  function captureLogsAndEvents() {
    const logs: Array<{ level: 'error' | 'debug', args: unknown[] }> = []
    const events: ErrorReport[] = []
    log.error = (async (...args: unknown[]) => { logs.push({ level: 'error', args }) }) as typeof log.error
    log.debug = (async (...args: unknown[]) => { logs.push({ level: 'debug', args }) }) as typeof log.debug

    // Silence configured reporters (such as the local database error store) while running unit tests.
    for (const configured of reporters()) {
      const deliver = configured.report
      configured.report = () => {}
      detach.push(() => { configured.report = deliver })
    }
    detach.push(registerErrorReporter({
      name: 'test-sink',
      report(event) { events.push(event) },
    }))
    return { logs, events }
  }

  it('isolates fixture exceptions and restores each configured reporter exactly once', () => {
    const delivered: ErrorReport[] = []
    const unregister = registerErrorReporter({ name: 'existing', report(event) { delivered.push(event) } })
    try {
      const original = reporters()
      const callbacks = original.map(reporter => reporter.report)
      const { events } = captureLogsAndEvents()
      report(new Error('isolated fixture'))
      expect(events).toHaveLength(1)
      expect(delivered).toHaveLength(0)
      restoreReporters()
      expect(reporters()).toEqual(original)
      expect(reporters().map(reporter => reporter.report)).toEqual(callbacks)
    }
    finally {
      restoreReporters()
      unregister()
    }
  })

  it('suppresses errors listed in Exceptions.dontReport() from both error logs and reporters', () => {
    const { logs, events } = captureLogsAndEvents()
    Exceptions.dontReport(ExpectedDomainError)

    report(new ExpectedDomainError('payment declined'), { label: 'POST /charge' })

    expect(events).toHaveLength(0)
    expect(logs).toHaveLength(1)
    expect(logs[0]!.level).toBe('debug')
  })

  it('applies Exceptions.map() before 4xx filtering so mapped 4xx errors do not page error reporters', () => {
    const { logs, events } = captureLogsAndEvents()
    Exceptions.map(MappableDomainError, err => new HttpError(404, err.message))

    report(new MappableDomainError('Order not found'), { label: 'GET /orders/9' })

    expect(events).toHaveLength(0)
    expect(logs).toHaveLength(1)
    expect(logs[0]!.level).toBe('debug')
  })

  it('honors Exceptions.throttle() sampling callbacks', () => {
    const { logs, events } = captureLogsAndEvents()
    Exceptions.throttle(() => false)

    report(new Error('noisy failure'), { label: 'Job:Sync' })

    expect(events).toHaveLength(0)
    expect(logs).toHaveLength(1)
    expect(logs[0]!.level).toBe('debug')
  })

  it('merges Exceptions.context() into captured events and error logs', () => {
    const { logs, events } = captureLogsAndEvents()
    Exceptions.context(() => ({ tenantId: 'tenant-42', secret_token: 'super-secret' }))

    report(new Error('checkout exploded'), { label: 'POST /checkout', context: { orderId: 7 } })

    expect(events).toHaveLength(1)
    expect(events[0]!.context?.tenantId).toBe('tenant-42')
    expect(events[0]!.context?.orderId).toBe(7)
    expect(events[0]!.context?.secret_token).toBe('[REDACTED]')
    const logCtx = logs[0]!.args[2] as Record<string, unknown>
    expect(logCtx.tenantId).toBe('tenant-42')
    expect(logCtx.orderId).toBe(7)
  })

  it('runs Exceptions.reportable() hooks and halts default capture when returning false', () => {
    const { logs, events } = captureLogsAndEvents()
    const custom: string[] = []
    Exceptions.reportable((err) => {
      custom.push(err.message)
      return false
    })

    report(new Error('handled externally'), { label: 'Worker' })

    expect(custom).toEqual(['handled externally'])
    expect(events).toHaveLength(0)
    expect(logs).toHaveLength(1)
    expect(logs[0]!.level).toBe('error')
  })
})
