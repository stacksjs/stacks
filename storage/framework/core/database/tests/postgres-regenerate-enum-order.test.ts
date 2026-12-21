import { describe, expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import {
  createMissingEnumTypes,
  ensurePostgresEnumTypesBeforeUse,
  enumTypesCreatedBy,
  enumTypesReferencedBy,
  groupGeneratedStatements,
  sqlStatementsOf,
} from '../src/migrations'

describe('Postgres enum type ordering on migrate:regenerate (#3715)', () => {
  it('detects enum types referenced in CREATE TABLE, ADD COLUMN, and ALTER COLUMN TYPE', () => {
    const referenced = enumTypesReferencedBy([
      `CREATE TABLE IF NOT EXISTS "map_themes" ("id" BIGSERIAL PRIMARY KEY, "name" varchar(255) not null, "mode" "map_themes_mode_type" not null default 'light', "tags" "public"."map_themes_tag_type")`,
      `ALTER TABLE "map_themes" ADD COLUMN IF NOT EXISTS "style" "map_themes_style_type" default 'minimal'`,
      `ALTER TABLE "map_themes" ALTER COLUMN "mode" TYPE "map_themes_mode_type"`,
      `ALTER TABLE "map_themes" ALTER COLUMN "name" TYPE text`,
    ])

    expect([...referenced].sort()).toEqual([
      'map_themes_mode_type',
      'map_themes_style_type',
      'map_themes_tag_type',
    ])
  })

  it('groups guarded DO $stacks$ BEGIN CREATE TYPE statements into create-database-types before CREATE TABLE', () => {
    const created = createMissingEnumTypes(['map_themes_mode_type'], {
      tables: [{ table: 'map_themes', columns: [{ name: 'mode', enumValues: ['light', 'dark'] }] }],
    })
    const groups = groupGeneratedStatements([
      `CREATE TABLE IF NOT EXISTS "map_themes" ("id" BIGSERIAL PRIMARY KEY, "mode" "map_themes_mode_type")`,
      ...created.statements,
    ])

    expect(groups.map(g => g.label)).toEqual(['create-database-types', 'create-map_themes-table'])
  })

  it('prepends missing CREATE TYPE statements when a written table migration sorts before an existing types file', () => {
    const createTypeSql = `CREATE TYPE "map_themes_mode_type" AS ENUM ('light', 'dark')`
    const writtenGroups = [
      {
        name: '1796875103816-create-map_themes-table.sql',
        statements: [
          `CREATE TABLE IF NOT EXISTS "map_themes" ("id" BIGSERIAL PRIMARY KEY, "mode" "map_themes_mode_type" not null)`,
        ],
      },
    ]

    const prepended = ensurePostgresEnumTypesBeforeUse({
      stayingFiles: [
        {
          name: '1796875103817-create-database-types.sql',
          definedTypes: new Set(['map_themes_mode_type']),
        },
      ],
      writtenGroups,
      availableTypeStatements: new Map([['map_themes_mode_type', createTypeSql]]),
    })

    expect(prepended).toEqual(['map_themes_mode_type'])
    expect(writtenGroups[0]!.statements[0]).toBe(createTypeSql)
    expect(writtenGroups[0]!.statements).toHaveLength(2)
  })

  it('does not duplicate CREATE TYPE when an earlier migration already defines it', () => {
    const writtenGroups = [
      {
        name: '1796875103818-create-map_themes-table.sql',
        statements: [
          `CREATE TABLE IF NOT EXISTS "map_themes" ("id" BIGSERIAL PRIMARY KEY, "mode" "map_themes_mode_type" not null)`,
        ],
      },
    ]

    const prepended = ensurePostgresEnumTypesBeforeUse({
      stayingFiles: [
        {
          name: '1796875103817-create-database-types.sql',
          definedTypes: new Set(['map_themes_mode_type']),
        },
      ],
      writtenGroups,
      availableTypeStatements: new Map([['map_themes_mode_type', `CREATE TYPE "map_themes_mode_type" AS ENUM ('light')`]]),
    })

    expect(prepended).toEqual([])
    expect(writtenGroups[0]!.statements).toHaveLength(1)
  })

  it('preserves and orders Postgres enum types before table migrations under --only-existing-tables', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stacks-pg-enum-order-'))
    try {
      await writeFile(join(root, 'bunfig.toml'), 'preload = []\n')
      const child = Bun.spawn(
        [process.execPath, `--config=${join(root, 'bunfig.toml')}`, '--no-env-file', `${import.meta.dir}/fixtures/postgres-regenerate-enum-order.ts`],
        {
          cwd: root,
          env: { ...process.env, APP_ENV: 'test', DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: join(root, 'app.sqlite') },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      )
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect(code, `${stdout}\n${stderr}`).toBe(0)
      const line = stdout.trim().split('\n').reverse().find(candidate => candidate.startsWith('{'))
      const parsed = JSON.parse(line!) as {
        diskFiles: string[]
        contents: Record<string, string>
      }

      const typesIdx = parsed.diskFiles.findIndex(f => f.includes('create-database-types'))
      const tableIdx = parsed.diskFiles.findIndex(f => f.includes('create-map_themes-table'))
      expect(typesIdx).toBeGreaterThanOrEqual(0)
      expect(tableIdx).toBeGreaterThan(typesIdx)

      // Walk the final corpus in exact migration execution order: every enum
      // referenced by a statement must already be defined before it runs.
      const defined = new Set<string>()
      for (const file of parsed.diskFiles) {
        const stmts = sqlStatementsOf(parsed.contents[file]!)
        for (const stmt of stmts) {
          for (const created of enumTypesCreatedBy([stmt]))
            defined.add(created)
          for (const used of enumTypesReferencedBy([stmt]))
            expect(defined.has(used), `${file} references "${used}" before it is defined`).toBe(true)
        }
      }
      expect(defined.has('map_themes_mode_type')).toBe(true)
    }
    finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)
})
