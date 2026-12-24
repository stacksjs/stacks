import { Database } from 'bun:sqlite'
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendHistory, clearHistory, readHistory } from '../src/index'
import { serveTinker } from '../src/protocol'
import { assertReadOnlySql, createTinkerSession } from '../src/session'

describe('Wave 2 Tinker Hardening (#100, #103, #108, #117, #122, #132)', () => {
  it('#100: assertReadOnlySql blocks schema-qualified & function-call PRAGMAs, handles #, \\\' & $$...$$', () => {
    // Allowed safe read-only PRAGMAs
    expect(() => assertReadOnlySql('PRAGMA table_info(users)')).not.toThrow()
    expect(() => assertReadOnlySql('PRAGMA main.table_info(users)')).not.toThrow()
    expect(() => assertReadOnlySql('PRAGMA journal_mode')).not.toThrow()
    expect(() => assertReadOnlySql('SELECT $$a; DELETE FROM users$$ AS body')).not.toThrow()
    expect(() => assertReadOnlySql('SELECT 1 # trailing mysql comment')).not.toThrow()

    // Blocked PRAGMA bypasses
    expect(() => assertReadOnlySql('PRAGMA main.query_only(0)')).toThrow(/PRAGMA/i)
    expect(() => assertReadOnlySql('PRAGMA query_only(0)')).toThrow(/PRAGMA/i)
    expect(() => assertReadOnlySql('PRAGMA main.writable_schema = ON')).toThrow(/PRAGMA/i)
    expect(() => assertReadOnlySql('PRAGMA main.wal_checkpoint(TRUNCATE)')).toThrow(/PRAGMA/i)
    expect(() => assertReadOnlySql('PRAGMA unknown_pragma')).toThrow(/PRAGMA/i)

    // Blocked locking & mutating functions
    expect(() => assertReadOnlySql('SELECT * FROM users FOR SHARE')).toThrow(/FOR UPDATE\/SHARE/i)
    expect(() => assertReadOnlySql('SELECT pg_advisory_lock(1, 2)')).toThrow(/mutating SQL function/i)

    // Blocked dialect-differential backslash quote smuggling
    expect(() => assertReadOnlySql(`SELECT 'a\\'; DROP TABLE users --'`)).toThrow(/multi-statement|mutating/i)
  })

  it('#103: serveTinker serializes pipelined evals in FIFO order and bounds op:exit against uncancellable promises', async () => {
    const frames: any[] = []
    async function* input() {
      yield `${JSON.stringify({ op: 'eval', id: 'e1', code: 'await new Promise(r => setTimeout(r, 30)); globalThis.__w2_order = ["e1"]; 1' })}\n`
      yield `${JSON.stringify({ op: 'eval', id: 'e2', code: 'globalThis.__w2_order.push("e2"); globalThis.__w2_order.join(",")' })}\n`
      yield `${JSON.stringify({ op: 'ping', id: 'p1' })}\n`
      yield `${JSON.stringify({ op: 'exit' })}\n`
    }

    const res = await serveTinker({
      boot: false,
      input: input(),
      write: (text) => {
        if (text.startsWith('\x1E'))
          frames.push(JSON.parse(text.slice(1)))
      },
    })
    expect(res.ok).toBe(true)
    const e2Result = frames.find(f => f.type === 'result' && f.id === 'e2')
    expect(e2Result?.value?.v).toBe('e1,e2')
    expect(frames.some(f => f.type === 'pong' && f.id === 'p1')).toBe(true)

    // Uncancellable promise on op:exit terminates within bounded deadline (< 1500ms) instead of spinning forever
    const start = performance.now()
    async function* hangingInput() {
      yield `${JSON.stringify({ op: 'eval', id: 'hang', code: 'await new Promise(() => {})' })}\n`
      yield `${JSON.stringify({ op: 'exit' })}\n`
    }
    await serveTinker({
      boot: false,
      input: hangingInput(),
      write: () => {},
    })
    expect(performance.now() - start).toBeLessThan(1500)
  })

  it('#108: enterDbGuards fails closed instead of silently permitting permanent writes when BEGIN/read-only fails', async () => {
    const brokenHandle = {
      exec: () => { throw new Error('driver does not support transactions') },
      query: () => ({ all: () => { throw new Error('driver does not support PRAGMA') } }),
    }
    const session = await createTinkerSession({
      boot: false,
      globals: { db: brokenHandle },
    })
    const sb = await session.evaluate('1 + 1', { sandbox: true })
    expect(sb.ok).toBe(false)
    expect(sb.rolledBack).toBeFalsy()

    const ro = await session.evaluate('1 + 1', { readOnly: true })
    expect(ro.ok).toBe(false)
  })

  it('#117: schema() works on Postgres-like information_schema without ? placeholders and batches SQLite counts', async () => {
    const queries: string[] = []
    const pgMock = {
      unsafe: (sql: string) => ({
        execute: async () => {
          queries.push(sql)
          if (sql.includes('sqlite_master'))
            throw new Error('relation "sqlite_master" does not exist')
          if (sql.includes('information_schema.tables'))
            return [{ name: 'users' }, { name: 'posts' }]
          if (sql.includes('information_schema.columns')) {
            expect(sql).not.toContain('?')
            return [
              { tbl: 'users', name: 'id', type: 'bigint', nullable: 'NO', dflt: null },
              { tbl: 'posts', name: 'title', type: 'text', nullable: 'YES', dflt: null },
            ]
          }
          return []
        },
      }),
    }
    const pgSession = await createTinkerSession({ boot: false, globals: { db: pgMock } })
    const pgTables = await pgSession.schema()
    expect(pgTables.map(t => t.name)).toEqual(['users', 'posts'])
    expect(pgTables[0]!.columns[0]!.name).toBe('id')
    expect(pgTables[1]!.columns[0]!.name).toBe('title')
    // Only 1 information_schema.columns query for both tables (no N+1)
    expect(queries.filter(q => q.includes('information_schema.columns'))).toHaveLength(1)

    // SQLite with real DB still reports rowCount cleanly via single UNION ALL
    const sqlite = new Database(':memory:')
    try {
      sqlite.run('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)')
      sqlite.run(`INSERT INTO items (name) VALUES ('a'), ('b'), ('c')`)
      const sqSession = await createTinkerSession({ boot: false, globals: { db: sqlite } })
      const sqTables = await sqSession.schema()
      expect(sqTables).toHaveLength(1)
      expect(sqTables[0]!.rowCount).toBe(3)
    }
    finally {
      sqlite.close()
    }
  })

  it('#122 & #132: appendHistory creates file with 0600 mode and trims only when exceeding historySize', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-w2-tinker-hist-'))
    const histPath = join(dir, 'history')
    try {
      for (let i = 1; i <= 5; i++)
        appendHistory(`cmd_${i}`, { historyFile: histPath, historySize: 3 })
      const mode = statSync(histPath).mode & 0o777
      expect(mode).toBe(0o600)
      expect(readHistory({ historyFile: histPath })).toEqual(['cmd_3', 'cmd_4', 'cmd_5'])
      clearHistory({ historyFile: histPath })
      expect(readHistory({ historyFile: histPath })).toEqual([])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('assertReadOnlySql blocks MySQL double-quote backslash smuggling', () => {
    expect(() => assertReadOnlySql('SELECT "\\""; DELETE FROM users; -- "')).toThrow()
  })

  it('enterDbGuards routes pooled sql() through reserved connection', async () => {
    const poolCalls: string[] = []
    const reservedCalls: string[] = []
    let released = false
    const reserved = {
      async unsafe(sql: string) {
        reservedCalls.push(sql)
        return sql.startsWith('SELECT') ? [{ ok: 1 }] : []
      },
      async release() {
        released = true
      },
    }
    const pool = {
      async unsafe(sql: string) {
        poolCalls.push(sql)
        return []
      },
      async reserve() {
        return reserved
      },
    }
    const session = await createTinkerSession({ boot: false, db: pool })
    try {
      const res = await session.sql('SELECT 1 AS ok', [], { sandbox: true })
      expect(res.sandboxed).toBe(true)
      expect(res.rolledBack).toBe(true)
      expect(res.rows).toEqual([{ ok: 1 }])
      expect(poolCalls).toEqual([])
      expect(reservedCalls).toContain('BEGIN')
      expect(reservedCalls).toContain('SELECT 1 AS ok')
      expect(reservedCalls).toContain('ROLLBACK')
      expect(released).toBe(true)
    }
    finally {
      session.dispose()
    }
  })
})
