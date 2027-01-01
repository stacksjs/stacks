import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import {
  applyHealthConfig,
  checkApplicationComponents,
  checkReadiness,
  fileExistsHealthProbe,
  HealthProbeFailure,
  healthReportStatusCode,
  livenessReport,
  objectStorageHealthProbe,
  readyBeforeListening,
  registeredHealthProbes,
  registerHealthProbe,
  resetHealthProbes,
} from '../src/health'
import { log } from '@stacksjs/logging'
import { searchEngineHealthProbe } from '@stacksjs/search-engine'
import { createStacksRouter } from '../src/stacks-router'

/**
 * Pluggable health probes and the liveness/readiness split
 * (stacksjs/stacks#3569).
 */
const passing = { name: 'database', required: true, run: async () => true }

afterEach(() => resetHealthProbes())

describe('registerHealthProbe', () => {
  it('registers, replaces and unregisters probes', () => {
    const off = registerHealthProbe('tiles', async () => true, { required: true, timeoutMs: 50 })
    registerHealthProbe('search', async () => true, { readinessOnly: true })
    expect(registeredHealthProbes().map(probe => [probe.name, probe.required, probe.readinessOnly, probe.timeoutMs])).toEqual([
      ['tiles', true, false, 50],
      ['search', false, true, undefined],
    ])

    registerHealthProbe('tiles', async () => true)
    expect(registeredHealthProbes().find(probe => probe.name === 'tiles')?.required).toBe(false)

    off()
    expect(registeredHealthProbes().map(probe => probe.name)).toEqual(['search'])
  })

  it('refuses a built-in component name and a missing function', () => {
    expect(() => registerHealthProbe('database', async () => true)).toThrow('built-in')
    expect(() => registerHealthProbe('x', undefined as never)).toThrow('function')
  })

  it('takes probes and settings from a config/health.ts default export', () => {
    applyHealthConfig({ cacheMs: 0, probes: { tiles: { run: async () => true, required: true } } })
    expect(registeredHealthProbes().map(probe => probe.name)).toEqual(['tiles'])
  })
})

describe('checkReadiness', () => {
  it('turns 503 when a required probe fails, and stays 200 when only an optional one does', async () => {
    const required = await checkReadiness({ components: [passing, { name: 'tiles', required: true, run: async () => { throw new Error('missing') } }] })
    expect(required.status).toBe('critical')
    expect(healthReportStatusCode(required)).toBe(503)

    const optional = await checkReadiness({ components: [passing, { name: 'tiles', required: false, run: async () => { throw new Error('missing') } }] })
    expect(optional.status).toBe('degraded')
    expect(healthReportStatusCode(optional)).toBe(200)
    expect(optional.services.find(service => service.name === 'tiles')?.status).toBe('failing')
  })

  it('cuts a slow probe off at its own timeout without delaying the others', async () => {
    const started = performance.now()
    const report = await checkReadiness({
      components: [
        { name: 'slow', required: true, timeoutMs: 30, run: () => new Promise(() => {}) },
        { name: 'quick', required: true, run: async () => true },
      ],
      timeoutMs: 5_000,
    })
    const elapsed = performance.now() - started

    expect(report.services.find(service => service.name === 'slow')).toMatchObject({ status: 'failing', message: 'timeout' })
    expect(report.services.find(service => service.name === 'quick')?.status).toBe('healthy')
    expect(elapsed).toBeLessThan(1_000)
  })

  it('serves concurrent requests from one run and reuses it for the cache interval', async () => {
    let runs = 0
    // Only registered probes, so the built-in database probe does not run here.
    registerHealthProbe('counted', async () => {
      runs++
      await Bun.sleep(20)
    }, { required: true })

    let clock = 1_000
    const now = () => clock
    const [a, b, c] = await Promise.all([
      checkReadiness({ cacheMs: 500, now }),
      checkReadiness({ cacheMs: 500, now }),
      checkReadiness({ cacheMs: 500, now }),
    ])
    expect(runs).toBe(1)
    expect(a).toBe(b)
    expect(b).toBe(c)

    clock += 400
    await checkReadiness({ cacheMs: 500, now })
    expect(runs).toBe(1)

    clock += 200
    await checkReadiness({ cacheMs: 500, now })
    expect(runs).toBe(2)
  })

  it('checks a process before it listens, until it is ready or the time is up', async () => {
    let clock = 0
    const now = () => clock
    const sleep = async (ms: number) => { clock += ms }
    let runs = 0
    const warming = { name: 'index', required: true, run: async () => {
      if (++runs < 3)
        throw new HealthProbeFailure('warming')
    } }
    // Nothing is checked unless the app asks for it.
    expect(await readyBeforeListening({ components: [warming], now, sleep })).toMatchObject({ ready: false, checks: 0 })
    expect(runs).toBe(0)

    expect(await readyBeforeListening({ limitMs: 10_000, components: [warming], now, sleep })).toEqual({ ready: true, checks: 3, ms: 500 })

    // A dependency that stays down does not keep the process from listening for ever.
    clock = 0
    const down = { name: 'db', required: true, run: async () => { throw new Error('refused') } }
    const gaveUp = await readyBeforeListening({ limitMs: 1_000, components: [down], now, sleep })
    expect(gaveUp).toEqual({ ready: false, checks: 5, ms: 1_000 })
    // An optional one never holds it up.
    expect(await readyBeforeListening({ limitMs: 1_000, components: [{ ...down, required: false }], now, sleep })).toMatchObject({ ready: true, checks: 1 })
  })

  it('takes the wait before listening from config/health.ts', async () => {
    registerHealthProbe('index', async () => true, { required: true })
    applyHealthConfig({ readyBeforeListenMs: 50 })
    expect((await readyBeforeListening({ components: registeredHealthProbes() })).checks).toBe(1)
    resetHealthProbes()
    expect((await readyBeforeListening({ components: [] })).checks).toBe(0)
  })

  it('reports each probe\'s status and duration, and no secret', async () => {
    const report = await checkReadiness({ components: [{ name: 'db', required: true, run: async () => { throw new Error('postgres://app:hunter2@db.internal/app refused') } }] })
    const body = JSON.stringify(report)
    expect(report.services[0]).toMatchObject({ name: 'db', status: 'failing', message: 'failed' })
    expect(typeof report.services[0]?.latencyMs).toBe('number')
    expect(body).not.toContain('hunter2')
    expect(body).not.toContain('postgres://')
  })

  it('leaves readiness-only probes out of the /health component report', async () => {
    registerHealthProbe('warmup', async () => true, { readinessOnly: true })
    registerHealthProbe('tiles', async () => true)
    const report = await checkApplicationComponents({ components: registeredHealthProbes().filter(probe => !probe.readinessOnly) })
    expect(report.services.map(service => service.name)).toEqual(['tiles'])
  })
})

