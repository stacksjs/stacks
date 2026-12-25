import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configureOrm as rawConfigureOrm, releaseOrm as rawReleaseOrm } from 'bun-query-builder'
import { config, configureOrm, createQueryBuilder, getDatabase, releaseOrm, resetConnection, setConfig } from '../src/index'

const originalDialect = config.dialect
const originalDatabase = { ...config.database }
const dir = mkdtempSync(join(tmpdir(), 'stacks-qb-shared-'))
const fileA = join(dir, 'a.sqlite')
const fileB = join(dir, 'b.sqlite')

afterAll(() => {
  releaseOrm()
  rawReleaseOrm()
  resetConnection()
  setConfig({ dialect: originalDialect, database: originalDatabase } as never)
  rmSync(dir, { recursive: true, force: true })
})

describe('shared file-backed SQLite handle (stacksjs/stacks#3757)', () => {
  it('shares the query builder SQLite handle with the model executor and re-binds across resetConnection()', () => {
    setConfig({ dialect: 'sqlite', database: { database: fileA } })
    const qb1 = createQueryBuilder() as unknown as { sql?: { _wrapper?: { database?: unknown } } }
    const raw1 = qb1.sql?._wrapper?.database
    expect(raw1).toBeDefined()
    expect(getDatabase()).toBe(raw1)

    // Explicit configureOrm() targeting the same file reuses the active builder handle.
    configureOrm({ database: fileA })
    expect(getDatabase()).toBe(raw1)

    // resetConnection() releases the auto-shared handle and opens a fresh shared handle next.
    resetConnection()
    const qb2 = createQueryBuilder() as unknown as { sql?: { _wrapper?: { database?: unknown } } }
    const raw2 = qb2.sql?._wrapper?.database
    expect(raw2).toBeDefined()
    expect(raw2).not.toBe(raw1)
    expect(getDatabase()).toBe(raw2)
  })

  it('releases the auto-shared SQLite binding when switching dialect or SQLite file via setConfig()', () => {
    setConfig({ dialect: 'sqlite', database: { database: fileA } })
    const qbA = createQueryBuilder() as unknown as { sql?: { _wrapper?: { database?: unknown } } }
    const rawA = qbA.sql?._wrapper?.database
    expect(getDatabase()).toBe(rawA)

    // Switching to another SQLite file must not stay pinned to fileA.
    setConfig({ dialect: 'sqlite', database: { database: fileB } })
    const qbB = createQueryBuilder() as unknown as { sql?: { _wrapper?: { database?: unknown } } }
    const rawB = qbB.sql?._wrapper?.database
    expect(rawB).not.toBe(rawA)
    expect(getDatabase()).toBe(rawB)

    // Switching to postgres must release the auto-shared SQLite override.
    setConfig({ dialect: 'postgres', database: { database: 'pg_switch_check' } })
    expect(() => getDatabase()).toThrow(/sqlite dialect/i)
  })

  it('does not overwrite an explicit :memory: configureOrm() override (even from raw bun-query-builder)', () => {
    setConfig({ dialect: 'sqlite', database: { database: fileA } })
    rawConfigureOrm({ database: ':memory:' })
    const memDb = getDatabase()

    try {
      memDb.run('CREATE TABLE mem_isolated_3757 (id INTEGER PRIMARY KEY)')
      const qb = createQueryBuilder() as unknown as { sql?: { _wrapper?: { database?: unknown } } }
      expect(qb.sql?._wrapper?.database).not.toBe(memDb)
      expect(getDatabase()).toBe(memDb)
      expect(getDatabase().query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mem_isolated_3757'").get()).toEqual({ name: 'mem_isolated_3757' })
    }
    finally {
      rawReleaseOrm()
    }
  })
})
