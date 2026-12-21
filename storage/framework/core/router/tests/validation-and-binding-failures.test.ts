import type { ErrorReport } from '@stacksjs/types'
import { afterEach, describe, expect, it } from 'bun:test'
import process from 'node:process'
import { config, openFormFlash } from '@stacksjs/config'
import { registerErrorReporter, reporters } from '@stacksjs/error-handling/reporters'
import { log } from '@stacksjs/logging'
import { clearRouteModelBindings, defineRouteModelBinding } from '../src/route-model-binding'
import { createStacksRouter } from '../src/stacks-router'

function extractCookieValue(setCookie: string | null, name: string): string | null {
  if (!setCookie)
    return null
  const prefix = `${name}=`
  const idx = setCookie.indexOf(prefix)
  if (idx === -1)
    return null
  const rest = setCookie.slice(idx + prefix.length)
  const semi = rest.indexOf(';')
  return semi === -1 ? rest : rest.slice(0, semi)
}

describe('database outage visibility and validation seams', () => {
  const realError = log.error
  const savedAppEnv = process.env.APP_ENV
  const savedAppKey = (config.app as { key?: string }).key
  const detach: Array<() => void> = []

  afterEach(() => {
    log.error = realError
    if (savedAppEnv === undefined)
      delete process.env.APP_ENV
    else
      process.env.APP_ENV = savedAppEnv
    ;(config.app as { key?: string }).key = savedAppKey
    clearRouteModelBindings()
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
      name: 'batch4-sink',
      report(event) { events.push(event) },
    }))
    return events
  }

  it('reports route-model-binding database outages and responds 503 instead of 404', async () => {
    process.env.APP_ENV = 'production'
    const events = captureEvents()
    defineRouteModelBinding('order', () => {
      throw new Error('SQLITE_BUSY: database is locked')
    })

    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    router.get('/orders/{order}', () => ({ ok: true }))

    const res = await router.handleRequest(new Request('http://localhost/orders/42', {
      headers: { Accept: 'application/json' },
    }))
    await new Promise(resolve => setTimeout(resolve, 25))

    expect(res.status).toBe(503)
    expect(res.headers.get('x-request-id')).toBeTruthy()
    expect(events).toHaveLength(1)
    expect(events[0]!.error.message).toContain('SQLITE_BUSY')
  })

  it('propagates unexpected DB crashes in async action validators as 500 instead of 422', async () => {
    process.env.APP_ENV = 'production'
    const events = captureEvents()

    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    router.post('/signup', {
      validations: {
        email: {
          rule: {
            validate: () => ({ valid: true }),
            validateAsync: async () => {
              throw new Error('ECONNREFUSED postgres:5432')
            },
          } as any,
        },
      },
      handle: () => ({ created: true }),
    })

    const res = await router.handleRequest(new Request('http://localhost/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ email: 'ada@example.com' }),
    }))
    await new Promise(resolve => setTimeout(resolve, 25))

    expect(res.status).toBe(500)
    expect(events).toHaveLength(1)
    expect(events[0]!.error.message).toContain('ECONNREFUSED')
  })

  it('executes async validation rules during Precognition probes', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    let handleCalled = false
    router.post('/register-precog', {
      validations: {
        email: {
          rule: {
            validate: () => ({ valid: true }),
            validateAsync: async (value: unknown) => (
              value === 'taken@example.com'
                ? { valid: false, errors: [{ message: 'has already been taken' }] }
                : { valid: true }
            ),
          } as any,
        },
      },
      handle: () => {
        handleCalled = true
        return { ok: true }
      },
    })

    const takenRes = await router.handleRequest(new Request('http://localhost/register-precog', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Precognition': 'true',
      },
      body: JSON.stringify({ email: 'taken@example.com' }),
    }))
    expect(takenRes.status).toBe(422)
    expect(handleCalled).toBe(false)
    const body = await takenRes.json()
    expect(JSON.stringify(body)).toContain('taken')

    const freeRes = await router.handleRequest(new Request('http://localhost/register-precog', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Precognition': 'true',
      },
      body: JSON.stringify({ email: 'new@example.com' }),
    }))
    expect(freeRes.status).toBe(204)
    expect(freeRes.headers.get('precognition-success')).toBe('true')
    expect(handleCalled).toBe(false)
  })

  it('treats thrown 422 errors carrying top-level errors map identically to request.validate() for JSON and HTML forms', async () => {
    process.env.APP_ENV = 'production'
    ;(config.app as { key?: string }).key = 'test-signing-key-32-chars-minimum'

    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    router.post('/checkout', () => {
      throw Object.assign(new Error('Validation failed'), {
        name: 'ValidationError',
        status: 422,
        errors: { coupon: ['Coupon has expired.'] },
      })
    })

    const apiRes = await router.handleRequest(new Request('http://localhost/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ coupon: 'OLD' }),
    }))
    expect(apiRes.status).toBe(422)
    const apiBody = await apiRes.json()
    expect(apiBody.errors).toEqual({ coupon: ['Coupon has expired.'] })

    const formRes = await router.handleRequest(new Request('http://localhost/checkout', {
      method: 'POST',
      headers: {
        'Accept': 'text/html',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Referer': 'http://localhost/cart',
      },
      body: 'coupon=OLD',
    }))
    expect(formRes.status).toBe(303)
    expect(formRes.headers.get('location')).toBe('/cart')
    const sealed = extractCookieValue(formRes.headers.get('set-cookie'), 'stacks_form_flash')
    const opened = openFormFlash(sealed, 'test-signing-key-32-chars-minimum', '/cart')
    expect(opened?.errors).toEqual({ coupon: ['Coupon has expired.'] })
    expect(opened?.old).toEqual({ coupon: 'OLD' })
  })
})
