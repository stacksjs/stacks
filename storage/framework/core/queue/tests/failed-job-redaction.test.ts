import { afterEach, describe, expect, it } from 'bun:test'
import { Exceptions } from '@stacksjs/error-handling/exceptions'
import { registerErrorReporter } from '@stacksjs/error-handling/reporters'
import { report, setScrubbing } from '@stacksjs/logging'
import { redactJobException } from '../src/worker'

const detachCallbacks: Array<() => void> = []

afterEach(() => {
  setScrubbing(true)
  Exceptions.reset()
  while (detachCallbacks.length > 0) {
    detachCallbacks.pop()?.()
  }
})

describe('queue failed_jobs exception redaction and Exceptions integration', () => {
  it('redacts inline Bearer tokens, DSN credentials, and sensitive query parameters before persisting to failed_jobs', () => {
    const error = new Error(
      'Webhook failed: Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig '
      + 'connecting to postgres://admin:s3cr3tpass@db.internal:5432/prod '
      + 'callback=https://hooks.example.test/cb?api_key=sk_live_secret123&mode=live',
    )
    const redacted = redactJobException(error)

    expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiJ9.payload.sig')
    expect(redacted).not.toContain('s3cr3tpass')
    expect(redacted).not.toContain('sk_live_secret123')
    expect(redacted).toContain('[REDACTED]')
    expect(redacted).toContain('Webhook failed:')
    expect(redacted).toContain('mode=live')
  })

  it('respects setScrubbing(false) when scrubbing is explicitly disabled', () => {
    setScrubbing(false)
    const error = new Error('Authorization: Bearer raw-token-allowed-in-dev')
    expect(redactJobException(error)).toContain('raw-token-allowed-in-dev')
  })

  it('honors Exceptions.dontReport() and Exceptions.context() when reporting failed jobs', () => {
    class ExpectedJobAbort extends Error {}

    const received: Array<{ message: string, context?: Record<string, unknown> }> = []
    detachCallbacks.push(registerErrorReporter({
      name: 'queue-test-reporter',
      report(event) {
        received.push({
          message: event.error.message,
          context: event.context as Record<string, unknown> | undefined,
        })
      },
    }))

    Exceptions.dontReport(ExpectedJobAbort)
    Exceptions.context(() => ({ service: 'worker-pool' }))

    report(new ExpectedJobAbort('suppressed job abort'), {
      label: '[Queue] SyncJob failed',
      reportClientErrors: true,
      context: { job: 'SyncJob', queue: 'default' },
    })
    expect(received).toHaveLength(0)

    report(new Error('unexpected db failure'), {
      label: '[Queue] BillingJob failed',
      reportClientErrors: true,
      context: { job: 'BillingJob', queue: 'billing' },
    })
    expect(received).toHaveLength(1)
    expect(received[0]?.message).toBe('unexpected db failure')
    expect(received[0]?.context).toMatchObject({
      job: 'BillingJob',
      queue: 'billing',
      service: 'worker-pool',
    })
  })
})
