import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  analyzeQueries,
  Collection,
  createPulseRecorder,
  createRecordId,
  redact,
  REDACTED,
  resolveDebugbarConfig,
  sanitizePulseText,
  sanitizePulseUrl,
} from '../src'
import type { DebugbarRecord } from '../src'
import { createQueryHooks } from '../src/collectors/queries'
import { cookieNames, looksLikeSecret, redactBindings, redactQuery } from '../src/redact'
import { isBookkeepingSql } from '../src/sql'
import { createStore } from '../src/storage'

describe('@stacksjs/debugbar hardening edge cases', () => {
  const tempDirs: string[] = []

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  test('redact and redactQuery resist __proto__ pollution and redact secret shapes, bindings, and exotic JS values', () => {
    const parsed = JSON.parse('{"__proto__":{"token":"secret123"},"safe":"ok"}') as Record<string, unknown>
    const out = redact(parsed) as Record<string, unknown>
    expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(true)
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype)
    expect(out.__proto__).toEqual({ token: REDACTED })

    const q = redactQuery(new URLSearchParams('__proto__=val&api_key=abc&tag=a&tag=b'))
    expect(Object.prototype.hasOwnProperty.call(q, '__proto__')).toBe(true)
    expect(q.api_key).toBe(REDACTED)
    expect(q.tag).toEqual(['a', 'b'])

    // Secret shape detection
    expect(looksLikeSecret('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig123456')).toBe(true)
    expect(looksLikeSecret('$2b$12$abcdefghijklmnopqrstuv1234567890')).toBe(true)
    expect(looksLikeSecret(['sk', 'live', '1234567890abcdef123456'].join('_'))).toBe(true)
    expect(looksLikeSecret('a'.repeat(40))).toBe(true)
    expect(looksLikeSecret('hello world')).toBe(false)

    // Bindings redaction & special values
    const bindings = redactBindings([
      ['ghp', '1234567890abcdefghij'].join('_'),
      42n,
      new Date('not-a-date'),
      new Uint8Array([1, 2, 3, 4]),
      true,
      null,
    ])
    expect(bindings).toEqual([REDACTED, '42n', 'Invalid Date', '[binary 4 bytes]', true, null])

    // Exotic types, throwing getter, depth/item caps
    const tricky = {
      big: 99n,
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      badDate: new Date('invalid'),
      map: new Map([['password', 'p1'], ['ok', 'v1']]),
      set: new Set([1, 2]),
      get boom() { throw new Error('getter boom') },
      deep: { a: { b: { c: { d: 1 } } } },
      longArr: [1, 2, 3, 4, 5],
    }
    const r = redact(tricky, { maxDepth: 3, maxItems: 2 }) as Record<string, unknown>
    expect(r.big).toBe('99n')
    expect(r.nan).toBe('NaN')
    expect(r.inf).toBe('Infinity')
    expect(r.badDate).toBe('Invalid Date')
    expect(r.map).toEqual({ password: REDACTED, ok: 'v1' })
    expect(r.set).toEqual([1, 2])
    expect(r.boom).toBe('[unreadable]')
    expect(r.longArr).toEqual([1, 2, '... 3 more'])

    // cookieNames strips values
    expect(cookieNames('sid=secret123; theme=dark; ; flag')).toEqual(['sid', 'theme', 'flag'])
    expect(cookieNames(null)).toEqual([])
  })

  test('SQL analysis distinguishes reads vs writes for N+1, ignores bookkeeping SQL, and enforces Collection bag caps', () => {
    expect(isBookkeepingSql('EXPLAIN QUERY PLAN SELECT * FROM users')).toBe(true)
    expect(isBookkeepingSql('  PRAGMA journal_mode')).toBe(true)
    expect(isBookkeepingSql('INSERT INTO "query_logs" VALUES (1)')).toBe(true)
    expect(isBookkeepingSql('SELECT * FROM users')).toBe(false)

    // Repeated INSERTs are NOT N+1, while repeated WITH/SELECT reads ARE N+1
    const report = analyzeQueries([
      { sql: 'INSERT INTO logs (msg) VALUES (\'a\')', duration: 1 },
      { sql: 'INSERT INTO logs (msg) VALUES (\'b\')', duration: 1 },
      { sql: 'INSERT INTO logs (msg) VALUES (\'c\')', duration: 1 },
      { sql: 'WITH cte AS (SELECT 1) SELECT * FROM cte WHERE id = 1', duration: 5 },
      { sql: 'WITH cte AS (SELECT 1) SELECT * FROM cte WHERE id = 2', duration: 5 },
      { sql: 'WITH cte AS (SELECT 1) SELECT * FROM cte WHERE id = 3', duration: 5 },
    ], { slowThresholdMs: 50, nPlusOneThreshold: 3 })
    expect(report.nPlusOne).toHaveLength(1)
    expect(report.nPlusOne[0]!.count).toBe(3)

    // Collection bag cap + finished lock
    const cfg = resolveDebugbarConfig({ queries: { maxQueries: 2 } })
    const col = new Collection(new Request('http://localhost:3000/items'), 'api', cfg)
    const hooks = createQueryHooks({ current: () => col, config: cfg })

    hooks.onQueryEnd({ sql: 'PRAGMA busy_timeout = 5000', durationMs: 1 }) // ignored
    hooks.onQueryEnd({ sql: 'SELECT 1', durationMs: 2 })
    hooks.onQueryEnd({ sql: 'SELECT 2', durationMs: 3 })
    hooks.onQueryEnd({ sql: 'SELECT 3', durationMs: 4 }) // dropped
    expect(col.list('queries')).toHaveLength(2)
    expect(col.dropped('queries')).toBe(1)

    col.finished = true
    hooks.onQueryEnd({ sql: 'SELECT 4', durationMs: 5 })
    expect(col.dropped('queries')).toBe(1)
  })

  test('Pulse recorder resists NaN/Infinity exception counts, enforces ring caps, sanitizes URLs/text, and hydrates from SQLite', () => {
    const dir = makeTempDir('stacks-pulse-')
    const dbPath = join(dir, 'pulse.sqlite')

    const pulse = createPulseRecorder({
      slowRequestMs: 100,
      maxEntriesPerBucket: 3,
      sqlitePath: dbPath,
    })

    // Non-finite and negative exception counts must NOT poison totalExceptions or record.count
    pulse.recordException({ name: 'TypeError', message: 'Bearer tok_abc user@example.com', count: Number.NaN })
    pulse.recordException({ name: 'TypeError', message: 'Bearer tok_abc user@example.com', count: Number.POSITIVE_INFINITY })
    pulse.recordException({ name: 'TypeError', message: 'Bearer tok_abc user@example.com', count: -10 })
    const ex = pulse.exceptions()
    expect(ex).toHaveLength(1)
    expect(ex[0]!.count).toBe(3)
    expect(ex[0]!.message).not.toContain('tok_abc')
    expect(ex[0]!.message).not.toContain('user@example.com')
    expect(pulse.snapshot().totals.exceptions).toBe(3)

    // Ring buffer retains only maxEntriesPerBucket newest slow requests
    for (let i = 1; i <= 5; i++) {
      pulse.recordRequest({ method: 'GET', path: `/slow/${i}`, status: 200, durationMs: 100 * i })
    }
    expect(pulse.slowRequests()).toHaveLength(3)
    expect(pulse.slowRequests().map(r => r.durationMs)).toEqual([500, 400, 300])

    // Dynamic shrink via configure()
    pulse.configure({ maxEntriesPerBucket: 2 })
    expect(pulse.slowRequests()).toHaveLength(2)

    // Disabled recorder is a no-op
    pulse.configure({ enabled: false })
    pulse.recordRequest({ method: 'GET', path: '/ignored', status: 500, durationMs: 9999 })
    expect(pulse.snapshot().totals.requests).toBe(5)

    // URL and text sanitization
    expect(sanitizePulseUrl('https://alice:pw@api.example.com/v1/user@test.com?api_key=123&q=foo')).toEqual({
      url: `https://api.example.com/v1/${REDACTED}?api_key=${REDACTED}&q=${REDACTED}`,
      host: 'api.example.com',
    })
    expect(sanitizePulseText('password=hunter2 and email=bob@corp.io')).not.toContain('hunter2')
    expect(sanitizePulseText('password=hunter2 and email=bob@corp.io')).not.toContain('bob@corp.io')

    pulse.close()

    // Re-open from SQLite and verify persisted slow events hydrated cleanly
    const rehydrated = createPulseRecorder({ sqlitePath: dbPath, maxEntriesPerBucket: 10 })
    expect(rehydrated.slowRequests().length).toBeGreaterThanOrEqual(3)
    expect(rehydrated.exceptions()).toHaveLength(1)
    rehydrated.close()
  })

  test('DebugbarStore rejects traversal IDs, prunes beyond maxRequests, and handles NaN list limit safely', async () => {
    const dir = makeTempDir('stacks-debugbar-store-')
    const store = createStore({ directory: dir, maxRequests: 3 })

    const makeRecord = (id: string): DebugbarRecord => ({
      id,
      version: 1,
      process: 'api',
      kind: 'api',
      startedAt: new Date().toISOString(),
      duration: 12,
      summary: { method: 'GET', path: '/ok', status: 200, duration: 12, queries: 0, exceptions: 0 },
      sections: {},
    })

    // Traversal IDs are ignored on write and return null on read
    await store.write(makeRecord('../escape'))
    expect(await store.read('../escape')).toBeNull()

    // Write 5 records with monotonically increasing timestamps -> cap prunes oldest down to 3
    const ids: string[] = []
    for (let i = 0; i < 5; i++) {
      const id = createRecordId(Date.now() + i * 10)
      ids.push(id)
      await store.write(makeRecord(id))
    }
    await store.flush()

    const listed = await store.list(Number.NaN)
    expect(listed).toHaveLength(3)
    // Newest 3 survive
    expect(listed.map(r => r.id)).toEqual([ids[4]!, ids[3]!, ids[2]!])
    expect(await store.read(ids[0]!)).toBeNull()
    expect(await store.read(ids[4]!)).not.toBeNull()

    await store.clear()
    expect(await store.list()).toEqual([])
  })
})
