import { afterEach, describe, expect, it } from 'bun:test'
import {
  dailyVisitorHash,
  extractUtmParams,
  generateAnalyticsScript,
  getAnalyticsHead,
  injectAnalyticsHead,
  insertAnalyticsHead,
  isPageviewRequest,
  pruneAnalyticsEvents,
  recordPageview,
  resetAnalyticsHeadWarnings,
  rollupDailyAnalytics,
  trackEvent,
} from '../src/index'

afterEach(() => {
  resetAnalyticsHeadWarnings()
})

describe('analytics hardening — retention rollups, prototype keys, invalid dates & SQL table guard', () => {
  // Exercise database driver representations of integer primary keys.
  function pagedEvents(ids: Array<string | bigint>) {
    let pages = 0
    return {
      selectFrom() {
        if (++pages > ids.length + 1) throw new Error('Unexpected extra page')
        let cursor: unknown
        return {
          select() { return this },
          where(column: string, op: string, value: unknown) {
            if (column === 'id' && op === '>')
              cursor = value
            return this
          },
          orderBy() { return this },
          limit(size: number) {
            const start = cursor === undefined ? 0 : ids.findIndex(id => id === cursor) + 1
            return { execute: () => ids.slice(start, start + size).map(id => ({ id, name: 'signup' })) }
          },
        }
      },
    } as never
  }

  it('continues across digit boundaries with numeric string and bigint IDs', async () => {
    for (const ids of [['9', '10', '11'], ['1', '10', '9'], [9007199254740993n, 9007199254740994n, 9007199254740995n]]) {
      const rollup = await rollupDailyAnalytics({ batchSize: 1, db: pagedEvents(ids) })
      expect(rollup.totalEvents).toBe(3)
    }
  })

  it('rejects a stalled page instead of returning a partial rollup with duplicates', async () => {
    await expect(rollupDailyAnalytics({ batchSize: 1, db: pagedEvents(['9', '9']) }))
      .rejects.toThrow(/cursor/i)
  })

  it('rejects a loop alternating numeric and lexical cursor comparisons', async () => {
    await expect(rollupDailyAnalytics({ batchSize: 1, db: pagedEvents(['9', '10', '9']) }))
      .rejects.toThrow(/cursor/i)
  })

  it('rejects a short final page starting with the previous cursor', async () => {
    await expect(rollupDailyAnalytics({ batchSize: 3, db: pagedEvents(['1', '2', '3', '3', '4']) }))
      .rejects.toThrow(/cursor/i)
  })

  it('counts prototype-named event names, UTM keys, and devices safely without prototype coercion', async () => {
    const mockRows = [
      {
        name: 'toString',
        category: 'custom',
        path: '/docs',
        properties: JSON.stringify({
          visitorHash: 'v1',
          referrer: 'constructor',
          device: '__proto__',
          browser: 'toString',
          utm_source: '__proto__',
          utm_campaign: 'valueOf',
        }),
        created_at: '2026-05-01 10:00:00',
      },
      {
        name: 'toString',
        category: 'custom',
        path: '/docs',
        properties: JSON.stringify({
          visitorHash: 'v1',
          referrer: 'constructor',
          device: '__proto__',
          browser: 'toString',
          utm_source: '__proto__',
          utm_campaign: 'valueOf',
        }),
        created_at: '2026-05-01 11:00:00',
      },
      {
        name: 'pageview',
        category: 'web',
        path: '/pricing',
        properties: '{malformed-json',
        created_at: '2026-05-01 12:00:00',
      },
    ]

    const mockDb = {
      selectFrom: () => ({
        select: () => ({
          where: () => ({
            where: () => ({
              execute: async () => mockRows,
            }),
          }),
        }),
      }),
    } as never

    const rollup = await rollupDailyAnalytics({ date: '2026-05-01', db: mockDb })
    expect(rollup.totalEvents).toBe(3)
    expect(rollup.pageviews).toBe(1)
    expect(rollup.customEvents).toBe(2)
    expect(rollup.uniqueVisitors).toBe(1)
    expect(rollup.eventsByName.toString).toBe(2)
    expect(rollup.browsers.toString).toBe(2)
    expect(rollup.utmCampaigns.valueOf).toBe(2)
    expect(Object.hasOwn(rollup.devices, '__proto__')).toBe(true)
    expect(rollup.devices['__proto__' as keyof typeof rollup.devices]).toBe(2)
    expect(Object.getPrototypeOf(rollup.devices)).toBe(Object.prototype)
    expect(rollup.topReferrers).toEqual([{ referrer: 'constructor', count: 2 }])
    expect(rollup.topPages).toEqual([{ path: '/pricing', count: 1 }])
  })

  it('rejects impossible calendar dates, invalid now Date, negative/NaN retention days, and unsafe SQL table names', async () => {
    const noopDb = {
      selectFrom: () => ({ select: () => ({ where: () => ({ where: () => ({ execute: async () => [] }) }) }) }),
      deleteFrom: () => ({ where: () => ({ executeTakeFirst: async () => 0 }) }),
    } as never

    await expect(rollupDailyAnalytics({ date: '2024-02-30', db: noopDb })).rejects.toThrow(RangeError)
    await expect(rollupDailyAnalytics({ date: '1900-02-29', db: noopDb })).rejects.toThrow(RangeError)
    await expect(rollupDailyAnalytics({ date: new Date('invalid'), db: noopDb })).rejects.toThrow(RangeError)
    await expect(rollupDailyAnalytics({
      date: '2026-05-01',
      persist: true,
      tableName: 'rollups; DROP TABLE users;--',
      db: noopDb,
    })).rejects.toThrow(RangeError)

    await expect(pruneAnalyticsEvents({ olderThanDays: -1, db: noopDb })).rejects.toThrow(RangeError)
    await expect(pruneAnalyticsEvents({ olderThanDays: Number.NaN, db: noopDb })).rejects.toThrow(RangeError)
    await expect(pruneAnalyticsEvents({ olderThanDays: Number.POSITIVE_INFINITY, db: noopDb })).rejects.toThrow(RangeError)
    await expect(pruneAnalyticsEvents({ olderThanDays: 30, now: new Date('invalid'), db: noopDb })).rejects.toThrow(RangeError)

    const pruned = await pruneAnalyticsEvents({ olderThanDays: 0, now: new Date('2026-05-01T12:00:00Z'), db: noopDb })
    expect(pruned.deleted).toBe(0)
    expect(pruned.cutoff).toBe('2026-05-01T12:00:00.000')
  })
})

