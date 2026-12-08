import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveGitHubTokenAsync } from '../../storage/framework/core/actions/src/github-release'
import { formatRelative } from '../../storage/framework/defaults/resources/functions/dashboard/data'
import { invalidateDashboardPageAvailabilityCache, readDashboardPageAvailability } from '../../storage/framework/defaults/resources/functions/dashboard/page-availability'

const ROOT = join(import.meta.dir, '../..')

describe('Phase 3b: event-loop performance, asset watchers, availability cache, and UTC relative dates', () => {
  it('parses UTC SQLite timestamps in formatRelative without local timezone skew', () => {
    const twoMinutesAgo = new Date(Date.now() - 125_000)
    const sqliteUtc = twoMinutesAgo.toISOString().replace('T', ' ').slice(0, 19)
    expect(formatRelative(sqliteUtc)).toBe('2m ago')
    expect(formatRelative('not-a-date')).toBe('not-a-date')
    expect(formatRelative('')).toBe('')
  })

  it('resolves GitHub tokens asynchronously without blocking the event loop', async () => {
    expect(await resolveGitHubTokenAsync({ GITHUB_TOKEN: 'ghp_test_token' })).toBe('ghp_test_token')
    const viaCli = await resolveGitHubTokenAsync({}, async (cmd) => {
      if (cmd[0] === 'gh')
        return { exitCode: 0, stdout: 'gho_async_token\n' }
      return { exitCode: 1, stdout: '' }
    })
    expect(viaCli).toBe('gho_async_token')
  })

  it('memoizes filesystem scans in readDashboardPageAvailability and supports cache invalidation', () => {
    invalidateDashboardPageAvailabilityCache()
    const first = readDashboardPageAvailability()
    const second = readDashboardPageAvailability()
    expect(second.schemaModels).toEqual(first.schemaModels)
    expect(second.remote).toBe(first.remote)
  })

  it('uses watchers in dashboard-assets, includes project functions, checks dashboard-themes.ts, and clears rejected model promise', () => {
    const assets = readFileSync(join(ROOT, 'storage/framework/core/actions/src/dashboard-assets.ts'), 'utf8')
    expect(assets).toContain('ensureIconWatchers')
    expect(assets).toContain("join(projectRoot, 'resources/functions')")
    expect(assets).toContain('dashboard-themes.ts')

    const issues = readFileSync(join(ROOT, 'storage/framework/core/actions/src/dev/dashboard-github-issues.ts'), 'utf8')
    expect(issues).toContain('resolveGitHubTokenAsync')

    const dataSrc = readFileSync(join(ROOT, 'storage/framework/defaults/resources/functions/dashboard/data.ts'), 'utf8')
    expect(dataSrc).toContain('discoveredModelPathsPromise = null')
    expect(dataSrc).toContain('const d = parseUtcDate(input)')
  })
})
