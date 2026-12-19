import type { TablePlan } from '@stacksjs/query-builder'
import { Database } from 'bun:sqlite'
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compileTypeScriptMigrationSql } from '../src/ts-migrations'
import { emitTypeScriptCreateTableMigration, GENERATED_TS_MARKER, isGeneratedTypeScriptMigration } from '../src/ts-model-emitter'
import { verifyModelDrivenMigrationCorpus } from '../src/model-verify'

async function compilePlan(plan: TablePlan, dialect: 'sqlite' | 'postgres' | 'mysql' = 'sqlite'): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-emitter-'))
  try {
    const file = join(dir, 'create.ts')
    const source = emitTypeScriptCreateTableMigration(plan)
    writeFileSync(file, source.replace("'@stacksjs/database'", JSON.stringify(join(import.meta.dir, '../src/schema.ts'))))
    return await compileTypeScriptMigrationSql(file, dialect)
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const required = { isPrimaryKey: false, isUnique: false, isNullable: false, hasDefault: false }

describe('Stacks model-to-TS migration emitter and corpus verifier', () => {
  it('enforces model foreign keys and cascades updates and deletes to the referenced column', async () => {
    const statements = await compilePlan({
      table: 'items',
      columns: [{ ...required, name: 'parent', type: 'integer', references: { table: 'parents', column: 'code', onDelete: 'cascade', onUpdate: 'cascade' } }],
      indexes: [],
    })
    using db = new Database(':memory:')
    db.exec('PRAGMA foreign_keys=ON; CREATE TABLE parents(code INTEGER PRIMARY KEY); INSERT INTO parents VALUES (45)')
    for (const sql of statements)
      db.exec(sql)
    expect(() => db.exec('INSERT INTO items VALUES (99)')).toThrow(/FOREIGN KEY/)
    db.exec('INSERT INTO items VALUES (45); UPDATE parents SET code = 46')
    expect(db.query('SELECT parent FROM items').get()).toEqual({ parent: 46 })
    db.exec('DELETE FROM parents')
    expect(db.query('SELECT parent FROM items').all()).toEqual([])
  })

  it('enforces partial uniqueness only for active rows and refuses unsupported dialects', async () => {
    const plan: TablePlan = {
      table: 'items',
      columns: [
        { ...required, name: 'parent', type: 'integer' },
        { ...required, name: 'expires_at', type: 'datetime', isNullable: true },
      ],
      indexes: [{ type: 'unique', name: 'one_active', columns: ['parent'], where: 'expires_at IS NULL' }],
    }
    using db = new Database(':memory:')
    for (const sql of await compilePlan(plan))
      db.exec(sql)
    db.exec('INSERT INTO items VALUES (45, NULL)')
    expect(() => db.exec('INSERT INTO items VALUES (45, NULL)')).toThrow(/UNIQUE/)
    db.exec("INSERT INTO items VALUES (45, '2020-01-01')")
    expect(db.query('SELECT COUNT(*) AS total FROM items').get()).toEqual({ total: 2 })
    expect((await compilePlan(plan, 'postgres')).join(' ')).toContain('WHERE expires_at IS NULL')
    await expect(compilePlan(plan, 'mysql')).rejects.toThrow(/partial index/i)
  })

  it('uses the UTC clock for temporal defaults and preserves literal text defaults', async () => {
    const plan: TablePlan = {
      table: 'items',
      columns: [
        { ...required, name: 'created_at', type: 'datetime', hasDefault: true, defaultValue: 'UTC_TIMESTAMP' },
        { ...required, name: 'label', type: 'string', hasDefault: true, defaultValue: 'UTC_TIMESTAMP' },
      ],
      indexes: [],
    }
    using db = new Database(':memory:')
    for (const sql of await compilePlan(plan))
      db.exec(sql)
    db.exec('INSERT INTO items DEFAULT VALUES')
    expect(db.query('SELECT datetime(created_at) IS NOT NULL AS valid, label FROM items').get()).toEqual({ valid: 1, label: 'UTC_TIMESTAMP' })
    expect((await compilePlan(plan, 'postgres')).join(' ')).toContain("AT TIME ZONE 'utc'")
    expect((await compilePlan(plan, 'mysql')).join(' ')).toContain('DEFAULT (UTC_TIMESTAMP)')
  })

  it('preserves double precision, wall times and zoned timestamps in compiled DDL', async () => {
    const plan: TablePlan = {
      table: 'samples',
      columns: [
        { ...required, name: 'price', type: 'double' },
        { ...required, name: 'wall', type: 'datetime' },
        { ...required, name: 'instant', type: 'timestamptz' },
      ],
      indexes: [],
    }
    for (const [dialect, price, wall, instant] of [
      ['postgres', 'DOUBLE PRECISION', 'TIMESTAMP', 'TIMESTAMPTZ'],
      ['mysql', 'DOUBLE', 'DATETIME', 'TIMESTAMP'],
      ['sqlite', 'REAL', 'DATETIME', 'DATETIME'],
    ] as const) {
      const sql = (await compilePlan(plan, dialect)).join(' ').replace(/["`]/g, '')
      expect(sql).toContain(`price ${price} NOT NULL`)
      expect(sql).toContain(`wall ${wall} NOT NULL`)
      expect(sql).toContain(`instant ${instant} NOT NULL`)
    }
  })

  it('emits dialect-agnostic TypeScript Schema migration with marker and down() rollback', () => {
    const src = emitTypeScriptCreateTableMigration({
      table: 'kv_overrides',
      columns: [
        { name: 'scope', type: 'string', isPrimaryKey: false, isUnique: false, isNullable: false, hasDefault: false },
        { name: 'key', type: 'string', isPrimaryKey: false, isUnique: false, isNullable: false, hasDefault: false },
        { name: 'value', type: 'text', isPrimaryKey: false, isUnique: false, isNullable: false, hasDefault: false },
      ],
      indexes: [],
      compositePrimaryKey: ['scope', 'key'],
    })

    expect(isGeneratedTypeScriptMigration(src)).toBe(true)
    expect(src).toContain(GENERATED_TS_MARKER)
    expect(src).toContain(`await Schema.create("kv_overrides"`)
    expect(src).toContain(`table.primary(["scope","key"])`)
    expect(src).toContain(`export async function down()`)
    expect(src).toContain(`await Schema.dropIfExists("kv_overrides")`)
  })

  it('counts only surviving tables in forward SQL and requires complete identifiers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-verify-'))
    try {
      writeFileSync(join(dir, '001.sql'), `-- qb:generated
        -- CREATE TABLE projects(id INT);
        /* CREATE TABLE tasks(id INT); */
        SELECT '; CREATE TABLE invoices(id INT);';
        CREATE TABLE tags(id INT); DROP TABLE tags;
        CREATE TABLE "report-items" (id INT);
        CREATE TABLE draft(id INT);
        -- down
        CREATE TABLE archived(id INT);
      `)
      writeFileSync(join(dir, '002.sql'), '-- qb:generated\nALTER TABLE draft RENAME TO published;')
      const expectedTables = ['projects', 'tasks', 'invoices', 'tags', 'report', 'report-items', 'draft', 'published', 'archived']
      expect(verifyModelDrivenMigrationCorpus({ migrationsDir: dir, expectedTables }).missingTables)
        .toEqual(['projects', 'tasks', 'invoices', 'tags', 'report', 'draft', 'archived'])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads generated Schema calls without executing source or crediting rollback code', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-verify-'))
    try {
      writeFileSync(join(dir, '001.ts'), `// qb:generated
        throw new Error('verification must not import this file')
        const text = 'Schema.create("ignored", t => t.id())'
        // Schema.create("comment", t => t.id())
        export async function down() { await Schema.create("projects", t => t.id()) }
      `)
      writeFileSync(join(dir, '002.ts'), emitTypeScriptCreateTableMigration({
        table: 'report-items', columns: [{ ...required, name: 'value', type: 'text' }], indexes: [],
      }))
      const expectedTables = ['projects', 'comment', 'ignored', 'report', 'report-items']
      expect(verifyModelDrivenMigrationCorpus({ migrationsDir: dir, expectedTables }).missingTables)
        .toEqual(['projects', 'comment', 'ignored', 'report'])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('verifies model-driven migration corpus and catches hand-written files or missing tables', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-verify-'))
    try {
      writeFileSync(join(dir, '0000000001-create-projects-table.sql'), '-- qb:generated\nCREATE TABLE IF NOT EXISTS "projects" ("id" TEXT PRIMARY KEY);\n')
      const pass = verifyModelDrivenMigrationCorpus({ migrationsDir: dir, expectedTables: ['projects'] })
      expect(pass.ok).toBe(true)
      expect(pass.handWrittenFiles).toEqual([])
      expect(pass.missingTables).toEqual([])

      writeFileSync(join(dir, '0000000002-handwritten.ts'), 'export default async () => {}')
      const fail = verifyModelDrivenMigrationCorpus({ migrationsDir: dir, expectedTables: ['projects', 'servers'] })
      expect(fail.ok).toBe(false)
      expect(fail.handWrittenFiles).toEqual(['0000000002-handwritten.ts'])
      expect(fail.missingTables).toEqual(['servers'])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
