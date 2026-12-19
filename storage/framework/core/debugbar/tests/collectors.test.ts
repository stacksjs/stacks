import { afterEach, describe, expect, it } from 'bun:test'
import { channel } from 'node:diagnostics_channel'
import { transports } from '@stacksjs/logging'
import type { DebugbarRuntime } from '../src/runtime'
import type { CacheEntry, DebugbarRecord, ExceptionEntry, MailEntry, MeasureEntry, MessageEntry, QueriesSection, RouteSection } from '../src/types'
import { addMessage, error, info, measure, startMeasure, stopMeasure, warn } from '../src/api'
import { collectors, registerCollector } from '../src/collectors'
import { createQueryHooks } from '../src/collectors/queries'
import { parseServerTiming } from '../src/collectors/timeline'
import { conventionalTemplate, setViewsRoot } from '../src/collectors/views'
import { currentCollection } from '../src/context'
import { parseStack } from '../src/frames'
import { debugbar } from '../src/index'
import { createApiDebugbarMiddleware } from '../src/middleware'
import { REDACTED } from '../src/redact'
import { bootLocal, recordOf, teardown, temporaryDirectory } from './helpers'

afterEach(teardown)

async function collect(runtime: DebugbarRuntime, handler: () => Response | Promise<Response>, request: Request = new Request('http://localhost/api/cars')): Promise<{ response: Response, record: DebugbarRecord }> {
  const response = await createApiDebugbarMiddleware(runtime)(request, handler)
  const id = response.headers.get('x-debugbar-id')
  if (!id)
    throw new Error('The response carries no record id.')
  return { response, record: await recordOf(runtime, id) }
}

const ok = (): Response => new Response('{}', { headers: { 'content-type': 'application/json' } })

describe('the API middleware', () => {
  it('stamps the record id on the response and writes the record', async () => {
    const runtime = bootLocal()
    const { response, record } = await collect(runtime, ok)
    expect(response.headers.get('x-debugbar-id')).toBe(record.id)
    expect(record.summary).toMatchObject({ method: 'GET', path: '/api/cars', status: 200, kind: 'api', process: 'api' })
    expect(record.summary.duration).toBeGreaterThanOrEqual(0)
    expect(record.summary.memory).toBeGreaterThan(0)
  })

  it('exposes the id to cross-origin pages where CORS already applies', async () => {
    const runtime = bootLocal()
    const { response } = await collect(runtime, () => new Response('{}', { headers: { 'access-control-allow-origin': 'http://localhost:5173', 'access-control-expose-headers': 'X-Request-ID' } }))
    expect(response.headers.get('access-control-expose-headers')).toBe('X-Request-ID, X-Debugbar-Id')
    const plain = await collect(runtime, ok)
    expect(plain.response.headers.has('access-control-expose-headers')).toBe(false)
  })

  it('passes excluded paths, preflights and remote clients straight through', async () => {
    const runtime = bootLocal('api', { except: ['/health'] })
    const middleware = createApiDebugbarMiddleware(runtime)
    const requests = [
      new Request('http://localhost/health'),
      new Request('http://localhost/__debugbar/requests'),
      new Request('http://localhost/api/cars', { method: 'OPTIONS' }),
      new Request('http://localhost/api/cars', { headers: { 'x-forwarded-for': '203.0.113.9' } }),
      new Request('http://attacker.example/api/cars'),
    ]
    for (const request of requests) {
      let inside: unknown = 'unset'
      const response = await middleware(request, () => {
        inside = currentCollection()
        return ok()
      })
      expect(response.headers.has('x-debugbar-id')).toBe(false)
      expect(inside).toBeUndefined()
    }
    expect(await runtime.store.list()).toEqual([])
  })

  it('records a thrown error and rethrows it', async () => {
    const runtime = bootLocal()
    const failure = new Error('handler exploded')
    await expect(createApiDebugbarMiddleware(runtime)(new Request('http://localhost/api/boom'), () => { throw failure })).rejects.toBe(failure)
    await runtime.store.flush()
    await new Promise(resolve => setTimeout(resolve, 50))
    const [row] = await runtime.store.list()
    const record = await recordOf(runtime, row!.id)
    expect(record.summary.status).toBe(500)
    expect((record.collectors.exceptions as ExceptionEntry[])[0]).toMatchObject({ name: 'Error', message: 'handler exploded' })
  })

  it('keeps concurrent requests apart', async () => {
    const runtime = bootLocal()
    const run = (name: string, wait: number): Promise<{ record: DebugbarRecord }> => collect(runtime, async () => {
      info(`start ${name}`)
      await new Promise(resolve => setTimeout(resolve, wait))
      info(`end ${name}`)
      return ok()
    }, new Request(`http://localhost/api/${name}`))
    const [slow, fast] = await Promise.all([run('slow', 30), run('fast', 5)])
    expect((slow.record.collectors.messages as MessageEntry[]).map(message => message.message)).toEqual(['start slow', 'end slow'])
    expect((fast.record.collectors.messages as MessageEntry[]).map(message => message.message)).toEqual(['start fast', 'end fast'])
  })

  it('ignores what happens after the response', async () => {
    const runtime = bootLocal()
    let late: (() => void) | undefined
    const { record } = await collect(runtime, () => {
      late = () => info('too late')
      info('in time')
      return ok()
    })
    late!()
    expect((record.collectors.messages as MessageEntry[]).map(message => message.message)).toEqual(['in time'])
  })
})

