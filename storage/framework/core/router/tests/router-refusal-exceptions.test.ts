import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Exceptions } from '@stacksjs/error-handling'
import { Exceptions as SourceExceptions, initializeExceptions } from '../../error-handling/src/exceptions'
import { createStacksRouter } from '../src/stacks-router'

/**
 * Router refusals (405 Method Not Allowed, 404 Not Found, and 413 Payload Too
 * Large from `.maxBodySize()`) flow through `Exceptions.renderable()` and
 * `app/Exceptions.ts` is loaded at boot (stacksjs/stacks#3650).
 */

afterEach(() => {
  Exceptions.reset()
  SourceExceptions.reset()
})

describe('router refusals through Exceptions.renderable (stacksjs/stacks#3650)', () => {
  it('leaves 404, 405 and 413 responses unchanged when no renderable is registered', async () => {
    const router = createStacksRouter()
    router.get('/v1/suggest', () => Response.json({ ok: true }))
    router.post('/v1/verify', () => Response.json({ ok: true })).maxBodySize(16)

    const notFound = await router.handleRequest(new Request('http://localhost/v1/does-not-exist'))
    expect(notFound.status).toBe(404)
    expect(notFound.headers.get('content-type')).not.toContain('application/problem+json')

    const methodNotAllowed = await router.handleRequest(new Request('http://localhost/v1/suggest', { method: 'POST' }))
    expect(methodNotAllowed.status).toBe(405)
    expect(methodNotAllowed.headers.get('content-type')).not.toContain('application/problem+json')

    const tooLarge = await router.handleRequest(new Request('http://localhost/v1/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ q: 'a'.repeat(128) }),
    }))
    expect(tooLarge.status).toBe(413)
    expect(tooLarge.headers.get('content-type')).not.toContain('application/problem+json')
  })

  it('renders 405 (with Allow), 404 under a prefix, and 413 from .maxBodySize() in an app error format', async () => {
    const router = createStacksRouter()
    router.get('/v1/suggest', () => Response.json({ ok: true }))
    router.post('/v1/verify', () => Response.json({ ok: true })).maxBodySize(16)
    router.get('/v1/custom-404', () => Response.json({ custom: 'missing item' }, { status: 404 }))

    Exceptions.renderable((error, request) => {
      if (!request || !new URL(request.url).pathname.startsWith('/v1/'))
        return undefined
      const err = error as Error & { status?: number, allowed?: string[] }
      const status = err.status ?? 500
      return new Response(JSON.stringify({
        type: `https://api.example.test/problems/${status}`,
        title: error.name,
        status,
        detail: error.message,
        ...(err.allowed ? { allowed: err.allowed } : {}),
      }), {
        status,
        headers: { 'Content-Type': 'application/problem+json' },
      })
    })

    // 405 on registered path with another method sets Allow and uses problem+json.
    const res405 = await router.handleRequest(new Request('http://localhost/v1/suggest', { method: 'POST' }))
    expect(res405.status).toBe(405)
    expect(res405.headers.get('content-type')).toContain('application/problem+json')
    expect(res405.headers.get('allow')).toContain('GET')
    const body405 = await res405.json() as { status: number, allowed?: string[] }
    expect(body405.status).toBe(405)
    expect(body405.allowed).toContain('GET')

    // 404 on unmatched path under /v1 uses problem+json.
    const res404 = await router.handleRequest(new Request('http://localhost/v1/unknown'))
    expect(res404.status).toBe(404)
    expect(res404.headers.get('content-type')).toContain('application/problem+json')
    const body404 = await res404.json() as { status: number }
    expect(body404.status).toBe(404)

    // An action's own explicit 404 stays untouched.
    const custom404 = await router.handleRequest(new Request('http://localhost/v1/custom-404'))
    expect(custom404.status).toBe(404)
    expect(await custom404.json()).toMatchObject({ custom: 'missing item' })

    // 404 outside /v1 is ignored by the renderer (returns undefined) and stays default.
    const other404 = await router.handleRequest(new Request('http://localhost/other/unknown'))
    expect(other404.status).toBe(404)
    expect(other404.headers.get('content-type')).not.toContain('application/problem+json')

    // 413 from .maxBodySize() uses problem+json.
    const res413 = await router.handleRequest(new Request('http://localhost/v1/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ q: 'a'.repeat(128) }),
    }))
    expect(res413.status).toBe(413)
    expect(res413.headers.get('content-type')).toContain('application/problem+json')
    const body413 = await res413.json() as { status: number }
    expect(body413.status).toBe(413)
  })

  it('initializeExceptions loads optional app/Exceptions.ts once and invokes its default registrar', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-exceptions-boot-'))
    try {
      // Missing file is a clean no-op.
      expect(await initializeExceptions({ base: dir })).toBe(false)

      mkdirSync(join(dir, 'app'), { recursive: true })
      writeFileSync(
        join(dir, 'app/Exceptions.ts'),
        `export default function register(exceptions: any) {
  exceptions.renderable((error: Error & { status?: number }) => {
    if (error.status === 418)
      return new Response('teapot', { status: 418 })
    return undefined
  })
}
`,
      )

      expect(await initializeExceptions({ base: dir })).toBe(true)
      expect(SourceExceptions.hasRenderables()).toBe(true)
      // Second call is idempotent.
      expect(await initializeExceptions({ base: dir })).toBe(true)

      const rendered = await SourceExceptions.renderWithRenderables(Object.assign(new Error('short'), { status: 418 }))
      expect(rendered?.status).toBe(418)
      expect(await rendered?.text()).toBe('teapot')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
