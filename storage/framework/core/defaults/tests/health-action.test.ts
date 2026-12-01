import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The default HealthAction reported Storage, Cache and Notifications as healthy
 * constants with made-up latency and a fixed '99.9%' uptime, and always
 * answered 200 `ok` (stacksjs/stacks#3568). It now serves the real probe report.
 */
const actionPath = join(import.meta.dir, '../../../defaults/app/Actions/HealthAction.ts')

describe('the default HealthAction', () => {
  it('answers 503 critical when the database is unreachable', async () => {
    const { healthResponse } = await import(actionPath)
    const response: Response = await healthResponse({
      components: [
        { name: 'database', required: true, run: async () => { throw new Error('connect ECONNREFUSED') } },
        { name: 'cache', required: true, run: async () => true },
      ],
    })

    expect(response.status).toBe(503)
    const body = await response.json()
    expect(body.status).toBe('critical')
    expect(body.services[0]).toMatchObject({ name: 'database', status: 'failing' })
  })

  it('answers 503 when the cache fails and 200 when everything passes', async () => {
    const { healthResponse } = await import(actionPath)
    const failingCache: Response = await healthResponse({
      components: [
        { name: 'database', required: true, run: async () => true },
        { name: 'cache', required: true, run: async () => { throw new Error('cache down') } },
      ],
    })
    expect(failingCache.status).toBe(503)

    const healthy: Response = await healthResponse({ components: [{ name: 'database', required: true, run: async () => true }] })
    expect(healthy.status).toBe(200)
    expect((await healthy.json()).status).toBe('ok')
  })

  it('invents nothing', () => {
    const source = readFileSync(actionPath, 'utf8')
    expect(source).not.toContain('99.9%')
    expect(source).not.toMatch(/uptime:/)
    expect(source).not.toMatch(/latency: '\d+ms'/)
    expect(source).not.toContain('Notifications')
  })
})
