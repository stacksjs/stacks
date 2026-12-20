import { describe, expect, test } from 'bun:test'
import { mutationCount } from '../src/affected-rows'
import { auditDdlSql, formatDdlConstraintError } from '../src/ddl-constraints'
import {
  dialectCapabilities,
  indexSqlForDialect,
  isDuplicateColumnError,
  isDuplicateIndexError,
  isKnownDialect,
  isLibsqlDriver,
  isVitessSharded,
  normalizeDatabaseDriver,
  setConfiguredDatabaseDriver,
  toSqlIntrospectionDialect,
} from '../src/dialect'
import { getConnectionString, validateDriverConfig } from '../src/driver-config'
import { sqliteFilePath } from '../src/drivers/sqlite-path'
import { classifyMigrationSql, stripSqlNoise } from '../src/migration-dialect'
import { duplicateMigrationOrdinals, migrationNameOrdinal, nextMigrationOrdinal } from '../src/migration-names'
import {
  isSensitiveName,
  looksLikeCredential,
  parseCaptureBindings,
  parseSensitiveColumn,
  REDACTED_BINDING,
} from '../src/query-log-bindings'
import { normalizeQuery, parseQuery } from '../src/query-parser'
import { assertSqlIdentifier, lockRow, lockRows } from '../src/row-lock'
import { addColumnSafely, backfillInBatches, renameColumnSafely } from '../src/safe-migrations'
import { parseSqlDate, parseSqlDateTime, sqlDateTime, sqlDateTimeInput, sqlHelpers } from '../src/sql-helpers'
import { enumTypesCreatedBy, guardedBlockStatements, sqlStatementsOf } from '../src/sql-statements'
import {
  __pendingAfterCommitCount,
  enqueueAfterCommit,
  isInTransaction,
  runInTransactionScope,
} from '../src/transaction-context'
import { readCommittedTransactionOptions, sqliteWriteOptions } from '../src/transaction-options'