describe('messages and measures', () => {
  it('do nothing outside a collected request', () => {
    expect(() => {
      info('nobody is listening')
      addMessage('still nobody', 'label')
      startMeasure('a')
      stopMeasure('a')
    }).not.toThrow()
    expect(measure('sync', () => 7)).toBe(7)
    expect(debugbar.collecting()).toBe(false)
  })

  it('record level, label and redacted context', async () => {
    const runtime = bootLocal()
    const { record } = await collect(runtime, () => {
      info('one', { password: 'hunter2', kept: true })
      warn('two')
      error(new RangeError('three'))
      addMessage({ shape: 'object' }, 'cart')
      expect(debugbar.collecting()).toBe(true)
      return ok()
    })
    const messages = record.collectors.messages as MessageEntry[]
    expect(messages.map(message => message.level)).toEqual(['info', 'warning', 'error', 'info'])
    expect(messages[0]!.context).toEqual({ password: REDACTED, kept: true })
    expect(messages[2]!.message).toBe('RangeError: three')
    expect(messages[3]).toMatchObject({ label: 'cart', message: '{"shape":"object"}' })
    expect(record.summary.logs).toBe(4)
  })

  it('time sync and async work, and work that throws', async () => {
    const runtime = bootLocal()
    const { record } = await collect(runtime, async () => {
      expect(measure('sync', () => 1 + 1)).toBe(2)
      expect(await measure('async', async () => {
        await new Promise(resolve => setTimeout(resolve, 10))
        return 'done'
      })).toBe('done')
      expect(() => measure('throws', () => { throw new Error('inside') })).toThrow('inside')
      startMeasure('manual', 'Manual span')
      stopMeasure('manual')
      stopMeasure('never-started')
      return ok()
    })
    const measures = (record.collectors.timeline as { measures: MeasureEntry[] }).measures
    expect(measures.map(entry => entry.label).sort()).toEqual(['Manual span', 'async', 'sync', 'throws'])
    expect(measures.find(entry => entry.label === 'async')!.duration).toBeGreaterThanOrEqual(8)
  })

  it('lays middleware timings from Server-Timing end to end', async () => {
    expect(parseServerTiming('total;dur=12.5, mw_auth;dur=2.0, mw_throttle;dur=0.5, cache;desc="hit"')).toEqual([
      { name: 'total', duration: 12.5 },
      { name: 'mw_auth', duration: 2 },
      { name: 'mw_throttle', duration: 0.5 },
    ])
    const runtime = bootLocal()
    const { record } = await collect(runtime, () => new Response('{}', { headers: { 'server-timing': 'total;dur=0.2, mw_auth;dur=0.1, mw_throttle;dur=0.05' } }))
    const measures = (record.collectors.timeline as { measures: MeasureEntry[] }).measures
    expect(measures.map(entry => `${entry.group}:${entry.label}`)).toEqual(['middleware:auth', 'middleware:throttle', 'handler:handler'])
    expect(measures[1]!.start).toBeCloseTo(measures[0]!.start + 0.1, 5)
  })
})

