import type { ErrorReport } from '@stacksjs/types'
import { afterEach, describe, expect, it } from 'bun:test'
import process from 'node:process'
import { handleError } from '@stacksjs/error-handling/handler'
import { registerErrorReporter, reporters } from '@stacksjs/error-handling/reporters'
import { log, report } from '@stacksjs/logging'
import { EncryptedSessionStore } from '../src/encrypted-session-store'
import { sanitizeData } from '../src/error-handler'
import { createStacksRouter, provideMiddleware } from '../src/stacks-router'

describe('middleware 5xx reporting, sanitizeData DAGs, handleError dedupe, and session decrypt observability', () => {
  const realError = log.error
  const realWarn = log.warn
  const savedAppEnv = process.env.APP_ENV
  const detach: Array<() => void> = []

  afterEach(() => {
    log.error = realError
    log.warn = realWarn
    if (savedAppEnv === undefined)
      delete process.env.APP_ENV
    else
      process.env.APP_ENV = savedAppEnv
    while (detach.length > 0)
      detach.pop()?.()
  })

  function captureEvents() {
    const events: ErrorReport[] = []
    log.error = (async () => {}) as typeof log.error
    for (const configured of reporters()) {
      const original = configured
      detach.push(() => registerErrorReporter(original))
      registerErrorReporter({ name: original.name, report() {} })
    }
    detach.push(registerErrorReporter({
      name: 'batch5-sink',
      report(event) { events.push(event) },
    }))
    return events
  }

  it('preserves shared DAG object references in sanitizeData while still breaking real cycles and scrubbing secrets', () => {
    const sharedAddress = { city: 'Austin', note: 'auth Bearer super-secret-jwt-123' }
    const payload: Record<string, unknown> = {
      billing: sharedAddress,
      shipping: sharedAddress,
      otp_code: '123456',
      totpSecret: 'JBSWY3DPEHPK3PXP',
      recovery_codes: ['a', 'b'],
    }
    const sanitized = sanitizeData(payload) as Record<string, any>
    expect(sanitized.billing).toEqual({ city: 'Austin', note: 'auth Bearer ********' })
    expect(sanitized.shipping).toEqual({ city: 'Austin', note: 'auth Bearer ********' })
    expect(sanitized.otp_code).toBe('********')
    expect(sanitized.totpSecret).toBe('********')
    expect(sanitized.recovery_codes).toBe('********')

    const cyclic: Record<string, unknown> = { name: 'root' }
    cyclic.self = cyclic
    const sanitizedCyclic = sanitizeData(cyclic) as Record<string, unknown>
    expect(sanitizedCyclic.self).toBe('[Circular]')
  })

  it('deduplicates captureError when an Error reported via report() is also passed to handleError()', () => {
    const events = captureEvents()
    const original = new Error('downstream outage')

    report(original, { label: 'POST /charge' })
    handleError('Charge failed', original, { silent: true })

    expect(events).toHaveLength(1)
  })

  it('reports middleware 5xx HttpErrors (such as 504) through Exceptions and error reporters', async () => {
    process.env.APP_ENV = 'production'
    const events = captureEvents()
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    provideMiddleware({
      SlowGatewayMiddleware: async () => ({
        default: {
          handle() {
            throw Object.assign(new Error('Upstream timed out'), { status: 504 })
          },
        },
      }),
    })
    router.get('/mw-504', () => ({ ok: true })).middleware('SlowGatewayMiddleware')

    const res = await router.handleRequest(new Request('http://localhost/mw-504', {
      headers: { Accept: 'application/json' },
    }))
    await new Promise(resolve => setTimeout(resolve, 25))

    expect(res.status).toBe(504)
    expect(events).toHaveLength(1)
    expect(events[0]!.error.message).toBe('Upstream timed out')
  })

  it('warns once when EncryptedSessionStore fails to decrypt a corrupted or wrong-key session envelope', async () => {
    const warnings: unknown[][] = []
    log.warn = (async (...args: unknown[]) => { warnings.push(args) }) as typeof log.warn

    const store = new EncryptedSessionStore(
      {
        async get() {
          return { _enc: true, id: 'sid-1', data: 'not-valid-ciphertext' } as any
        },
        async set() {},
        async destroy() {},
      },
      { appKey: 'test-app-key-at-least-32-chars-ok' },
    )

    expect(await store.get('sid-1')).toBeNull()
    expect(await store.get('sid-1')).toBeNull()
    await new Promise(resolve => setTimeout(resolve, 25))

    expect(warnings).toHaveLength(1)
    expect(String(warnings[0]![0])).toContain('EncryptedSessionStore failed to decrypt')
  })
})
