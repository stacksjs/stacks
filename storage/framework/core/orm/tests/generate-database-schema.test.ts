import type { Model } from '@stacksjs/types'
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildDatabaseSchema, renderDatabaseTypeFile } from '../src/generate-database-schema'

/**
 * Tests for `buddy generate:db-types` (stacksjs/stacks#1923). Pins
 * the produced `.d.ts` shape + column-type derivation so the
 * `DatabaseSchema` interface augmentation stays stable across refactors.
 */

let scratch: string | null = null

function mkScratch(): string {
  scratch = mkdtempSync(join(tmpdir(), 'stacks-db-types-'))
  return scratch
}

afterEach(() => {
  if (scratch && existsSync(scratch))
    rmSync(scratch, { recursive: true, force: true })
  scratch = null
})

function writeModel(dir: string, name: string, content: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name), content, 'utf-8')
}

describe('renderDatabaseTypeFile - pure renderer', () => {
  test('emits the canonical module-augmentation shape', () => {
    const out = renderDatabaseTypeFile([
      { table: 'judges', columns: { id: 'number', name: 'string' } },
    ])
    expect(out).toContain(`declare module '@stacksjs/database'`)
    expect(out).toContain(`interface DatabaseSchema`)
    expect(out).toContain(`judges: {`)
    expect(out).toContain(`id: number`)
    expect(out).toContain(`name: string`)
    expect(out).toContain(`export {}`)
  })

  test('alphabetizes tables for stable diffs', () => {
    const out = renderDatabaseTypeFile([
      { table: 'zebras', columns: { id: 'number' } },
      { table: 'apples', columns: { id: 'number' } },
      { table: 'mangoes', columns: { id: 'number' } },
    ])
    const applesIdx = out.indexOf('apples:')
    const mangoesIdx = out.indexOf('mangoes:')
    const zebrasIdx = out.indexOf('zebras:')
    expect(applesIdx).toBeLessThan(mangoesIdx)
    expect(mangoesIdx).toBeLessThan(zebrasIdx)
  })
})

