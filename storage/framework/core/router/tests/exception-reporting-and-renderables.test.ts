import type { ErrorReport } from '@stacksjs/types'
import { afterEach, describe, expect, it } from 'bun:test'
import { Exceptions } from '@stacksjs/error-handling/exceptions'
import { registerErrorReporter, reporters } from '@stacksjs/error-handling/reporters'
import { log } from '@stacksjs/logging'
import { createStacksRouter, provideMiddleware } from '../src/stacks-router'

describe('router exception reporting and renderable safety', () => {
  const realError = log.error
  const detach: Array<() => void> = []

  afterEach(() => {
    log.error = realError
    Exceptions.reset()
    while (detach.length > 0)
      detach.pop()?.()
  })

  function captureLogsAndEvents() {
    const errorLogs: unknown[][] = []
    const events: ErrorReport[] = []
    log.error = (async (...args: unknown[]) => { errorLogs.push(args) }) as typeof log.error
    for (const configured of reporters()) {
      const original = configured
      detach.push(() => registerErrorReporter(original))
      registerErrorReporter({ name: original.name, report() {} })
    }
    detach.push(registerErrorReporter({
      name: 'router-audit-sink',
      report(event) { events.push(event) },
    }))
    return { errorLogs, events }
  }

  it('logs and reports an unhandled Action exception exactly once (no double-logging)', async () => {
    const { errorLogs, events } = captureLogsAndEvents()
    const router = createStacksRouter()
    router.get('/explode-action', {
      handle() {
        throw new Error('action kaboom')
      },
    })

    const res = await router.handleRequest(new Request('http://localhost/explode-action', {
      headers: { Accept: 'application/json' },
    }))
    await new Promise(resolve => setTimeout(resolve, 25))

    expect(res.status).toBe(500)
    expect(errorLogs).toHaveLength(1)
    expect(events).toHaveLength(1)
    expect(events[0]!.error.message).toBe('action kaboom')
  })

  it('reports unexpected middleware 500 errors through Exceptions and error reporters', async () => {
    const { errorLogs, events } = captureLogsAndEvents()
    const router = createStacksRouter()
    provideMiddleware({
      ExplodingMiddleware: async () => ({
        default: {
          handle() {
            throw new Error('middleware exploded')
          },
        },
      }),
    })
    router.get('/mw-boom', () => ({ ok: true })).middleware('ExplodingMiddleware')

    const res = await router.handleRequest(new Request('http://localhost/mw-boom', {
      headers: { Accept: 'application/json' },
    }))
    await new Promise(resolve => setTimeout(resolve, 25))

    expect(res.status).toBe(500)
    expect(errorLogs).toHaveLength(1)
    expect(events).toHaveLength(1)
    expect(events[0]!.error.message).toBe('middleware exploded')
  })

  it('survives a throwing Exceptions.renderable() callback and falls through to later renderables/default', async () => {
    Exceptions.renderable(() => {
      throw new Error('broken custom renderer')
    })
    Exceptions.renderable((err) => {
      return Response.json({ recovered: true, original: err.message }, { status: 503 })
    })

    const router = createStacksRouter()
    router.get('/render-throw', () => {
      throw new Error('upstream down')
    })

    const res = await router.handleRequest(new Request('http://localhost/render-throw', {
      headers: { Accept: 'application/json' },
    }))

    expect(res.status).toBe(503)
    expect(await res.json()).toMatchObject({ recovered: true, original: 'upstream down' })
  })

  it('survives a throwing Exceptions.renderable() during unmatched 404/405 refusal rendering', async () => {
    Exceptions.renderable(() => {
      throw new Error('broken 404 renderer')
    })

    const router = createStacksRouter()
    router.get('/only-get', () => ({ ok: true }))

    const res404 = await router.handleRequest(new Request('http://localhost/missing-route', {
      headers: { Accept: 'application/json' },
    }))
    expect(res404.status).toBe(404)

    const res405 = await router.handleRequest(new Request('http://localhost/only-get', {
      method: 'DELETE',
      headers: { Accept: 'application/json', Authorization: 'Bearer tok' },
    }))
    expect(res405.status).toBe(405)
  })
})