describe('analytics hardening — self-hosted PII stripping, bot filtering, visitor hash & driver edge cases', () => {
  it('generates self-hosted inline script with DNT/hash/outbound options and detects duplicate injection via marker', async () => {
    const config = {
      injectHead: true,
      driver: 'self-hosted' as const,
      drivers: {
        selfHosted: {
          siteId: 'site-1',
          apiEndpoint: 'https://analytics.example.com/',
          honorDnt: true,
          trackHashChanges: true,
          trackOutboundLinks: true,
        },
      },
    }
    const tags = getAnalyticsHead(config)
    expect(tags).toHaveLength(1)
    const html = generateAnalyticsScript(config)
    expect(html).toContain('doNotTrack')
    expect(html).toContain('hashchange')
    expect(html).toContain('outbound')
    expect(html).toContain('data-stacks-analytics="self-hosted"')

    // Duplicate detection recognizes the data-stacks-analytics marker on inline self-hosted tags
    const first = insertAnalyticsHead('<html><head><title>App</title></head><body></body></html>', tags)
    expect(first.outcome).toBe('injected')
    const second = insertAnalyticsHead(first.html, tags)
    expect(second.outcome).toBe('duplicate')

    // Warning fires once per path on duplicate injection
    const warnings: string[] = []
    const res = new Response(first.html, { status: 200, headers: { 'content-type': 'text/html' } })
    await injectAnalyticsHead(new Request('https://example.com/blog'), res, config, { onWarning: m => warnings.push(m) })
    await injectAnalyticsHead(new Request('https://example.com/blog'), res, config, { onWarning: m => warnings.push(m) })
    expect(warnings).toHaveLength(1)
  })

  it('strips non-UTM PII query parameters, handles dailySalt IP extraction, and filters bot user agents', async () => {
    const utm = extractUtmParams('https://example.com/reset?email=user@example.com&password=secret&utm_medium=email&utm_content=cta')
    expect(utm).toEqual({ utm_medium: 'email', utm_content: 'cta' })

    // Invalid date in dailyVisitorHash falls back cleanly to today rather than throwing
    const hash = dailyVisitorHash('10.0.0.1', 'Mozilla/5.0', 'secret-salt', 'not-a-date')
    expect(hash).toHaveLength(64)

    // recordPageview computes visitorHash from first X-Forwarded-For IP when dailySalt is given
    const rows: Array<Record<string, unknown>> = []
    const mockDb = {
      insertInto: () => ({ values: (r: Record<string, unknown>) => ({ execute: async () => { rows.push(r) } }) }),
    } as never
    const fixedNow = new Date('2026-06-01T12:00:00Z')
    await recordPageview(new Request('https://example.com/pricing?utm_source=x&token=dropme', {
      headers: {
        'accept': 'text/html',
        'user-agent': 'Mozilla/5.0 (Macintosh) Chrome/124.0',
        'x-forwarded-for': '203.0.113.5, 10.0.0.1',
      },
    }), { db: mockDb, dailySalt: 'salt-xyz', now: fixedNow })

    expect(rows).toHaveLength(1)
    const props = JSON.parse(rows[0]!.properties as string) as Record<string, unknown>
    expect(props.visitorHash).toBe(dailyVisitorHash('203.0.113.5', 'Mozilla/5.0 (Macintosh) Chrome/124.0', 'salt-xyz', fixedNow))
    expect(props.token).toBeUndefined()

    // trackEvent omits non-finite value (Infinity) and handles relative URLs
    expect(await trackEvent({ name: 'purchase', value: Number.POSITIVE_INFINITY, url: '/checkout?secret=1&utm_source=ad' }, { db: mockDb })).toBe(true)
    expect(rows[1]!.value).toBeUndefined()
    expect(rows[1]!.path).toBe('/checkout')

    // Additional bot / spider / preview UAs rejected
    for (const ua of ['Slackbot-LinkExpanding', 'Twitterbot/1.0', 'LinkedInPreview/1.0', 'AhrefsSpider/7.0']) {
      expect(isPageviewRequest('GET', '/home', new Headers({ 'accept': 'text/html', 'user-agent': ua }))).toBe(false)
    }
  })
})