describe('queries', () => {
  it('keeps bindings, finds the source, and marks duplicates and N+1', async () => {
    const runtime = bootLocal('api', { queries: { backtrace: false } })
    const hooks = createQueryHooks({ current: currentCollection, config: runtime.config })
    const { record } = await collect(runtime, () => {
      hooks.onQueryEnd({ sql: 'select * from cars limit ?', params: [5], durationMs: 2, rowCount: 5, kind: 'select' })
      for (let id = 1; id <= 5; id++)
        hooks.onQueryEnd({ sql: 'select * from owners where car_id = ?', params: [id], durationMs: 0.5, rowCount: 1 })
      hooks.onQueryEnd({ sql: 'select * from cars limit ?', params: [5], durationMs: 150 })
      hooks.onQueryError({ sql: 'select * from missing', durationMs: 1, error: new Error('no such table: missing') })
      hooks.onQueryEnd({ sql: 'INSERT INTO query_logs (query) VALUES (?)', params: ['x'], durationMs: 1 })
      hooks.onQueryEnd({ sql: 'update users set password = ? where id = ?', params: [`$2b$10$${'x'.repeat(53)}`, 1], durationMs: 1 })
      return ok()
    })
    const queries = record.collectors.queries as QueriesSection
    expect(queries.count).toBe(9)
    expect(queries.duplicates).toBe(1)
    expect(queries.slow).toBe(1)
    expect(queries.failed).toBe(1)
    expect(queries.nPlusOne).toHaveLength(1)
    expect(queries.nPlusOne[0]!.count).toBe(5)
    expect(queries.statements[0]).toMatchObject({ params: [5], rows: 5, duplicates: 2, kind: 'select' })
    expect(queries.statements[7]!.error).toBe('no such table: missing')
    expect(queries.statements[8]!.params).toEqual([REDACTED, 1])
    expect(record.summary.queries).toBe(9)
    expect(record.summary.queryDuration).toBeCloseTo(156.5, 5)
  })

  it('counts statements past the limit without keeping them', async () => {
    const runtime = bootLocal('api', { queries: { maxQueries: 3, backtrace: false } })
    const hooks = createQueryHooks({ current: currentCollection, config: runtime.config })
    const { record } = await collect(runtime, () => {
      for (let index = 0; index < 10; index++)
        hooks.onQueryEnd({ sql: `select ${index}`, durationMs: 1 })
      return ok()
    })
    const queries = record.collectors.queries as QueriesSection
    expect(queries.statements).toHaveLength(3)
    expect(queries.dropped).toBe(7)
    expect(queries.count).toBe(10)
  })

  it('records nothing outside a request', () => {
    const runtime = bootLocal()
    const hooks = createQueryHooks({ current: currentCollection, config: runtime.config })
    expect(() => hooks.onQueryEnd({ sql: 'select 1', durationMs: 1 })).not.toThrow()
    expect(hooks.onQueryStart).toBeDefined()
    expect(createQueryHooks({ current: currentCollection, config: { ...runtime.config, queries: { ...runtime.config.queries, backtrace: false } } }).onQueryStart).toBeUndefined()
  })
})

