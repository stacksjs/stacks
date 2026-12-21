import type { ErrorReport } from '@stacksjs/types'
import { afterEach, describe, expect, test } from 'bun:test'
import { createBugHqReporter, errorContext } from '../src/bughq'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

function event(message = 'checkout failed'): ErrorReport {
  return {
    error: new Error(message),
    context: { requestId: 'req-1', method: 'POST', url: '/checkout' },
  }
}

describe('BugHQ error reporter', () => {
  test('does not construct a reporter or send a request without credentials', async () => {
    let requests = 0
    globalThis.fetch = Object.assign(async () => {
      requests++
      return new Response(null, { status: 201 })
    }, originalFetch)

    const reporter = createBugHqReporter({ key: '', dsn: '', environment: 'production' })

    expect(reporter).toBeNull()
    await Promise.resolve()
    expect(requests).toBe(0)
  })

  test('captures an exception with context and drains the SDK', async () => {
    const requests: Array<{ url: string, body: Record<string, unknown> }> = []
    globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: String(input),
        body: JSON.parse(String(init?.body)),
      })
      return new Response(null, { status: 201 })
    }, originalFetch)

    const reporter = createBugHqReporter({
      key: 'bughq_test',
      host: 'https://errors.example.com/',
      project: 'checkout',
      release: 'v1.2.3',
      environment: 'production',
      maxRetries: 0,
    })!

    expect(() => reporter.report(event())).not.toThrow()
    await reporter.flush?.()

    expect(requests).toHaveLength(1)
    expect(requests[0]?.url).toBe('https://errors.example.com/errors')
    expect(requests[0]?.body).toMatchObject({
      key: 'bughq_test',
      project: 'checkout',
      type: 'Error',
      message: 'checkout failed',
      release: 'v1.2.3',
      environment: 'production',
      framework: 'stacks',
      extra: { requestId: 'req-1', method: 'POST', url: '/checkout' },
    })
  })

  test('contains a rejected request', async () => {
    globalThis.fetch = Object.assign(async () => {
      throw new Error('network unavailable')
    }, originalFetch)
    const reporter = createBugHqReporter({
      key: 'bughq_test',
      environment: 'production',
      maxRetries: 0,
    })!

    expect(() => reporter.report(event())).not.toThrow()
    await expect(reporter.flush?.()).resolves.toBeUndefined()
  })

  test('tags errors with the deployed commit and respects the BugHQ override', async () => {
    const previousApp = process.env.APP_RELEASE
    const previousOverride = process.env.BUGHQ_RELEASE
    const releases: unknown[] = []
    globalThis.fetch = Object.assign(async (_input: string | URL | Request, init?: RequestInit) => {
      releases.push(JSON.parse(String(init?.body)).release)
      return new Response(null, { status: 201 })
    }, originalFetch)

    const commit = 'c'.repeat(40)
    process.env.APP_RELEASE = commit
    delete process.env.BUGHQ_RELEASE
    try {
      for (const override of [undefined, 'named-release']) {
        if (override)
          process.env.BUGHQ_RELEASE = override
        const reporter = createBugHqReporter({ key: 'bughq_test', environment: 'production' })!
        reporter.report(event())
        await reporter.flush?.()
      }
      expect(releases).toEqual([commit, 'named-release'])
    }
    finally {
      if (previousApp === undefined) delete process.env.APP_RELEASE
      else process.env.APP_RELEASE = previousApp
      if (previousOverride === undefined) delete process.env.BUGHQ_RELEASE
      else process.env.BUGHQ_RELEASE = previousOverride
    }
  })

  test('attaches per-request errorContext tags and user without leaking across concurrent scopes (#3716)', async () => {
    const payloads: Array<Record<string, unknown>> = []
    globalThis.fetch = Object.assign(async (_input: string | URL | Request, init?: RequestInit) => {
      payloads.push(JSON.parse(String(init?.body)))
      return new Response(null, { status: 201 })
    }, originalFetch)

    const reporter = createBugHqReporter({
      key: 'bughq_test',
      host: 'https://errors.example.com',
      project: 'maps',
      environment: 'production',
      dedupeMs: 0,
      maxRetries: 0,
    })!

    await Promise.all([
      errorContext.run(async () => {
        errorContext.setTag('team', '42')
        errorContext.setUser({ id: 101, username: 'ada' })
        await Bun.sleep(10)
        reporter.report({ error: new Error('team-42 failure'), context: { requestId: 'req-a' } })
      }),
      errorContext.run(async () => {
        errorContext.setTag('team', '99')
        errorContext.setUser({ id: 202, username: 'grace' })
        await Bun.sleep(5)
        reporter.report({ error: new Error('team-99 failure'), context: { requestId: 'req-b' } })
      }),
    ])

    // Outside any scope, nothing from either request leaks.
    reporter.report({ error: new Error('unscoped failure'), context: { requestId: 'req-c' } })
    await reporter.flush?.()

    expect(payloads).toHaveLength(3)
    const byMessage = new Map(payloads.map(p => [String(p.message), p]))
    expect(byMessage.get('team-42 failure')?.tags).toEqual({ team: '42' })
    expect(byMessage.get('team-42 failure')?.user).toEqual({ id: 101, username: 'ada' })
    expect(byMessage.get('team-99 failure')?.tags).toEqual({ team: '99' })
    expect(byMessage.get('team-99 failure')?.user).toEqual({ id: 202, username: 'grace' })
    expect(byMessage.get('unscoped failure')?.tags).toBeUndefined()
    expect(byMessage.get('unscoped failure')?.user).toBeNull()
  })

  test('isolates errorContext automatically per active HTTP request scope (#3716)', async () => {
    const { AsyncLocalStorage } = await import('node:async_hooks')
    const reqStorageKey = Symbol.for('stacks.router.requestStorage')
    const g = globalThis as Record<symbol, unknown>
    const requestStorage = (g[reqStorageKey] ??= new AsyncLocalStorage<Record<string, unknown>>()) as InstanceType<typeof AsyncLocalStorage<Record<string, unknown>>>

    const payloads: Array<Record<string, unknown>> = []
    globalThis.fetch = Object.assign(async (_input: string | URL | Request, init?: RequestInit) => {
      payloads.push(JSON.parse(String(init?.body)))
      return new Response(null, { status: 201 })
    }, originalFetch)

    const reporter = createBugHqReporter({
      key: 'bughq_test',
      environment: 'production',
      dedupeMs: 0,
      maxRetries: 0,
    })!

    const reqA: Record<string, unknown> = { url: 'https://maps.test/a' }
    const reqB: Record<string, unknown> = { url: 'https://maps.test/b' }

    await Promise.all([
      requestStorage.run(reqA, async () => {
        errorContext.setTag('team', 'alpha')
        await Bun.sleep(10)
        reporter.report({ error: new Error('http-a failed') })
      }),
      requestStorage.run(reqB, async () => {
        errorContext.setTag('team', 'beta')
        await Bun.sleep(5)
        reporter.report({ error: new Error('http-b failed') })
      }),
    ])
    await reporter.flush?.()

    const byMessage = new Map(payloads.map(p => [String(p.message), p]))
    expect(byMessage.get('http-a failed')?.tags).toEqual({ team: 'alpha' })
    expect(byMessage.get('http-b failed')?.tags).toEqual({ team: 'beta' })
  })

  test('scrubs BugHQ tags and user fields through config.logging.scrub.keys so tags never carry queries or addresses (#3716)', async () => {
    const overridesKey = Symbol.for('@stacksjs/config:overrides')
    const g = globalThis as Record<symbol, unknown>
    const prevOverrides = g[overridesKey]
    const prevHook = g[Symbol.for('stacks.logging.scrubValue')]

    const payloads: Array<Record<string, unknown>> = []
    globalThis.fetch = Object.assign(async (_input: string | URL | Request, init?: RequestInit) => {
      payloads.push(JSON.parse(String(init?.body)))
      return new Response(null, { status: 201 })
    }, originalFetch)

    const reporter = createBugHqReporter({
      key: 'bughq_test',
      environment: 'production',
      dedupeMs: 0,
      maxRetries: 0,
    })!

    try {
      // Configure scrub.keys like an app protecting geocoding queries and street addresses.
      g[overridesKey] = {
        ...(prevOverrides && typeof prevOverrides === 'object' ? prevOverrides as Record<string, unknown> : {}),
        logging: { scrub: { enabled: true, keys: ['query', 'address'] } },
      }
      // Exercise both fallback (without logging hook) and active logging hook paths.
      delete g[Symbol.for('stacks.logging.scrubValue')]

      errorContext.run(() => {
        errorContext.setTag('team', '42')
        errorContext.setTag('query', '1600 Amphitheatre Parkway')
        errorContext.setTag('address', '742 Evergreen Terrace')
        errorContext.setTag('endpoint', '/geocode?query=1600+Amphitheatre&address=742+Evergreen&limit=5')
        errorContext.setUser({ id: 7, address: '742 Evergreen Terrace' })
        reporter.report({ error: new Error('geocode failed fallback') })
      })

      // Now load @stacksjs/logging so its global scrub hook is active too.
      const { addScrubKeys, resetScrubKeys } = await import('../../logging/src/scrub')
      addScrubKeys('query', 'address')
      try {
        errorContext.run(() => {
          errorContext.setTag('team', '42')
          errorContext.setTag('query', 'Secret Search Term')
          errorContext.setTag('endpoint', '/search?query=Secret&address=Hidden&page=1')
          reporter.report({ error: new Error('geocode failed logger-hook') })
        })
      }
      finally {
        resetScrubKeys()
      }

      await reporter.flush?.()
    }
    finally {
      if (prevOverrides === undefined) delete g[overridesKey]
      else g[overridesKey] = prevOverrides
      if (prevHook === undefined) delete g[Symbol.for('stacks.logging.scrubValue')]
      else g[Symbol.for('stacks.logging.scrubValue')] = prevHook
    }

    expect(payloads).toHaveLength(2)
    const fallbackPayload = payloads[0]!
    expect(fallbackPayload.tags).toEqual({
      team: '42',
      query: '[REDACTED]',
      address: '[REDACTED]',
      endpoint: '/geocode?query=[REDACTED]&address=[REDACTED]&limit=5',
    })
    expect(fallbackPayload.user).toEqual({
      id: 7,
      address: '[REDACTED]',
    })

    const hookPayload = payloads[1]!
    expect(hookPayload.tags).toEqual({
      team: '42',
      query: '[REDACTED]',
      endpoint: '/search?query=[REDACTED]&address=[REDACTED]&page=1',
    })
  })
})

