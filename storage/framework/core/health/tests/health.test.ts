import { describe, expect, test } from 'bun:test'

describe('Health Module Exports', () => {
  test('health index re-exports drivers and notifications', async () => {
    const mod = await import('../src/index')
    expect(mod).toBeDefined()
    expect(typeof mod.createHealthNotifier).toBe('function')
    expect(typeof mod.HealthNotifier).toBe('function')
    expect(typeof mod.formatOhDearHealthReport).toBe('function')
    expect(typeof mod.verifyOhDearSecret).toBe('function')
    expect(typeof mod.createOhDearHealthResponse).toBe('function')
  })

  test('ohdear driver exports real integration functions', async () => {
    const mod = await import('../src/drivers/ohdear')
    expect(typeof mod.formatOhDearHealthReport).toBe('function')
    expect(typeof mod.verifyOhDearSecret).toBe('function')
    expect(typeof mod.createOhDearHealthResponse).toBe('function')
    expect(mod.OHDEAR_SECRET_HEADER).toBe('oh-dear-health-check-secret')
  })

  test('notifications module exports HealthNotifier', async () => {
    const mod = await import('../src/notifications/index')
    expect(typeof mod.HealthNotifier).toBe('function')
    expect(typeof mod.createHealthNotifier).toBe('function')
  })
})

describe('Health Driver Interface', () => {
  test('drivers index re-exports ohdear and statushq', async () => {
    const drivers = await import('../src/drivers/index')
    expect(typeof drivers.formatOhDearHealthReport).toBe('function')
    expect(typeof drivers.pingStatusHqHeartbeat).toBe('function')
  })
})
