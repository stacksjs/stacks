import { afterEach, describe, expect, it } from 'bun:test'
import { cache } from '@stacksjs/cache'
import { Pulse } from '@stacksjs/debugbar'
import { Exceptions, HttpError } from '@stacksjs/error-handling'
import { Feature } from '@stacksjs/feature-flags'
import {
  createStacksRouter,
  defer,
  drainDeferredCallbacks,
  getPendingDeferredCount,
} from '../src'

afterEach(async () => {
  await drainDeferredCallbacks(2000)
  Exceptions.reset()
  Pulse.reset()
  Pulse.configure({ slowRequestMs: 1000, enabled: true })
  Feature.purge()
  Feature.flushCache()
})

describe('Per-request scopes & deferred callback drain', () => {
  it('wraps requests in isolated cache memo and feature cache scopes', async () => {
    Feature.define('beta-ui', () => false)
    await Feature.for({ id: 'vip' }).activate('beta-ui')

    const router = createStacksRouter({ csrf: false })
    let backingReads = 0
    const mockDriver = {
      get: async <T>(key: string): Promise<T | undefined> => {
        backingReads++
        return `val:${key}` as T
      },
      mget: async () => ({}),
      set: async () => true,
      put: async () => true,
      mset: async () => true,
      setForever: async () => true,
      getOrSet: async <T>(_k: string, fn: () => T | Promise<T>) => await fn(),
      remember: async <T>(_k: string, _ttl: number, fn: () => T | Promise<T>) => await fn(),
      rememberForever: async <T>(_k: string, fn: () => T | Promise<T>) => await fn(),
      del: async () => 1,
      delete: async () => 1,
      forget: async () => true,
      has: async () => true,
      missing: async () => false,
      remove: async () => {},
      deleteMany: async () => 0,
      clear: async () => {},
      flush: async () => {},
      keys: async () => [],
      getTtl: async () => undefined,
      ttl: async () => true,
      take: async () => undefined,
      add: async () => true,
      increment: async () => 1,
      decrement: async () => 0,
      getStats: async () => ({ hits: 0, misses: 0, keys: 0, ksize: 0, vsize: 0 }),
      stats: async () => ({ hits: 0, misses: 0, keys: 0, ksize: 0, vsize: 0 }),
      close: async () => {},
      disconnect: async () => {},
    }

    router.get('/scope-check', async () => {
      const m = cache.memo(mockDriver as any)
      const a = await m.get('k1')
      const b = await m.get('k1') // memo hit inside same request
      const f1 = await Feature.for({ id: 'vip' }).active('beta-ui')
      const f2 = await Feature.for({ id: 'vip' }).active('beta-ui') // feature cache hit inside same request
      return { a, b, f1, f2 }
    })

    const r1 = await router.handleRequest(new Request('http://localhost/scope-check'))
    expect(r1.status).toBe(200)
    expect(await r1.json()).toEqual({ a: 'val:k1', b: 'val:k1', f1: true, f2: true })
    expect(backingReads).toBe(1)

    // Flip the stored feature flag between requests; second request gets a fresh per-request scope
    await Feature.for({ id: 'vip' }).deactivate('beta-ui')
    const r2 = await router.handleRequest(new Request('http://localhost/scope-check'))
    expect(r2.status).toBe(200)
    expect(await r2.json()).toEqual({ a: 'val:k1', b: 'val:k1', f1: false, f2: false })
    expect(backingReads).toBe(2)
  })

  it('tracks active post-response defer() callbacks and drains them cleanly', async () => {
    const router = createStacksRouter({ csrf: false })
    let finished = false

    router.get('/defer-test', () => {
      defer(async () => {
        await new Promise(resolve => setTimeout(resolve, 40))
        finished = true
      })
      return { queued: true }
    })

    const res = await router.handleRequest(new Request('http://localhost/defer-test'))
    expect(res.status).toBe(200)
    expect(finished).toBe(false)
    expect(getPendingDeferredCount()).toBeGreaterThanOrEqual(1)

    const drained = await drainDeferredCallbacks(2000)
    expect(drained).toBe(true)
    expect(finished).toBe(true)
    expect(getPendingDeferredCount()).toBe(0)
  })

  it('returns false from drainDeferredCallbacks when timeout expires before callback finishes', async () => {
    const router = createStacksRouter({ csrf: false })
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })

    router.get('/slow-defer', () => {
      defer(async () => {
        await gate
      })
      return { ok: true }
    })

    await router.handleRequest(new Request('http://localhost/slow-defer'))
    expect(getPendingDeferredCount()).toBeGreaterThanOrEqual(1)

    const drainedEarly = await drainDeferredCallbacks(25)
    expect(drainedEarly).toBe(false)
    expect(getPendingDeferredCount()).toBeGreaterThanOrEqual(1)

    release()
    const drainedLater = await drainDeferredCallbacks(2000)
    expect(drainedLater).toBe(true)
    expect(getPendingDeferredCount()).toBe(0)
  })
})

