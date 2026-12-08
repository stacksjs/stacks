import { describe, expect, it } from 'bun:test'
import type { HealthComponent } from '../src/health'
import { checkApplicationComponents, configuredHealthComponents, HealthProbeFailure, healthReportStatusCode } from '../src/health'

/**
 * The application health report the default HealthAction serves
 * (stacksjs/stacks#3568): real probes, measured latency, and a 503 that says
 * when the app cannot serve.
 */
const ok = (name: string, required = true): HealthComponent => ({ name, required, run: async () => true })
const failing = (name: string, required = true, message = 'connect ECONNREFUSED db.internal:5432 user=app password=hunter2'): HealthComponent => ({
  name,
  required,
  run: async () => {
    throw new Error(message)
  },
})

describe('checkApplicationComponents', () => {
  it('reports ok with 200 when every component passes', async () => {
    const times = [10, 13, 30]
    const report = await checkApplicationComponents({ components: [ok('database')], now: () => times.shift() ?? 30 })

    expect(report.status).toBe('ok')
    expect(healthReportStatusCode(report)).toBe(200)
    // The latency is the clock difference around the probe, not a constant.
    expect(report.services).toEqual([{ name: 'database', status: 'healthy', required: true, latencyMs: 3 }])
  })

  it('is critical with 503 when the database is unreachable', async () => {
    const report = await checkApplicationComponents({ components: [failing('database'), ok('cache')] })

    expect(report.status).toBe('critical')
    expect(healthReportStatusCode(report)).toBe(503)
    expect(report.services[0]).toMatchObject({ name: 'database', status: 'failing', required: true, message: 'failed' })
  })

  it('is critical with 503 when the cache fails', async () => {
    const report = await checkApplicationComponents({ components: [ok('database'), failing('cache')] })

    expect(report.status).toBe('critical')
    expect(healthReportStatusCode(report)).toBe(503)
    expect(report.services[1]?.status).toBe('failing')
  })

  it('is degraded, and still serving, when only an optional component fails', async () => {
    const report = await checkApplicationComponents({ components: [ok('database'), ok('cache'), failing('queue', false)] })

    expect(report.status).toBe('degraded')
    expect(healthReportStatusCode(report)).toBe(200)
  })

  it('reports a stalled probe as a timeout', async () => {
    const report = await checkApplicationComponents({
      components: [{ name: 'database', required: true, run: () => new Promise(() => {}) }],
      timeoutMs: 5,
    })

    expect(report.services[0]?.message).toBe('timeout')
  })

  it('never puts the raw error, which can carry hosts or credentials, in the body', async () => {
    const report = await checkApplicationComponents({ components: [failing('database')] })
    const body = JSON.stringify(report)

    expect(body).not.toContain('hunter2')
    expect(body).not.toContain('db.internal')
  })

  it('carries no constant that is not a measurement', async () => {
    const report = await checkApplicationComponents({ components: [ok('database')] })
    const body = JSON.stringify(report)

    expect(body).not.toContain('uptime')
    expect(body).not.toContain('99.9%')
    expect(Object.keys(report.services[0] ?? {}).sort()).toEqual(['latencyMs', 'name', 'required', 'status'])
  })
})

describe('configuredHealthComponents', () => {
  it('always covers the database and cache, and the queue only when it has a real driver', () => {
    expect(configuredHealthComponents({}).map(component => component.name)).toEqual(['database', 'cache'])
    expect(configuredHealthComponents({ queue: { default: 'sync' } }).map(component => component.name)).toEqual(['database', 'cache'])
    expect(configuredHealthComponents({ queue: { default: 'redis' } }).map(component => [component.name, component.required])).toEqual([['database', true], ['cache', true], ['queue', false]])
  })
})

describe('a probe\'s public reason', () => {
  const rejecting = (name: string, error: unknown): HealthComponent => ({ name, required: true, run: async () => { throw error } })

  it('shows the reason a HealthProbeFailure gives, and still never the message', async () => {
    const report = await checkApplicationComponents({ components: [rejecting('search', new HealthProbeFailure('warming', 'Typesense at 10.0.0.5:8108 answered 503'))] })
    expect(report.services[0]).toEqual({ name: 'search', status: 'failing', required: true, latencyMs: expect.any(Number), message: 'failed', reason: 'warming' })
    expect(JSON.stringify(report)).not.toContain('10.0.0.5')
  })

  it('shows no reason for an ordinary error', async () => {
    const report = await checkApplicationComponents({ components: [failing('database')] })
    expect(report.services[0]).not.toHaveProperty('reason')
  })

  it('ignores a look-alike whose reason is not a slug', async () => {
    const forged = Object.assign(new Error('x'), { name: 'HealthProbeFailure', reason: 'password=hunter2' })
    const report = await checkApplicationComponents({ components: [rejecting('cache', forged)] })
    expect(report.services[0]).not.toHaveProperty('reason')
  })

  it('refuses to construct a failure with a reason that is not a short slug', () => {
    expect(() => new HealthProbeFailure('Has Spaces')).toThrow(RangeError)
    expect(() => new HealthProbeFailure('a'.repeat(41))).toThrow(RangeError)
    expect(new HealthProbeFailure('release-mismatch').message).toBe('release-mismatch')
  })

  it('a timeout stays a timeout, with no reason', async () => {
    const report = await checkApplicationComponents({ components: [{ name: 'slow', required: true, run: () => new Promise(() => {}) }], timeoutMs: 5 })
    expect(report.services[0]).toMatchObject({ message: 'timeout' })
    expect(report.services[0]).not.toHaveProperty('reason')
  })
})
