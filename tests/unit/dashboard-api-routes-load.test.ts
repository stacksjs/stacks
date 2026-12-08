import { describe, expect, test } from 'bun:test'

/**
 * The dashboard API routes file is read as text by most dashboard tests, so a
 * broken import in it (a name `@stacksjs/router` does not export) passed them
 * all while every app failed to load the routes at boot. This one loads it.
 */
describe('routes/dashboard-api.ts', () => {
  test('loads and registers the dashboard API', async () => {
    await import('../../storage/framework/defaults/routes/dashboard-api')
    const { listRegisteredRoutes } = await import('@stacksjs/router')
    expect(listRegisteredRoutes().some(r => r.path.startsWith('/api/dashboard/') || r.path.startsWith('/dashboard/'))).toBe(true)
  })
})
