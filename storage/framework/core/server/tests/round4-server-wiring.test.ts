import { afterEach, describe, expect, it } from 'bun:test'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { recordQueryExecution, registerPulseQueryBridge } from '@stacksjs/database/slow-query'
import { Pulse } from '@stacksjs/debugbar'
import { createStacksRouter } from '@stacksjs/router'
import {
  ensureUpLivenessRoute,
  installProcessLifecycle,
  registerServerPulseQueryBridge,
} from '../src/lifecycle'

afterEach(() => {
  registerPulseQueryBridge(null)
  Pulse.reset()
  Pulse.configure({ enabled: true, slowQueryMs: 500 })
})

describe('Round 4 server boot & graceful shutdown wiring', () => {
  it('ensureUpLivenessRoute() mounts /up when absent and preserves user-defined /up routes', async () => {
    const bareRouter = createStacksRouter({ csrf: false })
    expect(ensureUpLivenessRoute(bareRouter)).toBe(true)

    const res = await bareRouter.handleRequest(new Request('http://localhost/up'))
    expect(res.status).toBe(200)
    const body = await res.json() as { ok: boolean, status: string }
    expect(body.ok).toBe(true)
    expect(body.status).toBe('up')

    // Calling again is a no-op
    expect(ensureUpLivenessRoute(bareRouter)).toBe(false)

    // User-defined /up is never clobbered
    const customRouter = createStacksRouter({ csrf: false })
    customRouter.get('/up', () => ({ ok: true, owner: 'app' }))
    expect(ensureUpLivenessRoute(customRouter)).toBe(false)

    const customRes = await customRouter.handleRequest(new Request('http://localhost/up'))
    expect(customRes.status).toBe(200)
    expect(await customRes.json()).toEqual({ ok: true, owner: 'app' })
  })

  it('registerServerPulseQueryBridge() bridges database queries into Pulse.recordQuery() and respects Pulse.enabled', async () => {
    Pulse.reset()
    Pulse.configure({ enabled: true, slowQueryMs: 1 })

    const unregister = await registerServerPulseQueryBridge()
    expect(typeof unregister).toBe('function')

    recordQueryExecution({
      sql: 'SELECT * FROM accounts WHERE id = ?',
      durationMs: 12,
      connection: 'sqlite',
    })

    const snap1 = Pulse.snapshot()
    expect(snap1.totals.queries).toBe(1)
    expect(snap1.slowQueries.some(q => q.sql.toLowerCase().includes('select * from accounts'))).toBe(true)

    // Respects Pulse.enabled = false
    Pulse.configure({ enabled: false, slowQueryMs: 0 })
    recordQueryExecution({
      sql: 'SELECT * FROM ignored_when_disabled',
      durationMs: 25,
      connection: 'sqlite',
    })
    expect(Pulse.snapshot().totals.queries).toBe(1)

    // Unregister stops forwarding
    Pulse.configure({ enabled: true, slowQueryMs: 0 })
    unregister!()
    recordQueryExecution({
      sql: 'SELECT * FROM after_unregister',
      durationMs: 25,
      connection: 'sqlite',
    })
    expect(Pulse.snapshot().totals.queries).toBe(1)
  })

  it('installProcessLifecycle() closes push pools during graceful shutdown and isolates failures', async () => {
    const target = new EventEmitter()
    const steps: string[] = []
    const exits: number[] = []

    const handle = installProcessLifecycle({
      name: 'test-push-shutdown',
      processTarget: target,
      shutdownTimeoutMs: 5_000,
      server: { stop: () => { steps.push('server.stop') } },
      drainDeferred: async () => { steps.push('drainDeferred') },
      runHooks: async () => { steps.push('runHooks') },
      closePushPools: async () => { steps.push('closePushPools') },
      flushLogs: async () => { steps.push('flushLogs') },
      exit: code => exits.push(code),
    })

    await handle.shutdown('SIGTERM')
    handle.dispose()

    expect(steps).toContain('closePushPools')
    expect(steps[steps.length - 1]).toBe('flushLogs')
    expect(exits).toEqual([0])

    // Default closeApnsPool path also completes cleanly without throwing
    const target2 = new EventEmitter()
    const exits2: number[] = []
    const handle2 = installProcessLifecycle({
      name: 'test-default-apns-close',
      processTarget: target2,
      shutdownTimeoutMs: 5_000,
      drainDeferred: async () => {},
      runHooks: async () => {},
      flushLogs: async () => {},
      exit: code => exits2.push(code),
    })

    await handle2.shutdown('SIGINT')
    handle2.dispose()
    expect(exits2).toEqual([0])
  })

  it('start.ts wires ensureUpLivenessRoute() and registerServerPulseQueryBridge() at server boot', () => {
    const startSource = readFileSync(join(import.meta.dir, '../src/start.ts'), 'utf8')
    expect(startSource).toContain('ensureUpLivenessRoute(route)')
    expect(startSource).toContain('registerServerPulseQueryBridge()')
  })
})
