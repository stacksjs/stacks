// Named connections: a second database declared in `config/database.ts`
// next to the default one, queried through `db.connection(name)`, optionally
// read-only, and swappable at runtime (stacksjs/stacks#3574).

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Database as SqliteDatabase } from 'bun:sqlite'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  closeNamedConnections,
  isReadOnlyConnection,
  isReadOnlyStatement,
  namedConnection,
  namedConnectionConfig,
  namedConnections,
  NamedConnectionError,
  networkDatabase,
  openConnection,
  openSqliteFile,
  pragmaStatements,
  ReadOnlyConnectionError,
  reopenConnection,
} from '../src/named-connections'
import { db, ensureDatabaseConfigLoaded, initializeDbConfig, resolvedDatabaseConfig } from '../src/utils'

const dir = mkdtempSync(join(tmpdir(), 'stacks-named-connections-'))
const releaseOne = join(dir, 'addresses-1.sqlite')
const releaseTwo = join(dir, 'addresses-2.sqlite')
const scratch = join(dir, 'scratch.sqlite')

function seed(path: string, label: string, rows = 3): void {
  const file = new SqliteDatabase(path, { create: true })
  file.run('CREATE TABLE streets (id INTEGER PRIMARY KEY, name TEXT NOT NULL)')
  const insert = file.prepare('INSERT INTO streets (name) VALUES (?)')
  for (let i = 1; i <= rows; i++)
    insert.run(`${label} street ${i}`)
  file.close()
}

let previous: ReturnType<typeof resolvedDatabaseConfig>

beforeAll(async () => {
  // The app config loads in the background; let it land first so it cannot
  // replace the connections declared here mid-run.
  await ensureDatabaseConfigLoaded()
  seed(releaseOne, 'one')
  seed(releaseTwo, 'two', 5)
  previous = resolvedDatabaseConfig()
  initializeDbConfig({
    database: {
      default: 'sqlite',
      connections: {
        ...previous.connections,
        addresses: { driver: 'sqlite', database: releaseOne, readonly: true, pragmas: { mmap_size: 1_048_576 } },
        scratch: { driver: 'sqlite', database: scratch },
      } as never,
    },
  })
})

afterAll(async () => {
  await closeNamedConnections()
  initializeDbConfig({ database: { default: previous.driver, connections: previous.connections } })
  rmSync(dir, { recursive: true, force: true })
})

describe('configuration', () => {
  test('named connections are found next to the driver-keyed ones', () => {
    const named = namedConnections()
    expect(Object.keys(named).sort()).toEqual(['addresses', 'scratch'])
    expect(named.addresses?.readonly).toBe(true)
    expect(named.scratch?.readonly).toBe(false)
    expect(isReadOnlyConnection('addresses')).toBe(true)
    expect(isReadOnlyConnection('sqlite')).toBe(false)
  })

  test('the default connection is unaffected', () => {
    expect(resolvedDatabaseConfig().driver).toBe('sqlite')
    expect(resolvedDatabaseConfig().connections.sqlite.database).toBe(previous.connections.sqlite.database)
  })

  test('unknown and built-in names fail clearly', () => {
    expect(() => namedConnectionConfig('nope')).toThrow(NamedConnectionError)
    expect(() => namedConnectionConfig('nope')).toThrow(/defined: addresses, scratch/)
    expect(() => namedConnectionConfig('sqlite')).toThrow(/built-in connection/)
  })

  test('immutable implies read-only and PRAGMAs render safely', () => {
    expect(pragmaStatements({ immutable: true, pragmas: { mmap_size: 268435456, journal_mode: 'off' } })).toEqual([
      'PRAGMA mmap_size = 268435456',
      'PRAGMA journal_mode = off',
      'PRAGMA query_only = ON',
    ])
    expect(() => pragmaStatements({ pragmas: { 'x; DROP TABLE t': 1 } })).toThrow(NamedConnectionError)
  })
})

describe('statement classification', () => {
  test('reads', () => {
    for (const sql of ['SELECT 1', '  -- c\n select * from t', 'WITH x AS (SELECT 1) SELECT * FROM x', 'PRAGMA table_info(t)', 'EXPLAIN QUERY PLAN SELECT 1', 'BEGIN', 'COMMIT', 'SELECT \'DELETE\' AS word'])
      expect(isReadOnlyStatement(sql)).toBe(true)
  })

  test('writes', () => {
    for (const sql of ['INSERT INTO t VALUES (1)', 'update t set a = 1', 'DELETE FROM t', 'WITH x AS (SELECT 1) DELETE FROM t', 'PRAGMA user_version = 3', 'CREATE TABLE x (a)', 'BEGIN IMMEDIATE', 'VACUUM', 'ATTACH \'f\' AS g'])
      expect(isReadOnlyStatement(sql)).toBe(false)
  })
})

