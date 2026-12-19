/**
 * Model-to-migration verification gate (`buddy migrate:verify-models`).
 * Ensures every migration file is generator-owned (no stray hand-written DDL)
 * and every declared app model table is represented in the generated corpus.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isGeneratedMigration } from './generated-migration-marker'
import { isGeneratedTypeScriptMigration } from './ts-model-emitter'
import { isMigrationFile, isTypeScriptMigrationFile } from './ts-migrations'

export interface ModelMigrationVerificationReport {
  ok: boolean
  checkedFiles: number
  handWrittenFiles: string[]
  missingTables: string[]
}

export function verifyModelDrivenMigrationCorpus(options: {
  migrationsDir: string
  expectedTables: string[]
}): ModelMigrationVerificationReport {
  const handWrittenFiles: string[] = []
  const discoveredTables = new Set<string>()
  let checkedFiles = 0

  if (existsSync(options.migrationsDir)) {
    const entries = readdirSync(options.migrationsDir).filter(isMigrationFile).sort()
    for (const file of entries) {
      checkedFiles++
      const content = readFileSync(join(options.migrationsDir, file), 'utf8')
      const generated = isTypeScriptMigrationFile(file)
        ? isGeneratedTypeScriptMigration(content)
        : (content.trimStart().startsWith('-- qb:generated') || isGeneratedMigration(options.migrationsDir, file))
      if (!generated) {
        handWrittenFiles.push(file)
      }

      const sqlMatches = content.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?([a-zA-Z0-9_]+)["`]?/gi)
      for (const m of sqlMatches) {
        if (m[1])
          discoveredTables.add(m[1].toLowerCase())
      }
      const tsMatches = content.matchAll(/Schema\.create\(\s*['"]([a-zA-Z0-9_]+)['"]/g)
      for (const m of tsMatches) {
        if (m[1])
          discoveredTables.add(m[1].toLowerCase())
      }
    }
  }

  const missingTables = options.expectedTables
    .map(t => t.toLowerCase())
    .filter(t => !discoveredTables.has(t))

  return {
    ok: handWrittenFiles.length === 0 && missingTables.length === 0 && checkedFiles > 0,
    checkedFiles,
    handWrittenFiles,
    missingTables,
  }
}