describe('buildDatabaseSchema - walks model files end-to-end', () => {
  test('does not invent id or timestamps for a model with an explicit primary key', async () => {
    const root = mkScratch()
    const modelsDir = join(root, 'app/Models')
    writeModel(modelsDir, 'Worker.ts', `export default {
      name: 'Worker', table: 'workers', primaryKey: 'worker_id', autoIncrement: false,
      traits: { useTimestamps: false },
      attributes: { worker_id: { type: 'string' }, heartbeat_at: { type: 'bigint' } },
    }`)
    const result = await buildDatabaseSchema({ modelsDir, defaultsDir: join(root, 'no-defaults'), outFile: join(root, 'database/types.d.ts'), migrationsDir: false })
    expect(result.tables[0]?.columns).toEqual({ worker_id: 'string', heartbeat_at: 'number | bigint' })
  })

  test('returns empty schema with no errors when no models exist', async () => {
    const root = mkScratch()
    const result = await buildDatabaseSchema({
      modelsDir: join(root, 'no-models-here'),
      defaultsDir: join(root, 'also-missing'),
      outFile: join(root, 'database/types.d.ts'),
    })
    expect(result.tables).toHaveLength(0)
    expect(result.errors).toHaveLength(0)
  })

  test('emits one DatabaseSchema entry per registered model', async () => {
    const root = mkScratch()
    const modelsDir = join(root, 'app/Models')
    const outFile = join(root, 'database/types.d.ts')

    writeModel(modelsDir, 'Judge.ts', `
      export default {
        name: 'Judge',
        table: 'judges',
        traits: { useTimestamps: true },
        attributes: {
          name: { type: 'string' },
          courtId: { type: 'integer' },
          isActive: { type: 'boolean', nullable: true },
        },
        belongsTo: ['CourtHouse'],
      }
    `)
    writeModel(modelsDir, 'CourtHouse.ts', `
      export default {
        name: 'CourtHouse',
        table: 'court_houses',
        traits: { useUuid: true, useTimestamps: true, useSoftDeletes: true },
        attributes: {
          name: { type: 'string' },
          metadata: { type: 'json' },
        },
      }
    `)

    const result = await buildDatabaseSchema({
      modelsDir,
      defaultsDir: join(root, 'no-defaults'),
      outFile,
    })

    expect(existsSync(outFile)).toBe(true)
    const file = readFileSync(outFile, 'utf-8')

    // Both tables present, alphabetical order
    expect(file).toContain('court_houses:')
    expect(file).toContain('judges:')
    expect(file.indexOf('court_houses:')).toBeLessThan(file.indexOf('judges:'))

    // Judge columns: system + attrs + FK
    expect(file).toContain('court_id: number')   // FK from belongsTo
    expect(file).toContain('is_active: number | null')
    expect(file).toContain('name: string')

    // CourtHouse: uuid + soft-delete columns
    expect(file).toContain('uuid: string')
    expect(file).toContain('deleted_at: string | null')

    // JSON columns become unknown
    expect(file).toContain('metadata: unknown')
  })

  test('user models override framework defaults with the same name', async () => {
    const root = mkScratch()
    const modelsDir = join(root, 'app/Models')
    const defaultsDir = join(root, 'defaults/Models')

    writeModel(defaultsDir, 'User.ts', `
      export default {
        name: 'User',
        table: 'users',
        attributes: { email: { type: 'string' } },
      }
    `)
    writeModel(modelsDir, 'User.ts', `
      export default {
        name: 'User',
        table: 'users',
        attributes: {
          email: { type: 'string' },
          companyName: { type: 'string' },  // userland-only column
        },
      }
    `)

    const result = await buildDatabaseSchema({
      modelsDir,
      defaultsDir,
      outFile: join(root, 'database/types.d.ts'),
    })

    expect(result.tables).toHaveLength(1)
    expect(result.tables[0]!.columns).toHaveProperty('company_name')
  })

  test('dry-run produces content but writes no file', async () => {
    const root = mkScratch()
    const modelsDir = join(root, 'app/Models')
    const outFile = join(root, 'database/types.d.ts')

    writeModel(modelsDir, 'Judge.ts', `
      export default { name: 'Judge', table: 'judges', attributes: { name: { type: 'string' } } }
    `)

    const result = await buildDatabaseSchema({
      modelsDir,
      defaultsDir: join(root, 'no-defaults'),
      outFile,
      dryRun: true,
    })

    expect(result.content).toContain('judges:')
    expect(existsSync(outFile)).toBe(false)
  })

  test('records non-model files without aborting the run', async () => {
    const root = mkScratch()
    const modelsDir = join(root, 'app/Models')
    const outFile = join(root, 'database/types.d.ts')

    // Empty default export — not a model, should be silently dropped.
    writeModel(modelsDir, 'NotAModel.ts', `export default {}`)
    writeModel(modelsDir, 'Judge.ts', `
      export default { name: 'Judge', table: 'judges', attributes: { name: { type: 'string' } } }
    `)

    const result = await buildDatabaseSchema({
      modelsDir,
      defaultsDir: join(root, 'no-defaults'),
      outFile,
    })

    expect(result.tables).toHaveLength(1)
    expect(result.tables[0]!.model).toBe('Judge')
  })
})