describe('db.connection()', () => {
  test('queries the named file, not the default database', async () => {
    await openConnection('addresses')
    const rows = await db.connection('addresses').selectFrom('streets').orderBy('id', 'asc').get() as Array<{ name: string }>
    expect(rows.map(row => row.name)).toEqual(['one street 1', 'one street 2', 'one street 3'])
    const first = await namedConnection('addresses').unsafe('SELECT count(*) AS c FROM streets')
    expect((first as Array<{ c: number }>)[0]?.c).toBe(3)
  })

  test('applies the configured PRAGMAs, query_only included', async () => {
    const [mmap] = await db.connection('addresses').unsafe('PRAGMA mmap_size') as Array<{ mmap_size: number }>
    expect(mmap?.mmap_size).toBe(1_048_576)
    const [queryOnly] = await db.connection('addresses').unsafe('PRAGMA query_only') as Array<{ query_only: number }>
    expect(queryOnly?.query_only).toBe(1)
  })

  test('refuses writes with a typed error before touching the file', async () => {
    const addresses = db.connection('addresses')
    expect(() => addresses.insertInto('streets')).toThrow(ReadOnlyConnectionError)
    expect(() => addresses.updateTable('streets')).toThrow(ReadOnlyConnectionError)
    expect(() => addresses.deleteFrom('streets')).toThrow(ReadOnlyConnectionError)
    expect(() => addresses.unsafe('DELETE FROM streets')).toThrow(ReadOnlyConnectionError)
    expect(() => addresses.unsafe('DROP TABLE streets')).toThrow(ReadOnlyConnectionError)

    const file = new SqliteDatabase(releaseOne, { readonly: true })
    expect((file.query('SELECT count(*) AS c FROM streets').get() as { c: number }).c).toBe(3)
    file.close()
  })

  test('a writable named connection writes to its own file', async () => {
    const scratchDb = db.connection('scratch')
    await scratchDb.unsafe('CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, body TEXT)')
    await scratchDb.insertInto('notes').values({ body: 'hello' }).execute()
    const rows = await scratchDb.selectFrom('notes').get() as Array<{ body: string }>
    expect(rows.map(row => row.body)).toEqual(['hello'])
  })

  test('opens lazily on first use', async () => {
    await closeNamedConnections()
    const rows = await db.connection('addresses').selectFrom('streets').get()
    expect(rows).toHaveLength(3)
  })
})

describe('reopenConnection()', () => {
  test('swaps the file under concurrent reads without a failed query', async () => {
    const addresses = db.connection('addresses')
    const reads: Array<Promise<unknown[]>> = []
    for (let i = 0; i < 50; i++)
      reads.push(addresses.selectFrom('streets').get() as Promise<unknown[]>)
    const swap = reopenConnection('addresses', { database: releaseTwo })
    for (let i = 0; i < 50; i++)
      reads.push(addresses.selectFrom('streets').get() as Promise<unknown[]>)
    await swap

    const results = await Promise.allSettled(reads)
    expect(results.filter(result => result.status === 'rejected')).toEqual([])
    for (const result of results)
      expect([3, 5]).toContain((result as PromiseFulfilledResult<unknown[]>).value.length)

    // Everything issued after the swap sees the new release.
    expect(await addresses.selectFrom('streets').get()).toHaveLength(5)
    expect(namedConnectionConfig('addresses').readonly).toBe(true)
    expect(() => addresses.unsafe('DELETE FROM streets')).toThrow(ReadOnlyConnectionError)
  })

  test('a missing replacement leaves the current file serving', async () => {
    await expect(reopenConnection('addresses', { database: join(dir, 'missing.sqlite') })).rejects.toThrow()
    expect(await db.connection('addresses').selectFrom('streets').get()).toHaveLength(5)
  })
})

describe('openSqliteFile()', () => {
  test('opens a read-only, immutable handle for worker threads', () => {
    const file = openSqliteFile({ database: releaseOne, immutable: true, pragmas: { cache_size: -2000 } })
    expect((file.query('SELECT count(*) AS c FROM streets').get() as { c: number }).c).toBe(3)
    expect(() => file.run('DELETE FROM streets')).toThrow()
    file.close()
  })

  test('opens an immutable file whose path needs escaping in a URI', () => {
    const awkward = join(dir, 'release #1 ?.sqlite')
    copyFileSync(releaseOne, awkward)
    const file = openSqliteFile({ database: awkward, immutable: true })
    expect((file.query('SELECT count(*) AS c FROM streets').get() as { c: number }).c).toBe(3)
    file.close()
  })
})

describe('an immutable named connection', () => {
  test('opens through the query builder, read-only', async () => {
    const { createConnection } = await import('../src/named-connections')
    const frozen = createConnection('frozen', { driver: 'sqlite', database: releaseOne, immutable: true })
    await frozen.ready()
    expect(await frozen.builder.selectFrom('streets').get()).toHaveLength(3)
    expect(() => frozen.builder.unsafe('DELETE FROM streets')).toThrow(ReadOnlyConnectionError)
    await frozen.close()
  })
})

describe('createSqliteDatabase() with read-only options', () => {
  test('gets its own guarded handle and leaves the default connection alone', async () => {
    const { createSqliteDatabase } = await import('../src/database')
    const addresses = createSqliteDatabase(releaseOne, { readonly: true, pragmas: { cache_size: -4000 } })
    expect(await addresses.query.selectFrom('streets').get()).toHaveLength(3)
    expect(() => addresses.query.insertInto('streets')).toThrow(ReadOnlyConnectionError)
    await addresses.close()
    expect(addresses.isInitialized).toBe(false)
    // The process-wide facade still answers after closing the standalone handle.
    expect(await db.unsafe('SELECT 1 AS one')).toEqual([{ one: 1 }])
  })
})

describe('networkDatabase()', () => {
  // Bun SQL lets PGDATABASE override a URL's path, so the database is passed explicitly.
  test('names the configured database, or the one in the URL', () => {
    expect(networkDatabase({ name: 'a', driver: 'postgres', database: 'maps' } as never)).toBe('maps')
    expect(networkDatabase({ name: 'b', driver: 'postgres', url: 'postgres://u:p@127.0.0.1:5433/addr%20book?sslmode=disable' } as never)).toBe('addr book')
    expect(networkDatabase({ name: 'c', driver: 'mysql', url: 'mysql://u@127.0.0.1:3307/' } as never)).toBeUndefined()
  })
})
