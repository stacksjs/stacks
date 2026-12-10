import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { withDisposableDatabase } from '@stacksjs/testing/disposable-database'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'
import { applyDashboardPreferenceSeed, readPendingPreferences, readPreferenceCache } from '../../../defaults/views/dashboard/composables/dashboard-preferences-cache'

test('account preferences scope concurrent writes, export data, and erase only that account', async () => {
  await withDisposableDatabase('sqlite', async (database) => {
    const fixture = join(import.meta.dir, 'fixtures/dashboard-account-preferences.ts')
    const result = await runIsolated(fixture, {
      env: { ...database.env, APP_ENV: 'production', APP_URL: 'https://dashboard.example.test' },
      envFile: false,
      preload: [],
      timeoutMs: 45_000,
    })
    assertIsolatedOk(result, 'dashboard account preferences OK')
  })
}, 50_000)

test('prepaint cache migrates the legacy browser once and replaces it on account changes', () => {
  const storage = new Map<string, string>()
  const cache = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  } as Storage
  const appearance = { sidebarStyle: 'arc', colorMode: 'dark', hiddenSections: ['data'] } as const
  cache.setItem('stacks-dashboard-appearance', JSON.stringify(appearance))
  applyDashboardPreferenceSeed(cache, { scope: 'first', preferences: {} })
  expect(readPendingPreferences(cache, 'first')).toEqual({ appearance })
  expect(readPreferenceCache(cache)).toEqual({ appearance })

  const themes = { active: 'system-cleaner', installed: [] }
  applyDashboardPreferenceSeed(cache, { scope: 'second', preferences: { themes } })
  expect(readPendingPreferences(cache, 'second')).toEqual({})
  expect(readPreferenceCache(cache)).toEqual({ themes })
  applyDashboardPreferenceSeed(cache, null)
  expect(readPreferenceCache(cache)).toEqual({})
})
