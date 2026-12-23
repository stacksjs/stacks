import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configureOrm, releaseOrm } from 'bun-query-builder'
import { acquireDbConfigLock } from '@stacksjs/database'
import { db, ensureDatabaseConfigLoaded, initializeDbConfig, resolvedDatabaseConfig } from '@stacksjs/database/runtime'
import { setSearchEngineDriver, useDatabaseSearch } from '@stacksjs/search-engine'
import { defineModel } from '../src/define-model'

/**
 * The `database` search driver reads the table, where every other engine reads
 * the document the model chose to send. It has to show no more than they do.
 */

const dir = mkdtempSync(join(tmpdir(), 'stacks-search-visibility-'))
let release: () => void
let previous: ReturnType<typeof resolvedDatabaseConfig>

const table = { table: 'sv_people', primaryKey: 'id', autoIncrement: true } as const
const attributes = {
  fullName: { fillable: true },
  internal_note: { fillable: true, hidden: true },
  salary: { fillable: true },
}
const Declared: any = defineModel({ name: 'SvDeclared', ...table, attributes, traits: { useSoftDeletes: true, useSearch: { index: 'people_directory', displayable: ['id', 'fullName'], searchable: ['fullName', 'companyName'], sortable: ['fullName'], filterable: ['fullName'] } } } as const)
const Everything: any = defineModel({ name: 'SvEverything', ...table, attributes, traits: { useSoftDeletes: true, useSearch: { index: 'people_all' } } } as const)
const WithTrashed: any = defineModel({ name: 'SvTrashed', ...table, attributes, traits: { useSoftDeletes: true, useSearch: { index: 'people_trashed', softDelete: true } } } as const)

beforeAll(async () => {
  release = await acquireDbConfigLock()
  await ensureDatabaseConfigLoaded()
  previous = resolvedDatabaseConfig()
  const database = join(dir, 'search.sqlite')
  initializeDbConfig({ database: { default: 'sqlite', connections: { ...previous.connections, sqlite: { database } }, queryLogging: { enabled: false } } })
  configureOrm({ database })
  await db.unsafe('CREATE TABLE sv_people (id INTEGER PRIMARY KEY AUTOINCREMENT, full_name TEXT, internal_note TEXT, salary INTEGER, deleted_at TEXT)').execute()
  await db.unsafe(`INSERT INTO sv_people (full_name, internal_note, salary, deleted_at) VALUES
    ('Ada Lovelace', 'on notice', 10, NULL), ('Alan Turing', 'fine', 20, NULL), ('Ada Gone', 'left', 30, '2026-01-01 00:00:00')`).execute()
  await setSearchEngineDriver('database')
})

afterAll(async () => {
  await setSearchEngineDriver(undefined)
  releaseOrm()
  initializeDbConfig({ database: { default: previous.driver, connections: previous.connections } })
  release()
  rmSync(dir, { recursive: true, force: true })
})

describe('database search shows what the model\'s document would', () => {
  test('finds rows under a custom index name, with only the declared fields and no deleted rows', async () => {
    expect(await Declared.search('ada').get()).toEqual([{ id: 1, full_name: 'Ada Lovelace' }])
    expect(await Declared.search('', { sort: ['fullName:desc'] }).get()).toEqual([{ id: 2, full_name: 'Alan Turing' }, { id: 1, full_name: 'Ada Lovelace' }])
    expect((await Declared.search('ada').paginate(1)).total).toBe(1)
  })

  test('leaves hidden columns out when no fields are declared', async () => {
    expect(await Everything.search('ada').get()).toEqual([{ id: 1, full_name: 'Ada Lovelace', salary: 10, deleted_at: null }])
  })

  test('does not match, filter or sort on a hidden column', async () => {
    expect(await Everything.search('notice').get()).toEqual([])
    expect(await Everything.search('notice', { query_by: 'internal_note' }).get()).toEqual([])
    await expect(Everything.search('').where({ internal_note: 'fine' }).get()).rejects.toThrow('hidden column')
    await expect(Everything.search('', { sort: ['internal_note:asc'] }).get()).rejects.toThrow('hidden column')
  })

  test('keeps deleted rows reachable for an index that includes them', async () => {
    const names = async (search: any) => (await search.get()).map((hit: any) => hit.full_name)
    expect(await names(WithTrashed.search('ada'))).toEqual(['Ada Lovelace'])
    expect(await names(WithTrashed.search('ada').withTrashed())).toEqual(['Ada Lovelace', 'Ada Gone'])
    expect(await names(WithTrashed.search('ada').onlyTrashed())).toEqual(['Ada Gone'])
  })

  test('applies to the driver used directly, single documents included', async () => {
    const driver = await useDatabaseSearch()
    expect((await driver.search('people_directory', { q: 'turing' })).hits).toEqual([{ id: 2, full_name: 'Alan Turing' }] as any)
    expect(await driver.getDocument('people_directory', 1)).toEqual({ id: 1, full_name: 'Ada Lovelace' })
    await expect(driver.getDocument('people_directory', 3)).rejects.toThrow('not found')
  })
})
