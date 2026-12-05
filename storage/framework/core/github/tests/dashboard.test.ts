import type { DashboardData } from '../src/types'
import { describe, expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearDashboardCache, getDashboardData } from '../src/dashboard'

const SAMPLE: DashboardData = {
  repos: [],
  fetchedAt: '2026-05-19T00:00:00.000Z',
  total: 0,
  passing: 0,
  failing: 0,
  pending: 0,
  noRuns: 0,
  runners: {},
}

describe('getDashboardData cache', () => {
  test('returns disk-cached data without hitting the network', async () => {
    const cachePath = join(tmpdir(), `dashboard-cache-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
    await Bun.write(cachePath, JSON.stringify({ version: 2, data: SAMPLE, savedAt: Date.now() }))

    clearDashboardCache(cachePath)
    const data = await getDashboardData({
      orgs: ['no-such-org'],
      cachePath,
      cacheTtlMs: 60_000,
    })

    expect(data.fetchedAt).toBe(SAMPLE.fetchedAt)
    expect(data.total).toBe(0)
  })

  test('keys cache entries by org list and filter options without cross-contamination', async () => {
    const cachePath = join(tmpdir(), `dashboard-cache-orgs-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
    const sampleA: DashboardData = { ...SAMPLE, fetchedAt: '2026-05-20T01:00:00.000Z', total: 1 }
    const sampleB: DashboardData = { ...SAMPLE, fetchedAt: '2026-05-20T02:00:00.000Z', total: 2 }
    const keyA = JSON.stringify({ orgs: ['org-a'], ignoreRepos: ['.github'], repoType: 'all' })
    const keyB = JSON.stringify({ orgs: ['org-b'], ignoreRepos: ['.github'], repoType: 'all' })
    const now = Date.now()

    await Bun.write(cachePath, JSON.stringify({
      version: 2,
      entries: {
        [keyA]: { data: sampleA, savedAt: now },
        [keyB]: { data: sampleB, savedAt: now },
      },
    }))

    clearDashboardCache(cachePath)

    const dataA = await getDashboardData({ orgs: ['org-a'], cachePath, cacheTtlMs: 60_000 })
    const dataB = await getDashboardData({ orgs: ['org-b'], cachePath, cacheTtlMs: 60_000 })

    expect(dataA.fetchedAt).toBe(sampleA.fetchedAt)
    expect(dataA.total).toBe(1)
    expect(dataB.fetchedAt).toBe(sampleB.fetchedAt)
    expect(dataB.total).toBe(2)

    // Same orgs in different order hit the same canonical key
    const sampleAB: DashboardData = { ...SAMPLE, fetchedAt: '2026-05-20T03:00:00.000Z', total: 3 }
    const keyAB = JSON.stringify({ orgs: ['org-a', 'org-b'], ignoreRepos: ['.github'], repoType: 'all' })
    await Bun.write(cachePath, JSON.stringify({
      version: 2,
      entries: {
        [keyAB]: { data: sampleAB, savedAt: now },
      },
    }))
    clearDashboardCache(cachePath)
    const dataAB = await getDashboardData({ orgs: ['org-b', 'org-a'], cachePath, cacheTtlMs: 60_000 })
    expect(dataAB.fetchedAt).toBe(sampleAB.fetchedAt)
    expect(dataAB.total).toBe(3)
  })
})
