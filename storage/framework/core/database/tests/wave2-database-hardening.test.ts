import { Database } from 'bun:sqlite'
import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireMigrationLock } from '../src/migration-lock'
import { Outbox } from '../src/outbox'
import { splitSqlStatements } from '../src/rollback'
import { columnDefinitionsOf } from '../src/schema-align'
import { sqlStatementsOf } from '../src/sql-statements'
import { isReadOnlyRawSql } from '../src/utils'

describe('Wave 2 Database & Migrations Hardening (#79–#82, #90, #97–#99)', () => {
  it('#79: sqlStatementsOf treats backslash literally in SQLite/Postgres strings and handles $ tags in O(N)', () => {
    // SQLite/Postgres: backslash before closing quote does NOT escape the quote
    const stmts = sqlStatementsOf(`INSERT INTO paths VALUES ('C:\\tmp\\'); SELECT 1;`)
    expect(stmts).toEqual([`INSERT INTO paths VALUES ('C:\\tmp\\')`, 'SELECT 1'])

    // MySQL dialect: backslash DOES escape quotes
    const mysqlStmts = sqlStatementsOf(`INSERT INTO t VALUES ('it\\'s;fine'); SELECT 2;`, { dialect: 'mysql' })
    expect(mysqlStmts).toEqual([`INSERT INTO t VALUES ('it\\'s;fine')`, 'SELECT 2'])

    // Postgres E'...' escape string still supports backslash escapes
    const pgEsc = sqlStatementsOf(`INSERT INTO t VALUES (E'a\\';b'); SELECT 3;`, { dialect: 'postgres' })
    expect(pgEsc).toEqual([`INSERT INTO t VALUES (E'a\\';b')`, 'SELECT 3'])

    // Many $ signs do not trigger O(N²) slicing
    const manyDollars = `SELECT '${'$'.repeat(20_000)}'; SELECT $tag$a;b$tag$;`
    const parsed = sqlStatementsOf(manyDollars)
    expect(parsed).toHaveLength(2)
  })

  it('#80: Outbox.relay fences post-handler UPDATEs against reclaimed leases and ensureOutboxTable works safely inside a transaction', async () => {
    const mem = new Database(':memory:')
    try {
      await Outbox.ensureTable(mem)
      // Running ensureTable again inside an active SQLite transaction must not throw
      mem.run('BEGIN')
      await Outbox.ensureTable(mem)
      await Outbox.record({ topic: 'tx.test', payload: { ok: true } }, mem)
      mem.run('COMMIT')
      expect(await Outbox.pendingCount('tx.test', mem)).toBe(1)

      const t0 = new Date('2026-06-01T00:00:00.000Z')
      const msg = await Outbox.record({ topic: 'lease.fence', payload: { step: 1 }, availableAt: t0 }, mem)

      // Simulate worker 1 claiming the row, stalling, and worker 2 reclaiming & publishing/retrying it
      const res = await Outbox.relay({
        db: mem,
        topic: 'lease.fence',
        now: t0,
        leaseTimeoutMs: 5000,
        handler: async () => {
          // While worker 1 is mid-handler, simulate lease expiry + worker 2 taking attempt 2
          mem.run(
            `UPDATE outbox_messages SET status = 'processing', attempts = attempts + 1, locked_until = ? WHERE id = ?`,
            ['2026-06-01T00:01:00.000Z', msg.id],
          )
        },
      })

      // Worker 1's fenced UPDATE must match 0 rows, leaving worker 2's row intact in 'processing'
      expect(res.claimed).toBe(1)
      expect(res.published).toBe(0)
      const row = mem.query('SELECT status, attempts, locked_until FROM outbox_messages WHERE id = ?').get(msg.id) as {
        status: string
        attempts: number
        locked_until: string
      }
      expect(row.status).toBe('processing')
      expect(row.attempts).toBe(2)
      expect(row.locked_until).toBe('2026-06-01T00:01:00.000Z')
    }
    finally {
      mem.close()
    }
  })

  it('#81 & #90: splitSqlStatements preserves Postgres DO $$ blocks and runs in O(N)', () => {
    const sql = `
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'my_enum') THEN
          DROP TYPE my_enum;
        END IF;
      END $$;
      DROP TABLE IF EXISTS sample;
    `
    const stmts = splitSqlStatements(sql, { dialect: 'postgres' })
    expect(stmts).toHaveLength(2)
    expect(stmts[0]).toContain('DROP TYPE my_enum;')
    expect(stmts[1]).toBe('DROP TABLE IF EXISTS sample')
  })

  it('#82: migration-lock reserves dedicated pool connection via .sql.reserve() and SQLite release verifies ownership token', async () => {
    // 1. Pooled QueryBuilder with .sql.reserve()
    let reserved = false
    let sessionReleased = false
    const sessionCalls: string[] = []
    const fakePool = {
      unsafe: async () => { throw new Error('Should not run on unreserved pool') },
      sql: {
        reserve: async () => {
          reserved = true
          return {
            unsafe: async (q: string) => {
              sessionCalls.push(q)
              return [{ acquired: true }]
            },
            release: async () => {
              sessionReleased = true
            },
          }
        },
      },
    }

    const pgLock = await acquireMigrationLock('postgres', fakePool as any, { timeoutMs: 500 })
    expect(reserved).toBe(true)
    expect(sessionCalls.some(q => q.includes('pg_try_advisory_lock'))).toBe(true)
    await pgLock.release()
    expect(sessionCalls.some(q => q.includes('pg_advisory_unlock'))).toBe(true)
    expect(sessionReleased).toBe(true)

    // 2. SQLite lock release verifies ownership token and does not delete a peer's lock
    const dir = mkdtempSync(join(tmpdir(), 'stacks-w2-lock-'))
    const lockPath = join(dir, '.migration.lock')
    try {
      mkdirSync(dir, { recursive: true })
      const first = await acquireMigrationLock('sqlite', null, { sqliteLockPath: lockPath, timeoutMs: 500 })
      const firstBody = JSON.parse(readFileSync(lockPath, 'utf8')) as { token?: string }
      expect(typeof firstBody.token).toBe('string')

      // Overwrite lock file as if a peer reclaimed it with a new token
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, host: 'peer', token: 'peer-token', startedAt: new Date().toISOString() }))

      await first.release()
      // Peer's lock file MUST still exist!
      expect(existsSync(lockPath)).toBe(true)
      const afterBody = JSON.parse(readFileSync(lockPath, 'utf8')) as { token?: string }
      expect(afterBody.token).toBe('peer-token')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('#98: schema-align columnDefinitionsOf handles SQL comments and quoted parentheses', () => {
    const ddl = `
      CREATE TABLE orders (
        -- leading comment with (unbalanced paren
        id INTEGER PRIMARY KEY,
        status TEXT DEFAULT 'open (pending), ready', /* inline block comment, with comma */
        note TEXT DEFAULT 'a''b, c'
      );
    `
    const cols = columnDefinitionsOf(ddl)
    expect(cols.has('id')).toBe(true)
    expect(cols.has('status')).toBe(true)
    expect(cols.has('note')).toBe(true)
    expect(cols.size).toBe(3)
  })

  it('#99: isReadOnlyRawSql rejects FOR SHARE, locking functions, mutating PRAGMAs, and multi-statement writes', () => {
    expect(isReadOnlyRawSql('SELECT * FROM users WHERE id = 1')).toBe(true)
    expect(isReadOnlyRawSql('PRAGMA table_info(users)')).toBe(true)
    expect(isReadOnlyRawSql('WITH active AS (SELECT * FROM users) SELECT * FROM active')).toBe(true)

    // Reject locking / mutating reads
    expect(isReadOnlyRawSql('SELECT * FROM users FOR SHARE')).toBe(false)
    expect(isReadOnlyRawSql('SELECT * FROM users FOR KEY SHARE')).toBe(false)
    expect(isReadOnlyRawSql('SELECT * FROM users FOR NO KEY UPDATE')).toBe(false)
    expect(isReadOnlyRawSql('SELECT * FROM users LOCK IN SHARE MODE')).toBe(false)
    expect(isReadOnlyRawSql('SELECT pg_advisory_lock(1, 2)')).toBe(false)
    expect(isReadOnlyRawSql(`SELECT GET_LOCK('foo', 0)`)).toBe(false)
    expect(isReadOnlyRawSql(`SELECT nextval('users_id_seq')`)).toBe(false)
    // Reject multi-statement writes
    expect(isReadOnlyRawSql('SELECT 1; DELETE FROM users')).toBe(false)
    // Reject mutating PRAGMAs including function-call form
    expect(isReadOnlyRawSql('PRAGMA main.query_only(0)')).toBe(false)
    expect(isReadOnlyRawSql('PRAGMA journal_mode = WAL')).toBe(false)
  })
})
