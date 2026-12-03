// Synchronous prepared statements on SQLite connections (stacksjs/stacks#3630):
// a hot read path, such as a key lookup in a read-only data file, prepares once
// and runs without the query builder's per-call cost or an await.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Database as SqliteDatabase } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSqliteDatabase } from '../src/database'
import { closeNamedConnections, createConnection, prepareStatement, ReadOnlyConnectionError, reopenConnection } from '../src/named-connections'
import { ensureDatabaseConfigLoaded, initializeDbConfig, resolvedDatabaseConfig } from '../src/utils'

const dir = mkdtempSync(join(tmpdir(), 'stacks-prepared-'))
const releaseOne = join(dir, 'streets-1.sqlite')
const releaseTwo = join(dir, 'streets-2.sqlite')
const writable = join(dir, 'writable.sqlite')
// 2^62 + 1: past 2^53, so a JavaScript number cannot hold it exactly.
const BIG = 4_611_686_018_427_387_905n

function seed(path: string, label: string): void {
  const file = new SqliteDatabase(path, { create: true })
  file.run('CREATE TABLE street (id INTEGER PRIMARY KEY, name TEXT NOT NULL, hn BLOB)')
  const insert = file.prepare('INSERT INTO street (id, name, hn) VALUES (?, ?, ?)')
  insert.run(1, `${label} one`, new Uint8Array([1, 2, 3]))
  insert.run(2, `${label} two`, null)
  insert.run(BIG, `${label} big`, null)
  file.close()
}

let previous: ReturnType<typeof resolvedDatabaseConfig>

beforeAll(async () => {
  await ensureDatabaseConfigLoaded()
  seed(releaseOne, 'one')
  seed(releaseTwo, 'two')
  seed(writable, 'w')
  previous = resolvedDatabaseConfig()
  initializeDbConfig({
    database: {
      default: 'sqlite',
      connections: {
        ...previous.connections,
        streets: { driver: 'sqlite', database: releaseOne, readonly: true, pragmas: { mmap_size: 1_048_576 } },
      } as never,
    },
  })
})

afterAll(async () => {
  await closeNamedConnections()
  initializeDbConfig({ database: previous as never })
  rmSync(dir, { recursive: true, force: true })
})

describe('prepareStatement() on a named connection', () => {
  test('runs synchronously: get, all, values, iterate', () => {
    const byId = prepareStatement<{ name: string, hn: Uint8Array | null }>('streets', 'SELECT name, hn FROM street WHERE id = ?')
    const row = byId.get(1)
    expect(row).toEqual({ name: 'one one', hn: new Uint8Array([1, 2, 3]) })
    expect(byId.get(999)).toBeNull()
    const all = prepareStatement<{ id: number }>('streets', 'SELECT id FROM street WHERE id < ? ORDER BY id')
    expect(all.all(3)).toEqual([{ id: 1 }, { id: 2 }])
    expect(all.values(3)).toEqual([[1], [2]])
    expect([...all.iterate(3)].map(r => r.id)).toEqual([1, 2])
  })

  test('binds named parameters', () => {
    expect(prepareStatement<{ name: string }>('streets', 'SELECT name FROM street WHERE id = $id').get({ $id: 2 })).toEqual({ name: 'one two' })
  })

  test('safeIntegers round-trips 64-bit ids exactly', () => {
    const safe = prepareStatement<{ id: bigint }>('streets', 'SELECT id FROM street WHERE id = ?', { safeIntegers: true })
    const row = safe.get(BIG)
    expect(typeof row?.id).toBe('bigint')
    expect(row?.id).toBe(BIG)
    // Without it, the same id is rounded to the nearest double.
    const lossy = prepareStatement<{ id: number }>('streets', 'SELECT id FROM street WHERE name = ?')
    expect(BigInt(lossy.get('one big')!.id)).not.toBe(BIG)
  })

  test('a write on a read-only connection is refused before it reaches the file', () => {
    expect(() => prepareStatement('streets', 'UPDATE street SET name = ? WHERE id = 1')).toThrow(ReadOnlyConnectionError)
    expect(() => prepareStatement('streets', 'DELETE FROM street')).toThrow(ReadOnlyConnectionError)
    expect(prepareStatement<{ name: string }>('streets', 'SELECT name FROM street WHERE id = 1').get()?.name).toBe('one one')
  })

  test('a syntax error fails at prepare, not at first use', () => {
    expect(() => prepareStatement('streets', 'SELEC name FROM street')).toThrow()
  })

  test('statements re-prepare on the new file after a reopen', async () => {
    const byId = prepareStatement<{ name: string }>('streets', 'SELECT name FROM street WHERE id = ?')
    expect(byId.get(1)?.name).toBe('one one')
    await reopenConnection('streets', { database: releaseTwo })
    expect(byId.get(1)?.name).toBe('two one')
    await reopenConnection('streets', { database: releaseOne })
    expect(byId.get(1)?.name).toBe('one one')
  })

})

describe('Database#prepare()', () => {
  test('on a read-only file: reads, refuses writes, closes with the database', async () => {
    const addresses = createSqliteDatabase(releaseOne, { readonly: true })
    const byId = addresses.prepare<{ id: bigint, name: string }>('SELECT id, name FROM street WHERE id = ?', { safeIntegers: true })
    expect(byId.get(BIG)).toEqual({ id: BIG, name: 'one big' })
    expect(() => addresses.prepare('INSERT INTO street (name) VALUES (?)')).toThrow(ReadOnlyConnectionError)
    await addresses.close()
  })

  test('on a plain file: reads and writes on its own handle', async () => {
    const file = createSqliteDatabase(writable)
    file.prepare('INSERT INTO street (id, name) VALUES (?, ?)').run(10, 'added')
    expect(file.prepare<{ name: string }>('SELECT name FROM street WHERE id = ?').get(10)).toEqual({ name: 'added' })
    await file.close()
    const check = new SqliteDatabase(writable, { readonly: true })
    expect(check.query('SELECT name FROM street WHERE id = 10').get()).toEqual({ name: 'added' })
    check.close()
  })
})

describe('StandaloneConnection#prepare()', () => {
  test('reopens like a named connection', async () => {
    const connection = createConnection('standalone-streets', { driver: 'sqlite', database: releaseOne, readonly: true })
    const byId = connection.prepare<{ name: string }>('SELECT name FROM street WHERE id = ?')
    expect(byId.get(2)?.name).toBe('one two')
    await connection.reopen({ database: releaseTwo })
    expect(byId.get(2)?.name).toBe('two two')
    await connection.close()
  })
})
