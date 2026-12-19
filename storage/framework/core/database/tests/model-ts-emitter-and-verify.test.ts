import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emitTypeScriptCreateTableMigration, GENERATED_TS_MARKER, isGeneratedTypeScriptMigration } from '../src/ts-model-emitter'
import { verifyModelDrivenMigrationCorpus } from '../src/model-verify'

describe('Stacks model-to-TS migration emitter and corpus verifier', () => {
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
    } as any)

    expect(isGeneratedTypeScriptMigration(src)).toBe(true)
    expect(src).toContain(GENERATED_TS_MARKER)
    expect(src).toContain(`await Schema.create("kv_overrides"`)
    expect(src).toContain(`table.primary(["scope","key"])`)
    expect(src).toContain(`export async function down()`)
    expect(src).toContain(`await Schema.dropIfExists("kv_overrides")`)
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