describe('attribute → TS type mapping', () => {
  // These cases are covered indirectly above; this block pins specific
  // dialect-adjacent mappings (bigint, datetime, blob) where it's easy
  // to silently regress to `unknown` if the switch loses a case.
  test('bigint → number | bigint, datetime → string, blob → Uint8Array', async () => {
    const root = mkScratch()
    const modelsDir = join(root, 'app/Models')
    const outFile = join(root, 'database/types.d.ts')

    writeModel(modelsDir, 'WideModel.ts', `
      export default {
        name: 'WideModel',
        table: 'wide_models',
        attributes: {
          counter: { type: 'bigint' },
          publishedAt: { type: 'datetime' },
          payload: { type: 'blob' },
          rating: { type: 'decimal' },
        },
      }
    `)

    const result = await buildDatabaseSchema({
      modelsDir,
      defaultsDir: join(root, 'no-defaults'),
      outFile,
    })
    const file = readFileSync(outFile, 'utf-8')
    expect(file).toContain('counter: number | bigint')
    expect(file).toContain('published_at: string')
    expect(file).toContain('payload: Uint8Array')
    expect(file).toContain('rating: number')
  })

  /*
   * `DatabaseSchema` types the RAW query builder, and `WriteOf<T>` takes every
   * column it lists. `fillable`, `guarded` and `hidden` govern the model API
   * (mass assignment, serialization); they say nothing about whether the
   * column exists. Dropping such a column here would make
   * `db.insertInto(t).values({ column })` - the escape hatch for exactly those
   * columns - stop compiling. This pins existing behaviour: an app whose raw
   * write fails on such a column has a stale committed `database/types.d.ts`
   * and needs `buddy generate:db-types`, not a generator change.
   */
  test('emits columns the model keeps out of mass assignment and serialization', async () => {
    const root = mkScratch()
    const modelsDir = join(root, 'app/Models')
    const outFile = join(root, 'database/types.d.ts')

    writeModel(modelsDir, 'Session.ts', `
      export default {
        name: 'Session',
        table: 'sessions',
        attributes: {
          title: { type: 'string', fillable: true },
          caloriesSource: { type: 'string', fillable: false, hidden: true },
          steps: { type: 'integer', fillable: false, hidden: true },
          secret: { type: 'string', guarded: true },
        },
      }
    `)

    const result = await buildDatabaseSchema({
      modelsDir,
      defaultsDir: join(root, 'no-defaults'),
      outFile,
      migrationsDir: false,
    })
    const columns = result.tables.find(entry => entry.table === 'sessions')?.columns
    expect(columns).toMatchObject({
      title: 'string',
      calories_source: 'string',
      steps: 'number',
      secret: 'string',
    })
  })
})