describe('@stacksjs/database round-2 hardening edge cases', () => {
  describe('SQL datetime/date parsing and dialect rendering', () => {
    test('parseSqlDateTime handles PostgreSQL 2-digit hour offsets, spaced offsets, and fractional microseconds', () => {
      const pgUtc = parseSqlDateTime('2026-08-04 01:52:47+00')
      expect(pgUtc?.toISOString()).toBe('2026-08-04T01:52:47.000Z')

      const pgNeg = parseSqlDateTime('2026-08-04 01:52:47-07')
      expect(pgNeg?.toISOString()).toBe('2026-08-04T08:52:47.000Z')

      const pgMicro = parseSqlDateTime('2026-08-04 01:52:47.123456+00')
      expect(pgMicro?.toISOString()).toBe('2026-08-04T01:52:47.123Z')

      const pgSpaced = parseSqlDateTime('2026-08-04 01:52:47 +02:00')
      expect(pgSpaced?.toISOString()).toBe('2026-08-03T23:52:47.000Z')

      // What String(date) makes of a Date names its own zone: no UTC `Z` is added to it.
      const stringified = parseSqlDateTime('Sun Dec 20 2026 06:46:24 GMT-0800 (Pacific Standard Time)')
      expect(stringified?.toISOString()).toBe('2026-12-20T14:46:24.000Z')
      const round = new Date('2026-12-20T14:46:24.000Z')
      expect(parseSqlDateTime(String(round))?.toISOString()).toBe(round.toISOString())

      // Bare YYYY-MM-DD date must not misinterpret the day (`-15`) as a 2-digit timezone offset!
      const bareDate = parseSqlDateTime('2024-06-15')
      expect(bareDate?.toISOString()).toBe('2024-06-15T00:00:00.000Z')

      // Invalid / empty inputs fail closed with null
      for (const bad of [null, undefined, '', '   ', 'not-a-date', new Date('invalid'), Number.NaN, {}])
        expect(parseSqlDateTime(bad)).toBeNull()
    })

    test('sqlDateTimeInput handles negative pre-1970 unix seconds & ms, empty clear values, and invalid pass-through', () => {
      expect(sqlDateTimeInput(-86400)).toBe('1969-12-31T00:00:00.000')
      expect(sqlDateTimeInput(-1_000_000_000_000)).toBe('1938-04-24T22:13:20.000')
      expect(sqlDateTimeInput('-86400')).toBe('1969-12-31T00:00:00.000')
      expect(sqlDateTimeInput(0)).toBe('1970-01-01T00:00:00.000')
      expect(sqlDateTimeInput('')).toBeNull()
      expect(sqlDateTimeInput(null)).toBeNull()
      expect(sqlDateTimeInput(undefined)).toBeUndefined()
      expect(sqlDateTimeInput('not-a-date')).toBe('not-a-date')
      expect(sqlDateTime(new Date('2026-01-02T03:04:05.678Z'))).toBe('2026-01-02T03:04:05.678')
    })

    test('parseSqlDate rejects impossible calendar dates and handles local/UTC Date objects', () => {
      expect(parseSqlDate('2024-02-29')).toBe('2024-02-29')
      expect(parseSqlDate('2026-02-29')).toBeNull()
      expect(parseSqlDate('2026-02-31 00:00:00')).toBeNull()
      expect(parseSqlDate(new Date('invalid'))).toBeNull()
      expect(parseSqlDate(new Date('2026-06-15T14:30:00.000Z'))).toBe('2026-06-15')
    })

    test('dialect capability matrix, Vitess sharded/unsharded split, and index DDL rewriting', () => {
      expect(normalizeDatabaseDriver('libsql')).toBe('turso')
      expect(isLibsqlDriver('libsql')).toBe(true)
      expect(isLibsqlDriver('turso')).toBe(true)
      expect(isLibsqlDriver('sqlite')).toBe(false)
      expect(isKnownDialect('libsql')).toBe(true)
      expect(isKnownDialect('oracle')).toBe(false)
      expect(toSqlIntrospectionDialect('oracle')).toBe('other')
      expect(toSqlIntrospectionDialect('vitess')).toBe('mysql')

      expect(isVitessSharded('0')).toBe(false)
      expect(isVitessSharded('off')).toBe(false)
      expect(isVitessSharded('true')).toBe(true)

      const shardedVt = dialectCapabilities('vitess', { vitessSharded: true })
      expect(shardedVt.supportsForeignKeys).toBe(false)
      expect(shardedVt.supportsAutoIncrement).toBe(false)
      expect(sqlHelpers('vitess', { vitessSharded: true }).pkColumn).toBe('id BIGINT NOT NULL PRIMARY KEY')

      const unshardedVt = dialectCapabilities('vitess', { vitessSharded: false })
      expect(unshardedVt.supportsForeignKeys).toBe(true)
      expect(unshardedVt.supportsAutoIncrement).toBe(true)
      expect(unshardedVt.defaultPort).toBe(15306)

      expect(indexSqlForDialect('CREATE UNIQUE INDEX IF NOT EXISTS idx_u ON users(email)', 'mysql'))
        .toBe('CREATE UNIQUE INDEX idx_u ON users(email)')
      expect(indexSqlForDialect('CREATE INDEX IF NOT EXISTS idx_u ON users(email)', 'postgres'))
        .toBe('CREATE INDEX IF NOT EXISTS idx_u ON users(email)')
      expect(isDuplicateIndexError(new Error('Duplicate key name \'idx_u\''))).toBe(true)
      expect(isDuplicateColumnError(new Error('column "x" of relation "t" already exists'))).toBe(true)
    })
  })

  describe('SQL noise stripping, dollar-quote splitting, DDL audits & query parser', () => {
    test('stripSqlNoise does not prematurely close /*/ block comments and ignores markers inside strings/comments', () => {
      // /*/ opens a block comment; the matching */ is at the end
      const tricky = '/*/ AUTOINCREMENT BIGSERIAL FOREIGN KEY */ SELECT 1;'
      expect(classifyMigrationSql(tricky, '001.sql')).toEqual([])
      expect(auditDdlSql(tricky, '001.sql', 'vitess', { vitessSharded: true })).toEqual([])

      // Unterminated block comment blanks to EOF while preserving newlines
      const unterminated = 'SELECT 1;\n/* AUTOINCREMENT\nBIGSERIAL'
      const stripped = stripSqlNoise(unterminated)
      expect(stripped.split('\n')).toHaveLength(3)
      expect(stripped).not.toContain('AUTOINCREMENT')
      expect(stripped).not.toContain('BIGSERIAL')

      // Real DDL violation on sharded Vitess produces structured error output
      const violations = auditDdlSql(
        'CREATE TABLE t (id BIGINT AUTO_INCREMENT PRIMARY KEY, user_id BIGINT REFERENCES "users"("id"));\nCREATE INDEX IF NOT EXISTS idx_t ON t(user_id);',
        '002.sql',
        'vitess',
        { vitessSharded: true },
      )
      expect(violations.map(v => v.capability).sort()).toEqual(['autoIncrement', 'createIndexIfNotExists', 'foreignKeys'])
      const msg = formatDdlConstraintError({ total: 1, violations, empty: false }, 'vitess', '/migs')
      expect(msg).toContain('002.sql')
    })

    test('sqlStatementsOf preserves PostgreSQL dollar-quote tags containing digits ($v1$, $fn2$) and extracts enum types', () => {
      const sql = [
        '-- header comment',
        'DO $v1$ BEGIN CREATE TYPE "public"."order_state" AS ENUM (\'open\', \'done\');',
        '  EXCEPTION WHEN duplicate_object THEN null; END $v1$;',
        'CREATE TABLE orders (id SERIAL PRIMARY KEY, note TEXT DEFAULT \'$1; not a split\');',
      ].join('\n')

      const stmts = sqlStatementsOf(sql)
      expect(stmts).toHaveLength(2)
      expect(stmts[0]).toContain('DO $v1$ BEGIN')
      expect(stmts[0]).toContain('END $v1$')
      expect(enumTypesCreatedBy(stmts)).toEqual(new Set(['order_state']))

      const inner = guardedBlockStatements(stmts[0]!)
      expect(inner).toHaveLength(1)
      expect(inner?.[0]).toContain('CREATE TYPE')
    })

    test('parseQuery strips leading line/block comments and extracts quoted tables accurately', () => {
      const commented = '/* trace:123 */\n-- user lookup\nSELECT * FROM "Order Items" JOIN `products` ON products.id = "Order Items".product_id WHERE id = 42 AND qty = 5'
      const parsed = parseQuery(commented)
      expect(parsed.type).toBe('SELECT')
      expect(parsed.tables).toEqual(['Order Items', 'products'])
      expect(parsed.normalized).toContain('WHERE id = ? AND qty = ?')
      expect(normalizeQuery('SELECT * FROM items WHERE active = true AND deleted_at IS NULL'))
        .toBe('SELECT * FROM items WHERE active = ? AND deleted_at IS ?')
    })
  })

  describe('connection URL encoding, driver validation, sqlite path & migration ordinals', () => {
    test('getConnectionString encodes special credential chars, wraps IPv6 hosts, and handles query params', () => {
      const pgUrl = getConnectionString('postgres', {
        name: 'my/db',
        host: '2001:db8::1',
        port: 5432,
        username: 'user@org',
        password: 'p@ss:w/rd#1?2%3',
        sslMode: 'verify-full',
      })
      const parsed = new URL(pgUrl)
      expect(parsed.protocol).toBe('postgres:')
      expect(parsed.hostname).toBe('[2001:db8::1]')
      expect(decodeURIComponent(parsed.username)).toBe('user@org')
      expect(decodeURIComponent(parsed.password)).toBe('p@ss:w/rd#1?2%3')
      expect(decodeURIComponent(parsed.pathname.slice(1))).toBe('my/db')
      expect(parsed.searchParams.get('sslmode')).toBe('verify-full')

      // Bracketed IPv6 must not double-bracket
      const bracketed = getConnectionString('mysql', {
        name: 'app',
        host: '[::1]',
        port: 3306,
        username: 'root',
        password: '',
      })
      expect(new URL(bracketed).hostname).toBe('[::1]')

      // Vitess appends tabletType qualifier and ssl=true
      const vtUrl = getConnectionString('vitess', {
        name: 'commerce',
        host: 'vtgate.internal',
        tabletType: 'replica',
        ssl: true,
      })
      expect(vtUrl).toContain('/commerce%40replica?ssl=true')

      // SQLite :memory: vs file path
      expect(getConnectionString('sqlite', { database: ':memory:' })).toBe(':memory:')
      expect(getConnectionString('sqlite', { database: '/tmp/test.db' })).toBe('sqlite:///tmp/test.db')

      // validateDriverConfig handles null/undefined config without crashing
      expect(validateDriverConfig('sqlite', null as any).valid).toBe(false)
      expect(validateDriverConfig('turso', { url: 'ftp://bad' }).valid).toBe(false)
      expect(validateDriverConfig('turso', { url: 'libsql://db.turso.io' }).valid).toBe(true)

      // sqliteFilePath resolves relative paths against root and preserves absolute paths
      expect(sqliteFilePath(undefined, '/app')).toBe('/app/database/stacks.sqlite')
      expect(sqliteFilePath('tmp/test.sqlite', '/app')).toBe('/app/tmp/test.sqlite')
      expect(sqliteFilePath('/var/data/prod.sqlite', '/app')).toBe('/var/data/prod.sqlite')
    })

    test('migration ordinal math ignores timestamp ordinals in claimed set and detects leading-zero duplicates', () => {
      expect(migrationNameOrdinal('0000000042-create-users.sql')).toBe(42)
      expect(migrationNameOrdinal('no-number.sql')).toBeUndefined()

      // Timestamp ordinal in claimed set does NOT jump sequential counter, but IS skipped if collided
      expect(nextMigrationOrdinal(['0001-a.sql', '0002-b.sql'], ['0003-retired.sql', '1784267334-manual.sql'])).toBe(4)

      const dups = duplicateMigrationOrdinals(['0001-a.sql', '01-b.sql', '0002-c.sql', '0001-note.txt'])
      expect(dups).toEqual([{ ordinal: '0001', files: ['0001-a.sql', '01-b.sql'] }])
    })
  })

  describe('safe-migrations, row-lock, affected-rows, transaction-context & query-log-bindings', () => {
    test('safe-migrations rejects non-finite defaults, invalid batchSize, unsafe identifiers, and SQLite NOT NULL + NULL default', async () => {
      const executed: string[] = []
      const fakeDb = {
        async unsafe(sql: string) {
          executed.push(sql)
          return { changes: 0 }
        },
      } as any

      setConfiguredDatabaseDriver('sqlite')
      try {
        await expect(addColumnSafely(fakeDb, 'users', 'score', { type: 'INTEGER', defaultValue: Number.NaN })).rejects.toThrow(RangeError)
        await expect(addColumnSafely(fakeDb, 'users', 'score', { type: 'INTEGER', defaultValue: Number.POSITIVE_INFINITY })).rejects.toThrow(RangeError)
        await expect(addColumnSafely(fakeDb, 'users', 'bio', { type: 'TEXT', notNull: true, defaultValue: null })).rejects.toThrow(/non-null defaultValue/)
        await expect(addColumnSafely(fakeDb, 'users; DROP TABLE x', 'bio', { type: 'TEXT' })).rejects.toThrow(/unsafe identifier/)

        for (const badBatch of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])
          await expect(backfillInBatches(fakeDb, 'users', 'bio', 'x', badBatch)).rejects.toThrow(RangeError)

        // Valid -0 default normalizes to 0 and single quotes escape cleanly
        await addColumnSafely(fakeDb, 'users', 'label', { type: 'TEXT', notNull: true, defaultValue: 'it\'s ok' })
        await addColumnSafely(fakeDb, 'users', 'delta', { type: 'REAL', defaultValue: -0 })
        await renameColumnSafely(fakeDb, 'users', 'old_col', 'new_col', { type: 'TEXT', atomic: true })
        expect(executed).toEqual([
          'ALTER TABLE "users" ADD COLUMN "label" TEXT NOT NULL DEFAULT \'it\'\'s ok\'',
          'ALTER TABLE "users" ADD COLUMN "delta" REAL DEFAULT 0',
          'ALTER TABLE "users" RENAME COLUMN "old_col" TO "new_col"',
        ])
      }
      finally {
        setConfiguredDatabaseDriver(null)
      }
    })

    test('row-lock validates identifiers, deduplicates & sorts numeric keys, and rejects ambiguous multi-row locks', async () => {
      expect(() => assertSqlIdentifier('bad;name')).toThrow()
      const queries: Array<{ sql: string, params: unknown[] }> = []
      const fakeConn = {
        async unsafe(sql: string, params: unknown[] = []) {
          queries.push({ sql, params })
          if (sql.includes(' IN ('))
            return [{ id: 30 }, { id: 10 }]
          if (params.includes(999)) return [{ id: 1 }, { id: 2 }]
          return [{ id: params[0] }]
        },
      }

      await expect(lockRow(fakeConn, 'orders', {})).rejects.toThrow(/requires a scope/)
      await expect(lockRow(fakeConn, 'orders', { id: 999 })).rejects.toThrow(/unique scope/)
      await expect(lockRow(fakeConn, 'orders', { id: 1 }, { mode: 'share' as any })).rejects.toThrow(/Unsupported/)

      queries.length = 0
      const locked = await lockRows(fakeConn, 'orders', [30, '10', '010', 20], { scope: { tenant_id: 7 } })
      expect([...locked.keys()]).toEqual(['10', '20', '30'])
      expect(queries.map(q => q.params)).toEqual([[7, 10, 20, 30]])
      expect(queries[0]?.sql).toMatch(/ IN \(.*\) ORDER BY [`"]?id[`"]? ASC/)
      expect([...locked.values()]).toEqual([{ id: 10 }, undefined, { id: 30 }])

      await expect(lockRows(fakeConn, 'orders', [1], { key: 'id', scope: { id: 2 } })).rejects.toThrow(/cannot replace/)
      await expect(lockRows(fakeConn, 'orders', [-1])).rejects.toThrow(/Invalid row key/)
      await expect(lockRows(fakeConn, 'orders', ['0x10'])).rejects.toThrow(/numeric primary keys/)
    })

    test('mutationCount prioritizes affectedRows over MySQL count=0 and handles bigint, NaN, and arrays', () => {
      expect(mutationCount({ count: 0, affectedRows: 5 })).toBe(5)
      expect(mutationCount({ count: 3, affectedRows: null })).toBe(3)
      expect(mutationCount({ changes: 2 })).toBe(2)
      expect(mutationCount(4n)).toBe(4)
      expect(mutationCount(Number.NaN)).toBe(0)
      expect(mutationCount([{ numUpdatedRows: 2n }, { numDeletedRows: 3 }])).toBe(5)
      expect(sqliteWriteOptions('sqlite')).toEqual({ sqliteMode: 'immediate' })
      expect(sqliteWriteOptions('postgres')).toEqual({})
      expect(readCommittedTransactionOptions('postgres')).toEqual({ isolation: 'read committed' })
      expect(readCommittedTransactionOptions('mysql')).toEqual({ isolation: undefined })
    })

    test('transaction-context isolates failed savepoints, retries, and after-commit callback errors', async () => {
      const fired: string[] = []
      const errors: Array<{ idx: number, msg: string }> = []

      expect(isInTransaction()).toBe(false)
      expect(enqueueAfterCommit(() => { fired.push('outside') })).toBe(false)

      await runInTransactionScope(async () => {
        expect(isInTransaction()).toBe(true)
        enqueueAfterCommit(() => { fired.push('outer-before') })

        // Failed nested savepoint discards ONLY its own callbacks
        await expect(runInTransactionScope(async () => {
          enqueueAfterCommit(() => { fired.push('inner-rolled-back') })
          throw new Error('savepoint boom')
        })).rejects.toThrow('savepoint boom')

        // Successful nested savepoint defers until outermost commit
        await runInTransactionScope(async () => {
          enqueueAfterCommit(() => { throw new Error('hook-boom') })
          enqueueAfterCommit(() => { fired.push('inner-committed') })
        })

        expect(__pendingAfterCommitCount()).toBe(3)
        expect(fired).toEqual([])
      }, {
        onError: (err, index) => errors.push({ idx: index, msg: err instanceof Error ? err.message : String(err) }),
      })

      expect(fired).toEqual(['outer-before', 'inner-committed'])
      expect(errors).toEqual([{ idx: 1, msg: 'hook-boom' }])
    })

    test('query-log-bindings detects sensitive names, credentials, switches, and column specs accurately', () => {
      expect(REDACTED_BINDING).toBe('<redacted>')
      expect(isSensitiveName('rememberToken')).toBe(true)
      expect(isSensitiveName('api_key')).toBe(true)
      expect(isSensitiveName('shipping_pin')).toBe(true)
      expect(isSensitiveName('shipping')).toBe(false)

      expect(looksLikeCredential('$2b$10$abcdefghijklmnopqrstuv')).toBe(true)
      expect(looksLikeCredential(['sk', 'live', '1234567890abcdef'].join('_'))).toBe(true)
      expect(looksLikeCredential(['AKIA', 'IOSFODNN7EXAMPLE'].join(''))).toBe(true)
      expect(looksLikeCredential('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig')).toBe(true)
      expect(looksLikeCredential('just-a-normal-slug-without-mixed-case-or-digits')).toBe(false)

      expect(parseCaptureBindings('yes')).toBe(true)
      expect(parseCaptureBindings('OFF')).toBe(false)
      expect(parseCaptureBindings('  ')).toBeUndefined()
      expect(parseCaptureBindings('maybe')).toBeNull()

      expect(parseSensitiveColumn('"public"."Gift_Cards"."Code"')).toEqual({ table: 'gift_cards', column: 'code' })
      expect(parseSensitiveColumn('a.b.c.d')).toBeUndefined()
      expect(parseSensitiveColumn(123)).toBeUndefined()
    })
  })
})
