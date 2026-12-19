import { afterEach, describe, expect, it } from 'bun:test'
import { Context, defer as utilsDefer } from '../../utils/src'
import {
  createStacksRouter,
  defer,
  drainDeferredCallbacks,
  flushDeferred,
  getDeferredCallbacks,
  runDeferredCallbacks,
  withoutDefer,
} from '../src'

afterEach(() => {
  flushDeferred()
  Context.flush()
})

describe('defer() primitives', () => {
  it('queues deferred callbacks, supports .always(), .name() deduplication, and flushDeferred()', async () => {
    const executed: string[] = []

    defer(() => { executed.push('first') }, 'job-a')
    defer(() => { executed.push('replaced') }, 'job-a')
    defer(() => { executed.push('second') }).name('job-b')
    defer(() => { executed.push('always-ran') }).always()

    expect(getDeferredCallbacks().length).toBe(3)

    // On error, only `.always()` runs
    await runDeferredCallbacks(true)
    expect(executed).toEqual(['always-ran'])
    expect(getDeferredCallbacks().length).toBe(0)

    // Normal execution runs all callbacks in order
    const normal: string[] = []
    defer(() => { normal.push('a') })
    defer(() => { normal.push('b') }).always()
    await runDeferredCallbacks(false)
    expect(normal).toEqual(['a', 'b'])

    // flushDeferred discards without running
    const discarded: string[] = []
    defer(() => { discarded.push('nope') })
    flushDeferred()
    await runDeferredCallbacks(false)
    expect(discarded).toEqual([])
  })

  it('executes deferred callbacks inline inside withoutDefer() (sync and async)', async () => {
    let syncRan = false
    withoutDefer(() => {
      defer(() => {
        syncRan = true
      })
    })
    expect(syncRan).toBe(true)

    let asyncRan = false
    await withoutDefer(async () => {
      defer(async () => {
        await Bun.sleep(5)
        asyncRan = true
      })
    })
    expect(asyncRan).toBe(true)
  })
})

describe('StacksRouter Context isolation & post-response defer()', () => {
  it('gives every HTTP request an isolated Context scope', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })

    router.get('/ctx/{id}', async (req) => {
      const id = req.params.id
      Context.add('req_id', id)
      Context.addHidden('secret', `sec_${id}`)
      await Bun.sleep(id === '1' ? 15 : 5)
      return Response.json({
        data: Context.all(),
        hidden: Context.allHidden(),
      })
    })

    const [res1, res2] = await Promise.all([
      router.handleRequest(new Request('http://localhost/ctx/1')),
      router.handleRequest(new Request('http://localhost/ctx/2')),
    ])

    expect(await res1.json()).toEqual({ data: { req_id: '1' }, hidden: { secret: 'sec_1' } })
    expect(await res2.json()).toEqual({ data: { req_id: '2' }, hidden: { secret: 'sec_2' } })
  })

  it('runs deferred callbacks asynchronously after the Response returns and preserves request Context', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    const timeline: string[] = []
    let deferredContextUser: unknown
    let resolveDeferred!: () => void
    const deferredDone = new Promise<void>((resolve) => {
      resolveDeferred = resolve
    })

    router.get('/defer-ok', () => {
      Context.add('user_id', 123)
      defer(async () => {
        timeline.push('deferred-from-router')
        deferredContextUser = Context.get('user_id')
      })
      // Also verify `defer` imported from `@stacksjs/utils` shares the same per-request queue
      utilsDefer(() => {
        timeline.push('deferred-from-utils')
        resolveDeferred()
      })
      timeline.push('handler-returning')
      return Response.json({ ok: true })
    })

    const res = await router.handleRequest(new Request('http://localhost/defer-ok'))
    timeline.push('response-received')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })

    await deferredDone
    expect(timeline).toEqual([
      'handler-returning',
      'response-received',
      'deferred-from-router',
      'deferred-from-utils',
    ])
    expect(deferredContextUser).toBe(123)
  })

  it('runs only .always() deferred callbacks on 5xx/thrown errors and safely catches errors in deferred tasks', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    const events: string[] = []
    let resolveDone!: () => void
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve
    })

    router.get('/defer-fail', () => {
      defer(() => { events.push('should-not-run') })
      defer(() => {
        events.push('always-throws')
        throw new Error('boom inside defer')
      }).always().name('failing-task')
      defer(() => {
        events.push('always-after-throw')
        resolveDone()
      }).always()
      throw new Error('handler failure')
    })

    const res = await router.handleRequest(new Request('http://localhost/defer-fail'))
    expect(res.status).toBe(500)

    await done
    expect(events).toEqual(['always-throws', 'always-after-throw'])
  })

  it('runs deferred callbacks inline during router.handleRequest() when wrapped in withoutDefer()', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    let ran = false

    router.get('/inline-defer', () => {
      defer(() => {
        ran = true
      })
      return Response.json({ ok: true })
    })

    await withoutDefer(async () => {
      const res = await router.handleRequest(new Request('http://localhost/inline-defer'))
      expect(res.status).toBe(200)
      expect(ran).toBe(true)
    })
  })
})

it('drains follow-up work registered by deferred tasks in the same request', async () => {
  const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
  const seen: string[] = []
  router.get('/follow-up', () => {
    Context.add('value', 'child')
    defer(async () => {
      await Promise.resolve()
      defer(() => { seen.push(String(Context.get('value'))) })
    })
    defer(() => { seen.push('sibling') })
    return 'ready'
  })
  await router.handleRequest(new Request('http://localhost/follow-up'))
  expect(await drainDeferredCallbacks()).toBe(true)
  expect(seen).toEqual(['sibling', 'child'])
})