describe('hooks into the framework', () => {
  it('hears cache operations, mail and the matched route on their channels', async () => {
    const runtime = bootLocal()
    const { record } = await collect(runtime, () => {
      channel('stacks:cache:operation').publish({ type: 'miss', key: 'cars:featured', durationMs: 3 })
      channel('stacks:cache:operation').publish({ type: 'write', key: 'cars:featured', ttl: 60 })
      channel('stacks:cache:operation').publish({ type: 'hit', key: 'settings' })
      channel('stacks:mail:sent').publish({
        message: { to: [{ address: 'someone@example.com' }, 'other@example.com'], from: { address: 'app@example.com', name: 'App' }, subject: 'Welcome' },
        result: { success: true, message: 'ok' },
        driver: 'log',
        durationMs: 4,
      })
      channel('stacks:router:route-matched').publish({ request: new Request('http://localhost/api/cars'), method: 'GET', path: '/api/cars/{id}', handler: 'Actions/CarShowAction', middleware: ['auth'] })
      return ok()
    })
    const cache = record.collectors.cache as { hits: number, misses: number, writes: number, operations: CacheEntry[] }
    expect(cache).toMatchObject({ hits: 1, misses: 1, writes: 1 })
    expect(cache.operations.map(operation => operation.key)).toEqual(['cars:featured', 'cars:featured', 'settings'])
    expect((record.collectors.mail as MailEntry[])[0]).toMatchObject({ to: ['someone@example.com', 'other@example.com'], from: 'app@example.com', subject: 'Welcome', driver: 'log', success: true })
    expect(record.collectors.route as RouteSection).toEqual({ method: 'GET', path: '/api/cars/{id}', handler: 'Actions/CarShowAction', middleware: ['auth'] })
    expect(record.summary.route).toBe('GET /api/cars/{id}')
  })

  it('subscribes to nothing until it boots, and lets go on shutdown', async () => {
    expect(channel('stacks:cache:operation').hasSubscribers).toBe(false)
    expect(channel('stacks:mail:sent').hasSubscribers).toBe(false)
    expect(channel('stacks:router:route-matched').hasSubscribers).toBe(false)
    bootLocal()
    expect(channel('stacks:cache:operation').hasSubscribers).toBe(true)
    expect(channel('stacks:router:route-matched').hasSubscribers).toBe(true)
    // The log transport attaches after a dynamic import.
    for (let attempt = 0; attempt < 100 && !transports().some(transport => transport.name === 'debugbar'); attempt++)
      await new Promise(resolve => setTimeout(resolve, 10))
    expect(transports().some(transport => transport.name === 'debugbar')).toBe(true)
    teardown()
    expect(channel('stacks:cache:operation').hasSubscribers).toBe(false)
    expect(channel('stacks:mail:sent').hasSubscribers).toBe(false)
    expect(channel('stacks:router:route-matched').hasSubscribers).toBe(false)
    expect(transports().some(transport => transport.name === 'debugbar')).toBe(false)
  })

  it('leaves out a built-in collector the app switched off', async () => {
    const runtime = bootLocal('api', { collectors: { cache: false, environment: false } })
    expect(collectors().map(collector => collector.name)).not.toContain('cache')
    expect(channel('stacks:cache:operation').hasSubscribers).toBe(false)
    const { record } = await collect(runtime, ok)
    expect(record.collectors.environment).toBeUndefined()
    expect(record.collectors.request).toBeDefined()
  })
})

describe('custom collectors', () => {
  it('add a labelled section, and one that throws loses only itself', async () => {
    const removeTenant = registerCollector({ name: 'tenant', label: 'Tenant', collect: collection => ({ path: collection.url.pathname, secret: 'kept as given' }) })
    const removeBroken = registerCollector({ name: 'broken', collect: () => { throw new Error('collector bug') } })
    try {
      const runtime = bootLocal()
      const { record } = await collect(runtime, ok)
      expect(record.collectors.tenant).toEqual({ path: '/api/cars', secret: 'kept as given' })
      expect(record.labels).toEqual({ tenant: 'Tenant' })
      expect(record.collectors.broken).toEqual({ error: 'collector bug' })
      expect(record.collectors.request).toBeDefined()
    }
    finally {
      removeTenant()
      removeBroken()
    }
    expect(collectors().some(collector => collector.name === 'tenant')).toBe(false)
  })

  it('install once, when the debugbar boots, and detach when removed', () => {
    let installs = 0
    let detached = 0
    const remove = registerCollector({ name: 'counted', install: () => { installs++; return () => { detached++ } } })
    expect(installs).toBe(0)
    bootLocal()
    expect(installs).toBe(1)
    remove()
    expect(detached).toBe(1)
  })

  it('reject a collector without a usable name', () => {
    expect(() => registerCollector({ name: '' })).toThrow(TypeError)
    expect(() => registerCollector({ name: 'has spaces' })).toThrow(TypeError)
    expect(() => registerCollector(undefined as never)).toThrow(TypeError)
  })
})

