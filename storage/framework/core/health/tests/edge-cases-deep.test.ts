import { describe, expect, it } from 'bun:test'
import { HealthRegistry } from '../src/registry'

describe('@stacksjs/health HealthRegistry edge cases', () => {
  it('returns ok status on an empty registry without failing', async () => {
    const registry = new HealthRegistry()
    const report = await registry.run()
    expect(report.status).toBe('ok')
    expect(report.checks).toEqual([])
  })

  it('replaces duplicate check names in place and preserves registration order', async () => {
    const registry = new HealthRegistry()
    registry
      .register({ name: 'db', run: () => ({ status: 'failed', shortSummary: 'old' }) })
      .register({ name: 'cache', run: () => ({ status: 'ok', shortSummary: 'ok' }) })
      .register({ name: 'db', run: () => ({ status: 'ok', shortSummary: 'replaced' }) })

    expect(registry.list().map(c => c.name)).toEqual(['db', 'cache'])
    const report = await registry.run()
    expect(report.status).toBe('ok')
    expect(report.checks[0]?.shortSummary).toBe('replaced')
  })

  it('enforces per-check timeout and turns thrown non-Error values into failed check results', async () => {
    const registry = new HealthRegistry()
    registry
      .register({
        name: 'slow',
        run: () => new Promise(resolve => setTimeout(() => resolve({ status: 'ok', shortSummary: 'late' }), 500)),
      })
      .register({
        name: 'throws-string',
        run: () => { throw 'raw string failure' },
      })
      .register({
        name: 'warn-check',
        run: () => ({ status: 'warning', shortSummary: 'high load' }),
      })

    const report = await registry.run({ timeoutMs: 25 })
    expect(report.status).toBe('failed')
    const byName = Object.fromEntries(report.checks.map(r => [r.name, r]))
    expect(byName.slow?.status).toBe('failed')
    expect(byName.slow?.shortSummary).toContain('timed out')
    expect(byName['throws-string']?.status).toBe('failed')
    expect(byName['throws-string']?.shortSummary).toBe('raw string failure')
    expect(byName['warn-check']?.status).toBe('warning')
  })

  it('computes warning overall status when no check fails and resets state cleanly on clear()', async () => {
    const registry = new HealthRegistry()
    registry
      .register({ name: 'a', run: () => ({ status: 'ok', shortSummary: 'good' }) })
      .register({ name: 'b', run: () => ({ status: 'warning', shortSummary: 'degraded' }) })

    const report = await registry.run()
    expect(report.status).toBe('warning')

    registry.clear()
    expect(registry.list()).toEqual([])
    const afterClear = await registry.run()
    expect(afterClear.status).toBe('ok')
    expect(afterClear.checks).toEqual([])
  })
})
