import { describe, expect, it, test } from 'bun:test'
import { withDisposableDatabase } from '@stacksjs/testing/disposable-database'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'
import { failedJobCutoff } from '../src/health'

/*
 * `failed_jobs` keeps its history until it is pruned. The health check counted
 * every row, so an app that fixed its last failure weeks ago still reported
 * `unhealthy`, and one old failure on an idle queue was a 100% error rate.
 */
describe('the window failures are counted in', () => {
  const now = Date.parse('2026-12-22T18:00:00Z')

  it('reads as the zoneless UTC the worker writes', () => {
    expect(failedJobCutoff(24, now)).toBe('2026-12-21 18:00:00')
    expect(failedJobCutoff(0.5, now)).toBe('2026-12-22 17:30:00')
  })

  it('counts every row when it is turned off', () => {
    for (const hours of [0, -1, Number.NaN, undefined])
      expect(failedJobCutoff(hours, now)).toBeNull()
  })
})

test('health follows recent failures, not the whole history', async () => {
  await withDisposableDatabase('sqlite', async (database) => {
    assertIsolatedOk(await runIsolated(`${import.meta.dir}/fixtures/health-failed-window.ts`, {
      cwd: database.directory,
      env: { ...database.env, APP_ENV: 'test', QUEUE_DRIVER: 'database' },
      envFile: false,
      preload: [],
      timeoutMs: 40_000,
    }), 'health failed window OK')
  })
}, 60_000)