describe('belongsToMany pivot tables (stacksjs/stacks#1938)', () => {
  test('emits a pivot table for a string-form belongsToMany', async () => {
    const root = mkScratch()
    const modelsDir = join(root, 'app/Models')
    const outFile = join(root, 'database/types.d.ts')

    writeModel(modelsDir, 'User.ts', `
      export default {
        name: 'User',
        table: 'users',
        attributes: { email: { type: 'string' } },
        belongsToMany: ['Role'],
      }
    `)
    writeModel(modelsDir, 'Role.ts', `
      export default {
        name: 'Role',
        table: 'roles',
        attributes: { name: { type: 'string' } },
      }
    `)

    const result = await buildDatabaseSchema({ modelsDir, defaultsDir: join(root, 'no-defaults'), outFile })
    // 2 model tables + 1 pivot.
    expect(result.tables.map(t => t.table).sort()).toEqual(['role_user', 'roles', 'users'])
    const file = readFileSync(outFile, 'utf-8')
    expect(file).toContain('role_user:')
    expect(file).toContain('user_id: number')
    expect(file).toContain('role_id: number')
  })

  test('uses alphabetical convention so both sides produce the same table (deduped)', async () => {
    const root = mkScratch()
    const modelsDir = join(root, 'app/Models')

    writeModel(modelsDir, 'User.ts', `
      export default { name: 'User', attributes: {}, belongsToMany: ['Role'] }
    `)
    writeModel(modelsDir, 'Role.ts', `
      export default { name: 'Role', attributes: {}, belongsToMany: ['User'] }
    `)

    const result = await buildDatabaseSchema({
      modelsDir,
      defaultsDir: join(root, 'no-defaults'),
      outFile: join(root, 'database/types.d.ts'),
    })

    const pivotTables = result.tables.filter(t => t.model.includes('pivot')).map(t => t.table)
    expect(pivotTables).toEqual(['role_user']) // exactly one, not duplicated
  })

  test('respects pivotTable + firstForeignKey + secondForeignKey overrides', async () => {
    const root = mkScratch()
    const modelsDir = join(root, 'app/Models')

    writeModel(modelsDir, 'User.ts', `
      export default {
        name: 'User',
        attributes: {},
        belongsToMany: [{
          model: 'Role',
          pivotTable: 'user_role_assignments',
          firstForeignKey: 'assignee_id',
          secondForeignKey: 'granted_role_id',
        }],
      }
    `)
    writeModel(modelsDir, 'Role.ts', `
      export default { name: 'Role', attributes: {} }
    `)

    const result = await buildDatabaseSchema({
      modelsDir,
      defaultsDir: join(root, 'no-defaults'),
      outFile: join(root, 'database/types.d.ts'),
    })

    const pivot = result.tables.find(t => t.table === 'user_role_assignments')
    expect(pivot).toBeDefined()
    expect(pivot!.columns).toHaveProperty('assignee_id', 'number')
    expect(pivot!.columns).toHaveProperty('granted_role_id', 'number')
  })

  test('emits modern named relations with inline pivot metadata', async () => {
    const root = mkScratch()
    const modelsDir = join(root, 'app/Models')

    writeModel(modelsDir, 'Post.ts', `
      export default {
        name: 'Post',
        table: 'posts',
        attributes: {},
        belongsToMany: {
          tags: {
            model: 'Tag',
            table: 'taggable_models',
            foreignKey: 'taggable_id',
            relatedKey: 'tag_id',
            pivot: {
              columns: { taggable_type: { default: 'posts' } },
              timestamps: true,
            },
          },
        },
      }
    `)
    writeModel(modelsDir, 'Tag.ts', `
      export default { name: 'Tag', table: 'tags', attributes: {} }
    `)

    const result = await buildDatabaseSchema({
      modelsDir,
      defaultsDir: join(root, 'no-defaults'),
      outFile: join(root, 'database/types.d.ts'),
    })

    const pivot = result.tables.find(t => t.table === 'taggable_models')
    expect(pivot).toBeDefined()
    expect(pivot!.columns).toEqual({
      id: 'number',
      taggable_id: 'number',
      tag_id: 'number',
      taggable_type: 'string',
      created_at: 'string',
      updated_at: 'string | null',
    })
  })

  test('pivot rows carry id + timestamps', async () => {
    const root = mkScratch()
    const modelsDir = join(root, 'app/Models')

    writeModel(modelsDir, 'User.ts', `
      export default { name: 'User', attributes: {}, belongsToMany: ['Role'] }
    `)
    writeModel(modelsDir, 'Role.ts', `
      export default { name: 'Role', attributes: {} }
    `)

    const result = await buildDatabaseSchema({
      modelsDir,
      defaultsDir: join(root, 'no-defaults'),
      outFile: join(root, 'database/types.d.ts'),
    })
    const pivot = result.tables.find(t => t.table === 'role_user')!
    expect(pivot.columns).toHaveProperty('id', 'number')
    expect(pivot.columns).toHaveProperty('created_at', 'string')
    expect(pivot.columns).toHaveProperty('updated_at', 'string | null')
  })
})