describe('the endpoints', () => {
  it('a failing required probe turns ready to 503 while live stays 200', async () => {
    registerHealthProbe('tiles', async () => { throw new Error('no tiles') }, { required: true })
    const router = createStacksRouter()
    router.health()

    const live = await router.handleRequest(new Request('http://localhost/api/health/live'))
    const ready = await router.handleRequest(new Request('http://localhost/api/health/ready'))
    const alias = await router.handleRequest(new Request('http://localhost/api/health'))

    expect(live.status).toBe(200)
    expect((await live.json()).status).toBe('ok')
    expect(ready.status).toBe(503)
    const body = await ready.json()
    expect(body.services.find((service: { name: string }) => service.name === 'tiles')).toMatchObject({ status: 'failing', required: true })
    expect(alias.status).toBe(503)
  })

  it('answers with the security headers every action\'s JSON carries, and is never cached (#3724)', async () => {
    const router = createStacksRouter()
    router.health()
    for (const path of ['/api/health', '/api/health/ready', '/api/health/live']) {
      const res = await router.handleRequest(new Request(`http://localhost${path}`))
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff')
      expect(res.headers.get('X-Frame-Options')).toBe('SAMEORIGIN')
      expect(res.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin')
      expect(res.headers.get('Cache-Control')).toBe('no-store')
      expect(res.headers.get('Content-Type')).toContain('application/json')
    }
  })

  it('liveness touches no dependency', () => {
    expect(livenessReport(() => 42)).toMatchObject({ status: 'ok', timestamp: 42 })
  })

  it('health(options) attaches app, extra facts, aliasPaths and preserves earlier registration on repeated calls', async () => {
    registerHealthProbe('db', async () => true, { required: true })
    const router = createStacksRouter()
    router.health({
      app: 'statushq',
      extra: async () => ({ migrations: { pending: 0 } }),
      aliasPaths: ['/health'],
    })
    // Subsequent framework default call must not clobber the app's configured health routes.
    router.health()

    const alias = await router.handleRequest(new Request('http://localhost/health'))
    expect(alias.status).toBe(200)
    expect(alias.headers.get('cache-control')).toBe('no-store')
    const aliasBody = await alias.json()
    expect(aliasBody.app).toBe('statushq')
    expect(aliasBody.migrations).toEqual({ pending: 0 })

    const apiHealth = await router.handleRequest(new Request('http://localhost/api/health'))
    expect(apiHealth.status).toBe(200)
    expect((await apiHealth.json()).app).toBe('statushq')

    const live = await router.handleRequest(new Request('http://localhost/api/health/live'))
    expect(live.status).toBe(200)
    expect((await live.json()).app).toBe('statushq')
  })

  it('includes APP_RELEASE and APP_RELEASE_ID on health endpoints when set, and omits them when unset', async () => {
    const previousRelease = process.env.APP_RELEASE
    const previousReleaseId = process.env.APP_RELEASE_ID
    try {
      delete process.env.APP_RELEASE
      delete process.env.APP_RELEASE_ID

      registerHealthProbe('db', async () => true, { required: true })
      const router = createStacksRouter()
      router.health()

      const localLive = await (await router.handleRequest(new Request('http://localhost/api/health/live'))).json()
      const localReady = await (await router.handleRequest(new Request('http://localhost/api/health'))).json()
      expect(localLive).not.toHaveProperty('release')
      expect(localLive).not.toHaveProperty('releaseId')
      expect(localReady).not.toHaveProperty('release')
      expect(localReady).not.toHaveProperty('releaseId')

      const sha = 'b'.repeat(40)
      process.env.APP_RELEASE = sha
      process.env.APP_RELEASE_ID = 'rel-20261211'

      // Bypass readiness cache so the new env is observed immediately.
      resetHealthProbes()
      registerHealthProbe('db', async () => true, { required: true })

      const deployedLive = await (await router.handleRequest(new Request('http://localhost/api/health/live'))).json()
      const deployedReady = await (await router.handleRequest(new Request('http://localhost/api/health/ready'))).json()
      const deployedAlias = await (await router.handleRequest(new Request('http://localhost/api/health'))).json()

      expect(deployedLive).toMatchObject({ status: 'ok', release: sha, releaseId: 'rel-20261211' })
      expect(deployedReady).toMatchObject({ status: 'ok', release: sha, releaseId: 'rel-20261211' })
      expect(deployedAlias).toMatchObject({ status: 'ok', release: sha, releaseId: 'rel-20261211' })
    }
    finally {
      if (previousRelease === undefined) delete process.env.APP_RELEASE
      else process.env.APP_RELEASE = previousRelease
      if (previousReleaseId === undefined) delete process.env.APP_RELEASE_ID
      else process.env.APP_RELEASE_ID = previousReleaseId
    }
  })
})

describe('ready-made probes', () => {
  it('fileExistsHealthProbe passes for a present file and fails without naming the path', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-health-'))
    try {
      const file = join(dir, 'tiles.pmtiles')
      writeFileSync(file, 'x')
      await expect(fileExistsHealthProbe(file)()).resolves.toBeUndefined()
      await expect(fileExistsHealthProbe(join(dir, 'missing'))()).rejects.toThrow('required file is missing')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('registers the search engine probe from @stacksjs/search-engine as it is', async () => {
    const driver = (ok: boolean) => async () => ({ health: async () => ok ? { ok: true } : { ok: false, detail: 'loading index' } }) as never
    registerHealthProbe(searchEngineHealthProbe(driver(false)), { required: true, readinessOnly: true })
    expect(registeredHealthProbes().map(probe => [probe.name, probe.required, probe.readinessOnly])).toEqual([['search', true, true]])

    const loading = await checkReadiness({ components: registeredHealthProbes() })
    expect(loading.status).toBe('critical')

    registerHealthProbe(searchEngineHealthProbe(driver(true)), { required: true })
    expect((await checkReadiness({ components: registeredHealthProbes() })).status).toBe('ok')
  })

  it('objectStorageHealthProbe asks the local disk', async () => {
    await expect(objectStorageHealthProbe({ disk: 'local' })()).resolves.toBeUndefined()
  })
})

describe('the readiness log', () => {
  it('says which probe failed and why, once per change, and when it recovered', async () => {
    const warn = spyOn(log, 'warn').mockImplementation((() => {}) as never)
    const info = spyOn(log, 'info').mockImplementation((() => {}) as never)
    try {
      let detail: string | undefined
      registerHealthProbe('tiles', async () => {
        if (detail)
          throw new Error(detail)
        return true
      })
      const run = () => checkReadiness({ cacheMs: 0 })
      const lines = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map(call => String(call[0])).filter(line => line.includes('tiles'))

      await run()
      warn.mockClear()
      info.mockClear()
      detail = 'no answer within 50 ms'
      await run()
      await run()
      expect(lines(warn)).toHaveLength(1)
      expect(lines(warn)[0]).toMatch(/tiles failed after \d+ ms \(no answer within 50 ms\)/)

      detail = undefined
      await run()
      await run()
      // One line for the failure, one for its end: other components may still
      // be failing here, so that second line is a warning without `tiles`.
      const written = [...warn.mock.calls, ...info.mock.calls].map(call => String(call[0])).filter(line => line.startsWith('[health]'))
      expect(written).toHaveLength(2)
      expect(written.filter(line => line.includes('tiles'))).toHaveLength(1)
    }
    finally {
      warn.mockRestore()
      info.mockRestore()
    }
  })
})
