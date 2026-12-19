import type { AnalyticsConfig } from '@stacksjs/types'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const DB_PATH = join(tmpdir(), `stacks-analytics-upgrades-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = DB_PATH
process.env.APP_ENV = 'testing'

const { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')
const {
  dailyVisitorHash,
  extractUtmParams,
  generateSelfHostedScript,
  getSelfHostedAnalyticsHead,
  injectAnalyticsHead,
  insertAnalyticsHead,
  pruneAnalyticsEvents,
  recordPageview,
  resetAnalyticsHeadWarnings,
  rollupDailyAnalytics,
  trackEvent,
} = await import('../src/index')

async function forceConfig(): Promise<void> {
  const release = await acquireDbConfigLock()
  try {
    await ensureDatabaseConfigLoaded()
    initializeDbConfig({
      app: { env: 'testing' },
      database: {
        default: 'sqlite',
        connections: { sqlite: { database: DB_PATH, prefix: '' } },
      },
    })
  }
  finally {
    release()
  }
}

beforeAll(async () => {
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(`${DB_PATH}${suffix}`))
      unlinkSync(`${DB_PATH}${suffix}`)
  }
  await forceConfig()

  await db.unsafe(`
    CREATE TABLE IF NOT EXISTS analytics_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'custom',
      path TEXT,
      value REAL DEFAULT 0,
      currency VARCHAR(3) DEFAULT 'USD',
      properties TEXT,
      created_at TIMESTAMP,
      updated_at TIMESTAMP
    )
  `).execute()
})

beforeEach(async () => {
  await forceConfig()
  resetAnalyticsHeadWarnings()
  await db.unsafe('DELETE FROM analytics_events').execute()
  await db.unsafe('DROP TABLE IF EXISTS analytics_daily_rollups').execute()
})

afterAll(() => {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      if (existsSync(`${DB_PATH}${suffix}`))
        unlinkSync(`${DB_PATH}${suffix}`)
    }
    catch {
      // best effort cleanup
    }
  }
})

describe('self-hosted double-injection fix & upgraded browser tracker', () => {
  const selfHostedConfig: AnalyticsConfig = {
    driver: 'self-hosted',
    injectHead: true,
    drivers: {
      selfHosted: {
        siteId: 'site-abc',
        apiEndpoint: 'https://analytics.example.com',
        honorDnt: true,
      },
    },
  }

  test('self-hosted inline script is never double-injected (detects data-stacks-analytics and innerHTML)', async () => {
    const html = '<!doctype html><html><head><title>Test</title></head><body>Hi</body></html>'
    const first = await injectAnalyticsHead(
      new Request('https://example.com/'),
      new Response(html, { headers: { 'content-type': 'text/html' } }),
      selfHostedConfig,
    )
    expect(first).toBeDefined()
    const injectedHtml = await first!.text()
    expect(injectedHtml).toContain('data-stacks-analytics="self-hosted"')
    expect(injectedHtml.split('data-stacks-analytics="self-hosted"').length - 1).toBe(1)

    // Running injectAnalyticsHead again on the already-injected page detects duplicate and warns once
    const warnings: string[] = []
    const second = await injectAnalyticsHead(
      new Request('https://example.com/'),
      new Response(injectedHtml, { headers: { 'content-type': 'text/html' } }),
      selfHostedConfig,
      { onWarning: msg => warnings.push(msg) },
    )
    expect(second).toBeUndefined()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('already loads the analytics script')

    // Also detects inline scripts via attributes.innerHTML even without data-stacks-analytics marker
    const manualTags = getSelfHostedAnalyticsHead({ siteId: 's1', apiEndpoint: 'https://a.test' })
    const inlineBody = manualTags[0]![1].innerHTML!
    const manualHtml = `<html><head><script>${inlineBody}</script></head><body></body></html>`
    const res = insertAnalyticsHead(manualHtml, manualTags)
    expect(res.outcome).toBe('duplicate')
  })

  test('self-hosted tracker uses sendBeacon + keepalive fetch, omits defer, and adds SPA tracking', () => {
    const tags = getSelfHostedAnalyticsHead({
      siteId: 'site-1',
      apiEndpoint: 'https://stats.example.com',
      honorDnt: true,
    })
    expect(tags).toHaveLength(1)
    expect(tags[0]![1].defer).toBeUndefined()
    expect(tags[0]![1]['data-stacks-analytics']).toBe('self-hosted')

    const script = generateSelfHostedScript({
      siteId: 'site-1',
      apiEndpoint: 'https://stats.example.com',
      honorDnt: true,
    })
    expect(script).not.toContain('XMLHttpRequest')
    expect(script).not.toMatch(/<script[^>]*\bdefer\b/)
    expect(script).toContain('sendBeacon')
    expect(script).toContain('keepalive:true')
    expect(script).toContain('history.pushState')
    expect(script).toContain('popstate')
    expect(script).toContain('window')
    expect(script).toContain('stacksAnalytics={track:')
    expect(script).toContain('utm_source')
    expect(script).toContain('utm_campaign')
  })
})

describe('UTM extraction, daily rotating visitor hash, recordPageview & trackEvent', () => {
  test('extractUtmParams preserves UTM params and strips sensitive query params', () => {
    const utm = extractUtmParams('https://example.com/pricing?utm_source=newsletter&utm_medium=email&utm_campaign=launch&utm_term=ts&utm_content=cta&token=secret-oauth&email=pii@example.com')
    expect(utm).toEqual({
      utm_source: 'newsletter',
      utm_medium: 'email',
      utm_campaign: 'launch',
      utm_term: 'ts',
      utm_content: 'cta',
    })
    expect('token' in utm).toBe(false)
    expect('email' in utm).toBe(false)
  })

  test('dailyVisitorHash is deterministic per UTC day, rotates across days/salts, and leaks no PII', () => {
    const ip = '203.0.113.42'
    const ua = 'Mozilla/5.0 Chrome/120.0'
    const h1 = dailyVisitorHash(ip, ua, 'salt-a', '2026-06-01T08:00:00Z')
    const h2 = dailyVisitorHash(ip, ua, 'salt-a', '2026-06-01T23:59:59Z')
    const nextDay = dailyVisitorHash(ip, ua, 'salt-a', '2026-06-02T00:00:01Z')
    const diffSalt = dailyVisitorHash(ip, ua, 'salt-b', '2026-06-01T08:00:00Z')

    expect(h1).toBe(h2)
    expect(h1).not.toBe(nextDay)
    expect(h1).not.toBe(diffSalt)
    expect(h1).toMatch(/^[0-9a-f]{64}$/)
    expect(h1).not.toContain(ip)
    expect(h1).not.toContain('Chrome')
  })

  test('recordPageview captures UTM params and optional visitorHash in analytics_events', async () => {
    const req = new Request('https://shop.example.com/landing?utm_source=google&utm_campaign=summer&secret_token=abc', {
      headers: {
        'accept': 'text/html',
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/125.0.0.0 Safari/537.36',
        'referer': 'https://news.ycombinator.com/item?id=1',
        'x-forwarded-for': '198.51.100.7',
      },
    })

    await recordPageview(req, { dailySalt: 'daily-salt-1', now: new Date('2026-06-01T14:00:00Z') })

    const rows = await db.selectFrom('analytics_events').selectAll().execute() as Array<{ name: string, category: string, path: string, properties: string }>
    expect(rows).toHaveLength(1)
    expect(rows[0]!.name).toBe('pageview')
    expect(rows[0]!.path).toBe('/landing')
    const props = JSON.parse(rows[0]!.properties) as Record<string, unknown>
    expect(props.utm_source).toBe('google')
    expect(props.utm_campaign).toBe('summer')
    expect(props.secret_token).toBeUndefined()
    expect(props.referrer).toBe('news.ycombinator.com')
    expect(props.visitorHash).toBe(dailyVisitorHash('198.51.100.7', req.headers.get('user-agent')!, 'daily-salt-1', '2026-06-01T14:00:00Z'))
  })

  test('trackEvent attributes bare referrer hosts and omits self-referrals', async () => {
    for (const referrer of ['NEWS.example.com', 'shop.example.com']) {
      await trackEvent({ name: 'signup', url: 'https://shop.example.com', referrer, timestamp: '2026-06-01' })
    }
    const rollup = await rollupDailyAnalytics({ date: '2026-06-01' })
    expect(rollup.topReferrers).toEqual([{ referrer: 'news.example.com', count: 1 }])
  })

  test('trackEvent records custom server-side events with UTM params, visitorHash, and properties', async () => {
    const ok = await trackEvent({
      name: 'signup_completed',
      category: 'conversion',
      properties: { plan: 'pro' },
      url: 'https://shop.example.com/signup?utm_source=twitter&utm_medium=social&code=secret',
      referrer: 'https://t.co/abc',
      visitorHash: 'hash-visitor-1',
      value: 49,
      currency: 'usd',
      timestamp: '2026-06-01T15:30:00Z',
    })
    expect(ok).toBe(true)

    const invalid = await trackEvent({ name: '   ' })
    expect(invalid).toBe(false)

    const rows = await db.selectFrom('analytics_events').selectAll().execute() as Array<{ name: string, category: string, path: string, value: number, currency: string, properties: string }>
    expect(rows).toHaveLength(1)
    expect(rows[0]!.name).toBe('signup_completed')
    expect(rows[0]!.category).toBe('conversion')
    expect(rows[0]!.path).toBe('/signup')
    expect(rows[0]!.value).toBe(49)
    expect(rows[0]!.currency).toBe('USD')

    const props = JSON.parse(rows[0]!.properties) as Record<string, unknown>
    expect(props).toMatchObject({
      plan: 'pro',
      utm_source: 'twitter',
      utm_medium: 'social',
      referrer: 't.co',
      visitorHash: 'hash-visitor-1',
    })
    expect(props.code).toBeUndefined()
  })
})

describe('GDPR retention pruning & daily rollups', () => {
  test('pruneAnalyticsEvents deletes rows older than olderThanDays and keeps newer rows', async () => {
    const oldTs = '2026-01-01 10:00:00'
    const midTs = '2026-03-01 10:00:00'
    const recentTs = '2026-05-20 10:00:00'

    for (const [name, createdAt] of [
      ['pageview', oldTs],
      ['signup', midTs],
      ['pageview', recentTs],
    ] as const) {
      await db.insertInto('analytics_events').values({
        name,
        category: 'web',
        path: '/',
        properties: '{}',
        created_at: createdAt,
        updated_at: createdAt,
      } as never).execute()
    }

    const res = await pruneAnalyticsEvents({
      olderThanDays: 90,
      now: new Date('2026-06-01T00:00:00Z'),
    })
    expect(res.cutoff).toBe('2026-03-03T00:00:00.000')
    expect(res.deleted).toBe(2)

    const remaining = await db.selectFrom('analytics_events').select(['created_at']).execute() as Array<{ created_at: string }>
    expect(remaining).toHaveLength(1)
    expect(remaining[0]!.created_at).toBe(recentTs)
  })

  test('rollupDailyAnalytics aggregates metrics and persists idempotently', async () => {
    const day = '2026-06-01'
    const events = [
      { name: 'pageview', category: 'web', path: '/', properties: { visitorHash: 'v1', device: 'desktop', browser: 'chrome', referrer: 'google.com', utm_source: 'google', utm_campaign: 'launch' }, created_at: `${day} 09:00:00` },
      { name: 'pageview', category: 'web', path: '/pricing', properties: { visitorHash: 'v1', device: 'desktop', browser: 'chrome', referrer: null }, created_at: `${day} 09:05:00` },
      { name: 'pageview', category: 'web', path: '/', properties: { visitorHash: 'v2', device: 'mobile', browser: 'safari', referrer: 'news.ycombinator.com', utm_source: 'hn' }, created_at: `${day} 10:00:00` },
      { name: 'signup', category: 'conversion', path: '/signup', properties: { visitorHash: 'v2', utm_source: 'hn' }, created_at: `${day}T10:10:00.000` },
      // Different day — must not be included
      { name: 'pageview', category: 'web', path: '/other-day', properties: { visitorHash: 'v3' }, created_at: '2026-06-02T00:00:00.000' },
    ]
    for (const ev of events) {
      await db.insertInto('analytics_events').values({
        name: ev.name,
        category: ev.category,
        path: ev.path,
        properties: JSON.stringify(ev.properties),
        created_at: ev.created_at,
        updated_at: ev.created_at,
      } as never).execute()
    }

    const rollup = await rollupDailyAnalytics({ date: day, persist: true })
    expect(rollup).toEqual({
      date: day,
      totalEvents: 4,
      pageviews: 3,
      customEvents: 1,
      uniqueVisitors: 2,
      topPages: [
        { path: '/', count: 2 },
        { path: '/pricing', count: 1 },
      ],
      topReferrers: [
        { referrer: 'google.com', count: 1 },
        { referrer: 'news.ycombinator.com', count: 1 },
      ],
      devices: { desktop: 2, mobile: 1 },
      browsers: { chrome: 2, safari: 1 },
      eventsByName: { pageview: 3, signup: 1 },
      utmSources: { google: 1, hn: 2 },
      utmCampaigns: { launch: 1 },
    })

    // Re-running persist is idempotent (1 row for the day)
    await rollupDailyAnalytics({ date: day, persist: true })
    const persisted = await db.unsafe('SELECT date, total_events, pageviews, custom_events, unique_visitors FROM analytics_daily_rollups').execute() as Array<Record<string, unknown>>
    expect(persisted).toHaveLength(1)
    expect(persisted[0]).toMatchObject({
      date: day,
      total_events: 4,
      pageviews: 3,
      custom_events: 1,
      unique_visitors: 2,
    })
  })
})