describe('default monitoring config', () => {
  async function readConfig(environment: string, key: string): Promise<{
    key?: string
    reporters: string[]
  }> {
    const configUrl = new URL('../../../../../config/monitoring.ts', import.meta.url).href
    const marker = '__STACKS_MONITORING_CONFIG__'
    const child = Bun.spawn({
      cmd: [process.execPath, '-e', [
        `const module = await import(${JSON.stringify(configUrl)})`,
        `console.log(${JSON.stringify(marker)} + JSON.stringify({ key: module.default.bughq?.key, reporters: module.default.reporters?.map(reporter => reporter.name) ?? [] }))`,
      ].join(';')],
      cwd: new URL('../../../../../', import.meta.url).pathname,
      env: { ...process.env, APP_ENV: environment, BUGHQ_KEY: key },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])

    expect(exitCode, stderr).toBe(0)
    const line = stdout.split('\n').find(value => value.startsWith(marker))
    expect(line, stdout).toBeDefined()
    return JSON.parse(line!.slice(marker.length))
  }

  test('registers BugHQ in an allowed environment when a key is present', async () => {
    expect(await readConfig('production', 'bughq_test')).toEqual({
      key: 'bughq_test',
      reporters: ['database', 'bughq'],
    })
  })

  test('does not register BugHQ when the key is absent', async () => {
    // config/services.ts reads an empty BUGHQ_KEY as no key at all, so there is none to report.
    expect(await readConfig('production', '')).toEqual({ reporters: ['database'] })
  })

  test('does not register BugHQ outside the shared telemetry environments', async () => {
    expect(await readConfig('local', 'bughq_test')).toEqual({ key: 'bughq_test', reporters: ['database'] })
  })
})
