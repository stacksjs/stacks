import { afterEach, describe, expect, it } from 'bun:test'
import process from 'node:process'
import {
  createHealthRegistry,
  createHealthResponse,
  createOhDearHealthResponse,
  CustomCheck,
  HealthResult,
  OHDEAR_SECRET_HEADER,
  PingCheck,
} from '../src'

const savedAppEnv = process.env.APP_ENV
const savedNodeEnv = process.env.NODE_ENV

afterEach(() => {
  if (savedAppEnv === undefined) delete process.env.APP_ENV
  else process.env.APP_ENV = savedAppEnv
  if (savedNodeEnv === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = savedNodeEnv
})

describe('Round 7 — Health security, response redaction, timeout safety & DoS coalescing', () => {
  it('fails closed (401) in createOhDearHealthResponse when options.secret is empty or undefined key', async () => {
    const registry = createHealthRegistry()
    registry.register(CustomCheck.new('db', () => HealthResult.ok('OK')))
    const report = await registry.run()
    const req = new Request('https://app.test/__ohdear', {
      headers: { [OHDEAR_SECRET_HEADER]: '' },
    })

    // Empty string secret must NOT fail open
    expect(createOhDearHealthResponse(report, { secret: '', request: req }).status).toBe(401)
    expect(createOhDearHealthResponse(report, { secret: '   ', request: req }).status).toBe(401)
    // Explicitly passed `{ secret: process.env.UNSET_SECRET }` must fail closed too
    expect(createOhDearHealthResponse(report, { secret: undefined, request: req }).status).toBe(401)
    // Omitting `secret` key completely keeps opt-in open behavior
    expect(createOhDearHealthResponse(report).status).toBe(200)
  })

  it('strips meta, notificationMessage, raw error details, and URLs when detailed is false or in production', async () => {
    const registry = createHealthRegistry()
    registry.checks([
      CustomCheck.new('db', () => HealthResult.failed('ECONNREFUSED postgres://admin:pw@10.0.0.5:5432/prod', { host: '10.0.0.5', query: 'SELECT 1' })),
      PingCheck.new({
        url: 'https://internal-billing.local/secret-health',
        fetcher: (async () => new Response('secret internal body', { status: 502 })) as unknown as typeof fetch,
      }),
    ])
    const report = await registry.run()

    // Explicit detailed: false
    const redactedJsonRes = createHealthResponse(report, { detailed: false })
    expect(redactedJsonRes.status).toBe(503)
    const redactedBody = await redactedJsonRes.json() as {
      checks: Array<{ name: string, label: string, shortSummary: string, meta?: unknown, notificationMessage?: unknown }>
    }
    for (const check of redactedBody.checks) {
      expect(check.meta).toBeUndefined()
      expect(check.notificationMessage).toBeUndefined()
      expect(check.shortSummary).toBe('Failed')
      expect(check.label).not.toContain('internal-billing.local')
    }

    // HTML output also redacted when detailed: false
    const redactedHtml = await createHealthResponse(report, { format: 'html', detailed: false }).text()
    expect(redactedHtml).not.toContain('10.0.0.5')
    expect(redactedHtml).not.toContain('internal-billing.local')

    // Defaults to detailed: false in production
    process.env.APP_ENV = 'production'
    const prodBody = await createHealthResponse(report).json() as { checks: Array<{ meta?: unknown, shortSummary: string }> }
    expect(prodBody.checks[0]!.meta).toBeUndefined()
    expect(prodBody.checks[0]!.shortSummary).toBe('Failed')
  })

  it('prevents unhandled rejections on late-rejecting timed-out checks and preserves lastOverallStatus on subset runs', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)

    try {
      const registry = createHealthRegistry()
      registry.register(CustomCheck.new('late-reject', async () => {
        await Bun.sleep(60)
        throw new Error('late failure after timeout')
      }))

      const report = await registry.run({ timeoutMs: 15 })
      expect(report.status).toBe('failed')
      expect(report.checks[0]!.shortSummary).toMatch(/timed out/i)

      await Bun.sleep(90)
      expect(unhandled).toHaveLength(0)
    }
    finally {
      process.off('unhandledRejection', onUnhandled)
    }

    // Subset `{ only: [...] }` must not overwrite overall status
    const reg2 = createHealthRegistry()
    let failQueue = true
    reg2.checks([
      CustomCheck.new('db', () => HealthResult.ok('OK')),
      CustomCheck.new('queue', () => failQueue ? HealthResult.failed('Down') : HealthResult.ok('OK')),
    ])

    const transitions: Array<{ prev: string | null, curr: string }> = []
    reg2.onStatusChange(e => transitions.push({ prev: e.previousStatus, curr: e.currentStatus }))

    await reg2.run() // null -> failed
    await reg2.run({ only: ['db'] }) // subset ok: must NOT overwrite lastOverallStatus or emit failed->ok
    failQueue = false
    await reg2.run() // failed -> ok (real recovery)

    expect(transitions).toEqual([
      { prev: null, curr: 'failed' },
      { prev: 'failed', curr: 'ok' },
    ])
  })

  it('cancels PingCheck response body and lets Health.run({ timeoutMs }) override default 3000ms', async () => {
    let bodyCancelled = false
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]))
      },
      cancel() {
        bodyCancelled = true
      },
    })

    const ping = PingCheck.new({
      url: 'https://status.example.test/health',
      fetcher: (async () => new Response(stream, { status: 200 })) as unknown as typeof fetch,
    })
    expect((await ping.run()).status).toBe('ok')
    expect(bodyCancelled).toBe(true)

    // Registry timeoutMs overrides PingCheck default 3000ms when check has no explicit timeoutMs
    const registry = createHealthRegistry()
    let aborted = false
    registry.register(PingCheck.new({
      name: 'slow-ping',
      url: 'https://slow.example.test',
      fetcher: (async (_url: unknown, init?: RequestInit) => {
        return await new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true
            reject(new Error('aborted'))
          })
        })
      }) as unknown as typeof fetch,
    }))

    const start = performance.now()
    const report = await registry.run({ timeoutMs: 40 })
    const elapsed = performance.now() - start
    expect(report.status).toBe('failed')
    expect(aborted).toBe(true)
    expect(elapsed).toBeLessThan(1000)
  })

  it('supports cacheTtlMs and coalesces concurrent in-flight run() calls', async () => {
    let executions = 0
    const registry = createHealthRegistry({ cacheTtlMs: 200 })
    registry.register(CustomCheck.new('expensive', async () => {
      executions++
      await Bun.sleep(25)
      return HealthResult.ok(`run-${executions}`)
    }))

    // 5 concurrent callers share 1 in-flight execution
    const reports = await Promise.all([
      registry.run(),
      registry.run(),
      registry.run(),
      registry.run(),
      registry.run(),
    ])
    expect(executions).toBe(1)
    expect(reports.every(r => r.checks[0]!.shortSummary === 'run-1')).toBe(true)

    // Subsequent call within cacheTtlMs reuses cached report
    const cached = await registry.run()
    expect(executions).toBe(1)
    expect(cached.checks[0]!.shortSummary).toBe('run-1')

    // Explicit fresh: true bypasses cache
    const fresh = await registry.run({ fresh: true })
    expect(executions).toBe(2)
    expect(fresh.checks[0]!.shortSummary).toBe('run-2')
  })
})