describe('Pulse HTTP request telemetry & declarative Exceptions integration', () => {
  it('records completed HTTP requests into Pulse.recordRequest()', async () => {
    Pulse.configure({ slowRequestMs: 0, enabled: true })
    const router = createStacksRouter({ csrf: false })
    router.get('/pulse-ping', () => ({ pong: true }))

    const res = await router.handleRequest(new Request('http://localhost/pulse-ping'))
    expect(res.status).toBe(200)

    const snap = Pulse.snapshot()
    expect(snap.totals.requests).toBeGreaterThanOrEqual(1)
    const recorded = snap.slowRequests.find(r => r.path === '/pulse-ping')
    expect(recorded).toBeDefined()
    expect(recorded?.method).toBe('GET')
    expect(recorded?.status).toBe(200)
  })

  it('applies Exceptions.map(), Exceptions.renderable(), Exceptions.useProblemDetails(), and Exceptions.dontReport()', async () => {
    class DomainConflictError extends Error {
      constructor(msg: string) {
        super(msg)
        this.name = 'DomainConflictError'
      }
    }
    class CustomHandledError extends Error {
      constructor(msg: string) {
        super(msg)
        this.name = 'CustomHandledError'
      }
    }
    class SilentCrashError extends Error {
      constructor(msg: string) {
        super(msg)
        this.name = 'SilentCrashError'
      }
    }

    Exceptions
      .map(DomainConflictError, err => new HttpError(409, `Mapped: ${err.message}`))
      .renderable((err) => {
        if (err instanceof CustomHandledError)
          return Response.json({ custom: true, detail: err.message }, { status: 422 })
        return undefined
      })
      .dontReport(SilentCrashError)
      .useProblemDetails(true)

    const router = createStacksRouter({ csrf: false })
    router.get('/api/conflict', () => {
      throw new DomainConflictError('duplicate slug')
    })
    router.get('/api/custom', () => {
      throw new CustomHandledError('handled specially')
    })
    router.get('/api/silent', () => {
      throw new SilentCrashError('do not report to pulse')
    })

    const rConflict = await router.handleRequest(new Request('http://localhost/api/conflict', {
      headers: { Accept: 'application/json' },
    }))
    expect(rConflict.status).toBe(409)
    expect(rConflict.headers.get('content-type')).toContain('application/problem+json')
    const conflictBody = await rConflict.json() as Record<string, unknown>
    expect(conflictBody.status).toBe(409)
    expect(conflictBody.detail).toBe('Mapped: duplicate slug')
    expect(conflictBody.instance).toBe('/api/conflict')

    const rCustom = await router.handleRequest(new Request('http://localhost/api/custom', {
      headers: { Accept: 'application/json' },
    }))
    expect(rCustom.status).toBe(422)
    expect(await rCustom.json()).toMatchObject({ custom: true, detail: 'handled specially' })

    const beforeExceptions = Pulse.snapshot().totals.exceptions
    const rSilent = await router.handleRequest(new Request('http://localhost/api/silent', {
      headers: { Accept: 'application/json' },
    }))
    expect(rSilent.status).toBe(500)
    // Wait a tick for async Pulse check
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(Pulse.snapshot().totals.exceptions).toBe(beforeExceptions)
  })

  it('respects custom status on AuthorizationException (denyAsNotFound -> 404, denyWithStatus(418) -> 418)', async () => {
    class AuthorizationException extends Error {
      readonly status: number
      constructor(message: string, status = 403) {
        super(message)
        this.name = 'AuthorizationException'
        this.status = status
      }
    }

    const router = createStacksRouter({ csrf: false })
    router.get('/api/secret', () => {
      throw new AuthorizationException('Not Found', 404)
    })
    router.get('/api/teapot', () => {
      throw new AuthorizationException('I am a teapot', 418)
    })

    const r404 = await router.handleRequest(new Request('http://localhost/api/secret', {
      headers: { Accept: 'application/json' },
    }))
    expect(r404.status).toBe(404)

    const r418 = await router.handleRequest(new Request('http://localhost/api/teapot', {
      headers: { Accept: 'application/json' },
    }))
    expect(r418.status).toBe(418)
  })
})