describe('migration-corpus tables (stacksjs/stacks#2409)', () => {
  test('types a corpus table that no model owns', async () => {
    const root = mkScratch()
    const models = join(root, 'models')
    const migrations = join(root, 'database', 'migrations')
    mkdirSync(migrations, { recursive: true })
    writeFileSync(
      join(migrations, '001-create-roles.sql'),
      'CREATE TABLE roles (id INTEGER PRIMARY KEY, name TEXT NOT NULL);',
      'utf-8',
    )
    writeModel(models, 'Widget.ts', `export default { name: 'Widget', table: 'widgets', attributes: {} }`)

    const result = await buildDatabaseSchema({
      modelsDir: models,
      defaultsDir: join(root, 'defaults'),
      outFile: join(root, 'database', 'types.d.ts'),
      dryRun: true,
    })

    expect(result.tables.map(t => t.table).sort()).toEqual(['roles', 'widgets'])
    expect(result.tables.find(t => t.table === 'roles')?.columns.name).toBe('string')
  })

  test('a model\'s types win for its columns, and the columns a migration adds are kept (stacksjs/stacks#3393)', async () => {
    // The model knows what its columns *mean*; the corpus only knows the
    // storage type. So the model's type wins where both have a column (an
    // enum stays a union rather than `string`). A column only the corpus has
    // is a column the database has too, so it is typed rather than dropped:
    // a hand-written ALTER on a model-backed table used to vanish here.
    const root = mkScratch()
    const models = join(root, 'models')
    const migrations = join(root, 'database', 'migrations')
    mkdirSync(migrations, { recursive: true })
    writeFileSync(
      join(migrations, '001-create-widgets.sql'),
      'CREATE TABLE widgets (id INTEGER PRIMARY KEY, status TEXT NOT NULL, dropped TEXT);',
      'utf-8',
    )
    writeFileSync(
      join(migrations, '002-alter-widgets.sql'),
      [
        `ALTER TABLE "widgets" ADD COLUMN "report_frequency" TEXT default 'none';`,
        'ALTER TABLE "widgets" ADD COLUMN "report_count" INTEGER NOT NULL DEFAULT 0;',
        'ALTER TABLE "widgets" DROP COLUMN "dropped";',
      ].join('\n'),
      'utf-8',
    )
    writeModel(models, 'Widget.ts', `export default { name: 'Widget', table: 'widgets', attributes: { status: { validation: { rule: { type: 'enum', values: ['on', 'off'] } }, required: true } } }`)

    const result = await buildDatabaseSchema({
      modelsDir: models,
      defaultsDir: join(root, 'defaults'),
      outFile: join(root, 'database', 'types.d.ts'),
      dryRun: true,
    })

    const widgets = result.tables.filter(t => t.table === 'widgets')
    expect(widgets).toHaveLength(1)
    const columns = widgets[0]!.columns
    expect(columns.report_frequency).toBe('string | null')
    expect(columns.report_count).toBe('number')
    // A column a later migration dropped is not in the database, so not here.
    expect(columns.dropped).toBeUndefined()
    expect(result.content).toContain('report_frequency: string | null')
  })

  test('the model\'s type wins over the corpus for a column both declare', async () => {
    const root = mkScratch()
    const models = join(root, 'models')
    const migrations = join(root, 'database', 'migrations')
    mkdirSync(migrations, { recursive: true })
    writeFileSync(join(migrations, '001-create-widgets.sql'), 'CREATE TABLE widgets (id INTEGER PRIMARY KEY, kind TEXT);', 'utf-8')
    writeModel(models, 'Widget.ts', `export default { name: 'Widget', table: 'widgets', attributes: { kind: { validation: { rule: { type: 'enum', values: ['a', 'b'] } }, required: true } } }`)

    const without = await buildDatabaseSchema({ modelsDir: models, defaultsDir: join(root, 'defaults'), outFile: join(root, 'database', 'types.d.ts'), dryRun: true, migrationsDir: false })
    const withCorpus = await buildDatabaseSchema({ modelsDir: models, defaultsDir: join(root, 'defaults'), outFile: join(root, 'database', 'types.d.ts'), dryRun: true })
    const kind = (result: typeof without) => result.tables.find(t => t.table === 'widgets')!.columns.kind
    expect(kind(withCorpus)).toBe(kind(without)!)
    expect(kind(withCorpus)).not.toBe('string | null')
  })

  test('generating into a scratch project does not inherit this one\'s corpus', async () => {
    // The corpus is resolved beside `outFile` rather than from the running
    // project, so a caller writing elsewhere gets that project's tables.
    const root = mkScratch()
    const models = join(root, 'models')
    writeModel(models, 'Widget.ts', `export default { name: 'Widget', table: 'widgets', attributes: {} }`)

    const result = await buildDatabaseSchema({
      modelsDir: models,
      defaultsDir: join(root, 'defaults'),
      outFile: join(root, 'database', 'types.d.ts'),
      dryRun: true,
    })

    expect(result.tables.map(t => t.table)).toEqual(['widgets'])
  })
})
