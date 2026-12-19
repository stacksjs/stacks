import type { Issue } from '@stacksjs/hq/client'
import { expect, test } from 'bun:test'
import { hqErrorsProvider } from '../../storage/framework/defaults/app/Actions/Monitoring/error-provider'

const now = Date.parse('2026-02-02T00:00:00.000Z')
const query = { page: 1, perPage: 10, search: '', status: 'all', type: '', sort: 'last_seen', direction: 'desc' } as const

function issue(id: string, lastSeen: string | null, overrides: Partial<Issue> = {}): Issue {
  return {
    id, lastSeen, firstSeen: lastSeen, title: 'Failed', errorType: 'Timeout',
    culprit: null, level: 'error', status: 'unresolved', count: 1, ...overrides,
  }
}

function provider(...data: Issue[]) {
  return hqErrorsProvider({ issues: { list: async () => ({ ok: true, data }) } }, () => now)
}

test('the last day includes both boundaries and excludes future and missing observations', async () => {
  const times = [now - 86400001, now - 86400000, now, now + 1]
  const reports = provider(...times.map(t => issue(String(t), new Date(t).toISOString())), issue('missing', null))
  expect(await reports.stats()).toMatchObject({ total: 5, last_24h: 2 })
})

const events = [
  issue('older', '2026-02-02T03:00:00+05:00'),
  issue('missing', null),
  issue('newer', '2026-02-01T23:00:00Z'),
]

test('last seen sorts by instant across offsets with unknown dates last', async () => {
  const reports = provider(...events)
  expect((await reports.grouped(query)).groups.map(row => row.id)).toEqual(['newer', 'older', 'missing'])
  expect((await reports.grouped({ ...query, direction: 'asc' })).groups.map(row => row.id)).toEqual(['older', 'newer', 'missing'])
})

test('group detail pages contain only matching issues in newest first order', async () => {
  const reports = provider(issue('other', new Date(now).toISOString(), { title: 'Other' }), ...events)
  const page = (page: number) => reports.byGroup('Timeout', 'Failed', { page, perPage: 1 })
  expect((await page(1)).map(row => row.id)).toEqual(['newer'])
  expect((await page(2)).map(row => row.id)).toEqual(['older'])
  expect(await page(4)).toEqual([])
})

test('search finds the displayed error type even when the title omits it', async () => {
  const reports = provider(...events)
  expect((await reports.grouped({ ...query, search: 'TIMEOUT' })).total).toBe(3)
})
