import type { ModelsSection, QueriesSection } from '../src/types'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clearModelRegistry,
  config as qbConfig,
  createModel,
  createQueryBuilder,
  registerModel,
  releaseOrm,
  setConfig,
} from '@stacksjs/query-builder'
import { clientBundle, resetClientBundle } from '../src/assets'
import { beginCollection, bootDebugbar, finishCollection, shutdownDebugbar } from '../src/runtime'
import { runWithCollection } from '../src/context'

let storageDir: string

function resetDb(): void {
  setConfig({ dialect: 'sqlite', database: { database: ':memory:' }, hooks: undefined, models: undefined })
  releaseOrm()
  clearModelRegistry()
}

beforeEach(() => {
  storageDir = mkdtempSync(join(tmpdir(), 'stacks-debugbar-models-'))
  shutdownDebugbar()
  resetDb()
})

afterEach(() => {
  shutdownDebugbar()
  resetDb()
  rmSync(storageDir, { recursive: true, force: true })
})

describe('Debugbar non-SQLite/transactional queries and Models tab (#3532)', () => {
  test('captures SQLite standalone and transactional model queries once, plus hydrated model counts', async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'stacks-debugbar-sqlite-'))
    const dbFile = join(dbDir, 'app.sqlite')
    try {
      setConfig({ dialect: 'sqlite', database: { database: dbFile } })
      const qb = createQueryBuilder()
      qb.unsafe('CREATE TABLE authors (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)').execute()
      qb.unsafe('CREATE TABLE books (id INTEGER PRIMARY KEY AUTOINCREMENT, author_id INTEGER NOT NULL, title TEXT NOT NULL)').execute()

      const Author = createModel({
        name: 'Author',
        table: 'authors',
        hasMany: ['Book'],
        attributes: { name: { type: 'string', fillable: true } },
      } as const)
      const Book = createModel({
        name: 'Book',
        table: 'books',
        belongsTo: ['Author'],
        attributes: {
          author_id: { type: 'number', fillable: true },
          title: { type: 'string', fillable: true },
        },
      } as const)
      registerModel('Author', Author as any)
      registerModel('Book', Book as any)

      const runtime = bootDebugbar('api', {
        config: { enabled: true, storage: { path: storageDir }, queries: { nPlusOneThreshold: 3 } },
        env: { NODE_ENV: 'development', APP_ENV: 'local' },
      })!
      expect(runtime).toBeDefined()
      // Give async collector install (dynamic import) a tick to finish.
      await new Promise(resolve => setTimeout(resolve, 25))

      const request = new Request('http://127.0.0.1/books')
      const collection = beginCollection(runtime, request)

      runWithCollection(collection, () => {
        qb.transaction(() => {
          const author = Author.create({ name: 'Ursula' })
          Book.create({ author_id: author.get('id') as number, title: 'Earthsea' })
          Book.create({ author_id: author.get('id') as number, title: 'Left Hand' })
          Book.create({ author_id: author.get('id') as number, title: 'Dispossessed' })
          // Repeat a single-row lookup 3 times inside the transaction to trigger N+1 detection.
          Book.find(1)
          Book.find(2)
          Book.find(3)
        })

        // Standalone eager load outside the transaction.
        const loaded = Author.with('Book').get()
        expect(loaded).toHaveLength(1)
      })

      await finishCollection(runtime, collection, new Response('ok', { status: 200 }), 'api')
      const record = await runtime.store.read(collection.id)
      expect(record).not.toBeNull()

      const queries = record!.collectors.queries as QueriesSection
      // Transactional inserts + 3 transactional finds + 2 eager-load selects (no double counting!)
      const findStatements = queries.statements.filter(stmt => /WHERE\s+["`]?id["`]?\s*=/i.test(stmt.sql) && stmt.sql.includes('books'))
      expect(findStatements).toHaveLength(3)
      expect(queries.nPlusOne.length).toBeGreaterThanOrEqual(1)
      expect(queries.statements.some(stmt => stmt.sql.toUpperCase().includes('INSERT INTO') && stmt.sql.includes('books'))).toBe(true)

      const models = record!.collectors.models as ModelsSection
      // 3 transactional Book.find() + 1 Author + 3 eager-loaded Books = 7 hydrated models
      expect(models).toEqual({
        total: 7,
        models: [
          { model: 'Book', table: 'books', count: 6 },
          { model: 'Author', table: 'authors', count: 1 },
        ],
      })
      expect(record!.summary.models).toBe(7)
    }
    finally {
      rmSync(dbDir, { recursive: true, force: true })
    }
  })

  test('captures Postgres and MySQL standalone and transactional queries with N+1 detection', async () => {
    const runtime = bootDebugbar('api', {
      config: { enabled: true, storage: { path: storageDir }, queries: { nPlusOneThreshold: 3 } },
      env: { NODE_ENV: 'development', APP_ENV: 'local' },
    })!
    await new Promise(resolve => setTimeout(resolve, 25))

    const makeFakeSql = () => {
      const runner = Object.assign(
        (_strings: TemplateStringsArray, ..._values: unknown[]) => ({
          execute: async () => [{ id: 9, name: 'Widget' }],
          toString: () => 'SELECT * FROM widgets',
        }),
        {
          unsafe: (sql: string) => {
            const rows = sql.startsWith('INSERT') ? [{ id: 9 }] : [{ id: 9, name: 'Widget' }]
            const query = Promise.resolve(rows) as Promise<unknown[]> & { execute: () => Promise<unknown[]>, sql: string, toString: () => string }
            query.execute = () => Promise.resolve(rows)
            query.sql = sql
            query.toString = () => sql
            return query
          },
          begin: async (cb: (tx: unknown) => Promise<unknown>) => cb(runner),
        },
      )
      return runner
    }

    for (const dialect of ['postgres', 'mysql'] as const) {
      setConfig({ dialect, models: { execution: 'async' } })
      const fakeSql = makeFakeSql()
      const qb = createQueryBuilder({ sql: fakeSql as any })

      const request = new Request(`http://127.0.0.1/widgets/${dialect}`)
      const collection = beginCollection(runtime, request)

      await runWithCollection(collection, async () => {
        await qb.selectFrom('widgets').where({ id: 9 }).execute()
        await qb.transaction(async (tx) => {
          await tx.insertInto('widgets').values({ name: 'Tx Widget' }).execute()
          await tx.selectFrom('widgets').where({ id: 10 }).execute()
          await tx.selectFrom('widgets').where({ id: 11 }).execute()
        })
      })

      await finishCollection(runtime, collection, new Response('ok', { status: 200 }), 'api')
      const record = await runtime.store.read(collection.id)
      const queries = record!.collectors.queries as QueriesSection

      expect(queries.count).toBe(4)
      expect(queries.statements.some(s => s.kind === 'insert')).toBe(true)
      expect(queries.statements.filter(s => s.kind === 'select')).toHaveLength(3)
      expect(queries.nPlusOne.length).toBe(1)

      resetDb()
    }
  })

  test('client bundle includes the Models tab renderer', async () => {
    resetClientBundle()
    const { body } = await clientBundle()
    expect(body).toContain('Hydrated models. Opens Models.')
    expect(body).toContain('No models were hydrated during this request.')
  })

  test('attaches no ORM hydration hook when Debugbar is disabled or shut down', async () => {
    const disabled = bootDebugbar('api', {
      config: { enabled: false, storage: { path: storageDir } },
      env: { NODE_ENV: 'development', APP_ENV: 'local' },
    })
    expect(disabled).toBeUndefined()
    expect(qbConfig.hooks?.onModelHydrate).toBeUndefined()

    const enabled = bootDebugbar('api', {
      config: { enabled: true, storage: { path: storageDir } },
      env: { NODE_ENV: 'development', APP_ENV: 'local' },
    })
    expect(enabled).toBeDefined()
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(typeof qbConfig.hooks?.onModelHydrate).toBe('function')

    shutdownDebugbar()
    expect(qbConfig.hooks?.onModelHydrate).toBeUndefined()
  })
})
