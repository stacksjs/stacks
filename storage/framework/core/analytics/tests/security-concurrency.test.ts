import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const DB_PATH = join(tmpdir(), `stacks-analytics-sec-conc-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = DB_PATH
process.env.APP_ENV = 'testing'

const { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')
const {
  dailyVisitorHash,
  insertAnalyticsHead,
  matchesPathPattern,
  recordPageview,
  resolveClientIpFromHeaders,
  rollupDailyAnalytics,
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
      // ignore
    }
  }
})

describe('analytics concurrency & scaling: cursor-paginated transactional daily rollups', () => {
  test('rollupDailyAnalytics paginates across multiple cursor batches and persists atomically under concurrent calls', async () => {
    const day = '2026-07-04'
    for (let i = 0; i < 12; i++) {
      await db.insertInto('analytics_events').values({
        name: i % 3 === 0 ? 'signup' : 'pageview',
        category: i % 3 === 0 ? 'conversion' : 'web',
        path: i % 2 === 0 ? '/home' : '/pricing',
        properties: JSON.stringify({ visitorHash: `v-${i % 4}`, device: 'desktop', browser: 'chrome' }),
        created_at: `${day} 12:00:${String(i).padStart(2, '0')}`,
        updated_at: `${day} 12:00:${String(i).padStart(2, '0')}`,
      } as never).execute()
    }

    // Force multiple cursor pages with batchSize = 3
    const rollup = await rollupDailyAnalytics({ date: day, batchSize: 3, persist: true })
    expect(rollup.totalEvents).toBe(12)
    expect(rollup.pageviews).toBe(8)
    expect(rollup.customEvents).toBe(4)
    expect(rollup.uniqueVisitors).toBe(4)

    // Concurrent transactional persists must never collide on PRIMARY KEY or leave empty table
    await Promise.all([
      rollupDailyAnalytics({ date: day, batchSize: 4, persist: true }),
      rollupDailyAnalytics({ date: day, batchSize: 5, persist: true }),
      rollupDailyAnalytics({ date: day, batchSize: 3, persist: true }),
    ])

    const rows = await db.unsafe('SELECT date, total_events, pageviews FROM analytics_daily_rollups').execute() as Array<Record<string, unknown>>
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ date: day, total_events: 12, pageviews: 8 })

    await expect(rollupDailyAnalytics({ date: day, batchSize: 0 })).rejects.toThrow(RangeError)
  })
})

describe('analytics security: X-Forwarded-For spoofing, ReDoS-free glob matching & safe </head> insertion', () => {
  test('uses rightmost untrusted hop for X-Forwarded-For instead of attacker-spoofable leftmost IP', async () => {
    // Attacker spoofs leftmost XFF; proxy appends real client IP
    const spoofedHeaders = new Headers({
      'x-forwarded-for': '1.2.3.4, 203.0.113.99',
    })
    expect(resolveClientIpFromHeaders(spoofedHeaders)).toBe('203.0.113.99')

    // Behind trusted internal proxies (CIDR + exact IP), picks rightmost untrusted hop
    const multiHopHeaders = new Headers({
      'x-forwarded-for': '1.2.3.4, 198.51.100.22, 10.0.1.5, 127.0.0.1',
    })
    expect(resolveClientIpFromHeaders(multiHopHeaders, {
      trustedProxies: ['10.0.0.0/8', '127.0.0.1'],
    })).toBe('198.51.100.22')

    // Wired into recordPageview()
    const ua = 'Mozilla/5.0 Chrome/126.0.0.0'
    const req = new Request('https://example.com/pricing', {
      headers: {
        'accept': 'text/html',
        'user-agent': ua,
        'x-forwarded-for': '8.8.8.8, 198.51.100.22, 10.0.0.5',
      },
    })
    await recordPageview(req, {
      dailySalt: 'salt-1',
      trustedProxies: ['10.0.0.0/8'],
      now: new Date('2026-07-04T10:00:00Z'),
    })

    const saved = await db.selectFrom('analytics_events').select(['properties']).executeTakeFirst() as { properties: string }
    const props = JSON.parse(saved.properties)
    expect(props.visitorHash).toBe(dailyVisitorHash('198.51.100.22', ua, 'salt-1', '2026-07-04T10:00:00Z'))
  })

  test('matchesPathPattern is immune to ReDoS on adversarial repeated wildcard patterns', () => {
    const start = performance.now()
    const adversarialPattern = `${'/**'.repeat(20)}/never`
    const longPath = `${'/a'.repeat(100)}/end`
    expect(matchesPathPattern(adversarialPattern, longPath)).toBe(false)
    expect(performance.now() - start).toBeLessThan(100)

    // Standard glob semantics remain intact
    expect(matchesPathPattern('/dashboard/**', '/dashboard')).toBe(true)
    expect(matchesPathPattern('/dashboard/**', '/dashboard/a/b')).toBe(true)
    expect(matchesPathPattern('/dashboard/**', '/dashboard2')).toBe(false)
    expect(matchesPathPattern('/preview/*', '/preview/123')).toBe(true)
    expect(matchesPathPattern('/preview/*', '/preview/123/edit')).toBe(false)
    expect(matchesPathPattern('/a/*/c/**/z', '/a/b/c/d/e/z')).toBe(true)
  })

  test('insertAnalyticsHead ignores </head> inside HTML comments, <script>, <style>, and attribute values', () => {
    const html = [
      '<!doctype html>',
      '<html>',
      '<head>',
      '<!-- old </head> comment -->',
      '<meta name="desc" content="literal </head> attribute">',
      '<script>const snippet = "</head>";</script>',
      '<style>/* </head> */ body { color: #000; }</style>',
      '<title>My App</title>',
      '</head>',
      '<body>Hello</body>',
      '</html>',
    ].join('\n')

    const res = insertAnalyticsHead(html, [['script', { src: 'https://cdn.example.com/a.js', defer: '' }]])
    expect(res.outcome).toBe('injected')
    // Must be injected AFTER the comment, meta, script, style, and title — right before the real </head>
    const scriptIdx = res.html.indexOf('https://cdn.example.com/a.js')
    const titleIdx = res.html.indexOf('<title>My App</title>')
    const realHeadCloseIdx = res.html.lastIndexOf('</head>')
    expect(scriptIdx).toBeGreaterThan(titleIdx)
    expect(scriptIdx).toBeLessThan(realHeadCloseIdx)

    // Document whose ONLY </head> is inside a comment or script returns no-head
    const fakeOnly = '<html><!-- </head> --><script>"</head>"</script><body>hi</body></html>'
    expect(insertAnalyticsHead(fakeOnly, [['script', { src: 'https://cdn.example.com/a.js' }]]).outcome).toBe('no-head')
  })
})