describe('the request section', () => {
  it('redacts credentials in headers, query and input', async () => {
    // Without the auth collector: resolving the bearer would query a database.
    const runtime = bootLocal('api', { collectors: { auth: false } })
    const request = new Request('http://localhost/api/login?api_key=abc&next=/cars', {
      method: 'POST',
      headers: { 'authorization': 'Bearer live-token', 'cookie': 'auth-token=abc; theme=dark', 'content-type': 'application/json' },
    })
    ;(request as Request & { jsonBody?: unknown }).jsonBody = { email: 'a@b.c', password: 'hunter2' }
    const { record } = await collect(runtime, () => new Response('{}', { status: 201, headers: { 'content-type': 'application/json', 'set-cookie': 'auth-token=fresh', 'content-length': '2' } }), request)
    const section = record.collectors.request as Record<string, any>
    expect(section.headers.authorization).toBe(REDACTED)
    expect(section.headers.cookie).toBe(REDACTED)
    expect(section.cookies).toEqual(['auth-token', 'theme'])
    expect(section.query).toEqual({ api_key: REDACTED, next: '/cars' })
    expect(section.input).toEqual({ email: 'a@b.c', password: REDACTED })
    expect(section.response).toMatchObject({ status: 201, size: 2 })
    expect(section.response.headers['set-cookie']).toBe(REDACTED)
    const raw = JSON.stringify(record)
    for (const secret of ['live-token', 'hunter2', 'auth-token=abc', 'auth-token=fresh', 'api_key=abc'])
      expect(raw).not.toContain(secret)
  })
})

describe('stack frames and templates', () => {
  it('parses frames and tells application code from the rest', () => {
    const root = process.cwd()
    const frames = parseStack([
      'Error: x',
      `    at handle (${root}/app/Actions/CarIndexAction.ts:14:9)`,
      `    at async run (${root}/storage/framework/core/router/src/stacks-router.ts:3000:5)`,
      `    at ${root}/node_modules/some-lib/index.js:1:1`,
      '    at processTicksAndRejections (native:7:39)',
    ].join('\n'))
    expect(frames).toHaveLength(3)
    expect(frames[0]).toMatchObject({ function: 'handle', line: 14, column: 9 })
    expect(frames[1]!.function).toBe('run')
    expect(frames[2]!.app).toBe(false)
  })

  it('resolves a static path to its template by convention', async () => {
    const root = temporaryDirectory()
    await Bun.write(`${root}/index.stx`, '')
    await Bun.write(`${root}/cars.stx`, '')
    await Bun.write(`${root}/account/index.stx`, '')
    setViewsRoot(root)
    expect(conventionalTemplate('/')).toBe('resources/views/index.stx')
    expect(conventionalTemplate('/cars')).toBe('resources/views/cars.stx')
    expect(conventionalTemplate('/account/')).toBe('resources/views/account/index.stx')
    expect(conventionalTemplate('/cars/7')).toBeUndefined()
    expect(conventionalTemplate('/../secrets')).toBeUndefined()
  })
})

it('isolates circular custom collector output from the rest of the request', async () => {
  const section: Record<string, unknown> = {}
  section.self = section
  const remove = registerCollector({ name: 'circular', collect: () => section })
  try {
    const { record } = await collect(bootLocal(), ok)
    expect(record.summary.status).toBe(200)
    expect(record.collectors.circular).toHaveProperty('error')
  }
  finally {
    remove()
  }
})

it('detaches superseded asynchronous installs of the same collector exactly once', async () => {
  bootLocal()
  const stopped: number[] = []
  let installs = 0
  const collector = {
    name: 'reload',
    async install() {
      const id = ++installs
      return () => { stopped.push(id) }
    },
  }
  const old = registerCollector(collector)
  const remove = registerCollector(collector)
  await Promise.resolve()
  old()
  try {
    expect(stopped).toEqual([1])
  }
  finally {
    remove()
  }
  expect(stopped).toEqual([1, 2])
})

it('keeps nested measures that share the same name', async () => {
  const { record } = await collect(bootLocal(), () => {
    startMeasure('load', 'outer')
    startMeasure('load', 'inner')
    stopMeasure('load')
    stopMeasure('load')
    return ok()
  })
  const { measures } = record.collectors.timeline as { measures: MeasureEntry[] }
  expect(measures.map(entry => entry.label).sort()).toEqual(['inner', 'outer'])
})

it('ignores delimiters in quoted timing descriptions and invalid durations', () => {
  expect(parseServerTiming('cache;desc="hit, mw_fake;dur=100, miss";dur=2, total;DUR = "3.5", mw_empty;dur=, mw_bad;dur=-1')).toEqual([
    { name: 'cache', duration: 2 },
    { name: 'total', duration: 3.5 },
  ])
})
