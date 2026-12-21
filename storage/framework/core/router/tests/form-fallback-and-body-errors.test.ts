import { afterEach, describe, expect, it } from 'bun:test'
import { config, openFormFlash, overridesReady } from '@stacksjs/config'
import { refuse } from '../src/refuse'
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

describe('form-flash Referer fallback, refuse() Problem Details, and aborted body stream guard', () => {
  const savedAppKey = (config.app as { key?: string }).key

  afterEach(() => {
    ;(config.app as { key?: string }).key = savedAppKey
  })

  it('falls back to hidden _from local path when Referer is stripped (Referrer-Policy: no-referrer)', async () => {
    await overridesReady
    ;(config.app as { key?: string }).key = 'test-signing-key-32-chars-minimum'
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    router.post('/profile', {
      handle: () => refuse('Display name is already taken.', { field: 'name' }),
    })

    const res = await router.handleRequest(new Request('http://localhost/profile', {
      method: 'POST',
      headers: {
        'Accept': 'text/html',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Sec-Fetch-Site': 'same-origin',
      },
      body: '_from=%2Fsettings%2Fprofile&name=Ada',
    }))

    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/settings/profile')
    const sealed = extractCookieValue(res.headers.get('set-cookie'), 'stacks_form_flash')
    const opened = openFormFlash(sealed, 'test-signing-key-32-chars-minimum', '/settings/profile')
    expect(opened?.errors).toEqual({ name: ['Display name is already taken.'] })
    expect(opened?.old).toMatchObject({ name: 'Ada' })
  })

  it('rejects external or protocol-relative _from values and adds security headers to fallback HTML', async () => {
    ;(config.app as { key?: string }).key = 'test-signing-key-32-chars-minimum'
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    router.post('/profile-evil', {
      handle: () => refuse('Invalid input.'),
    })

    const res = await router.handleRequest(new Request('http://localhost/profile-evil', {
      method: 'POST',
      headers: {
        'Accept': 'text/html',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: '_from=https%3A%2F%2Fevil.example%2Fphish&name=Ada',
    }))

    expect(res.status).toBe(422)
    expect(res.headers.get('location')).toBeNull()
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN')
    expect(res.headers.get('cache-control')).toBe('private, no-store')
  })

  it('negotiates refuse() as RFC 9457 application/problem+json when accepted and adds Cache-Control', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    router.post('/orders/pay', {
      handle: () => refuse('Your cart is empty.', { status: 400 }),
    })

    const jsonRes = await router.handleRequest(new Request('http://localhost/orders/pay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: '{}',
    }))
    expect(jsonRes.status).toBe(400)
    expect(jsonRes.headers.get('cache-control')).toBe('private, no-store')
    expect(await jsonRes.json()).toMatchObject({ error: 'Your cart is empty.' })

    const problemRes = await router.handleRequest(new Request('http://localhost/orders/pay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/problem+json' },
      body: '{}',
    }))
    expect(problemRes.status).toBe(400)
    expect(problemRes.headers.get('content-type')).toContain('application/problem+json')
    expect(problemRes.headers.get('cache-control')).toBe('private, no-store')
    const problem = await problemRes.json()
    expect(problem.detail).toBe('Your cart is empty.')
    expect(problem.status).toBe(400)
    expect(problem.instance).toBe('/orders/pay')
  })

  it('does not invoke the handler with an empty body when the client aborts the body stream mid-read', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    let called = false
    router.post('/aborted-upload', () => {
      called = true
      return { ok: true }
    })

    const controller = new AbortController()
    const stream = new ReadableStream({
      pull() {
        controller.abort()
        return Promise.reject(new DOMException('Aborted', 'AbortError'))
      },
    })
    const req = new Request('http://localhost/aborted-upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: stream,
      signal: controller.signal,
    })

    const res = await router.handleRequest(req)
    expect(res.status).toBe(499)
    expect(called).toBe(false)
  })
})
