import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appModelClaimsTable,
  appModelFiles,
  FEATURE_FILES,
  FEATURE_NAMES,
  FEATURE_TABLES,
  migrationFeature,
  migrationTable,
} from '../src/index'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('features hardening — case-insensitive migration gating & manifest invariants', () => {
  it('matches uppercase/mixed-case migration filenames in migrationFeature consistently with migrationTable', () => {
    expect(migrationTable('0000000099-CREATE-BOARDS-TABLE.SQL')).toBe('boards')
    expect(migrationFeature('0000000099-CREATE-BOARDS-TABLE.SQL')).toBe('dashboard')
    expect(migrationFeature('0000000045-ALTER-POSTS-Add-Index.sql')).toBe('cms')
    expect(migrationFeature('0000000091-create-idx-index-in-ORDER_ITEMS.SQL')).toBe('commerce')
    expect(migrationFeature('database/migrations/0000000001-create-failed_jobs-table.sql')).toBe('queue')
    expect(migrationFeature('')).toBeNull()
    expect(migrationTable('')).toBeNull()
  })

  it('validates manifest path hygiene (relative paths, no duplicates within a feature, every feature covered)', () => {
    expect(FEATURE_NAMES.length).toBeGreaterThanOrEqual(8)
    for (const feature of FEATURE_NAMES) {
      const files = FEATURE_FILES[feature]
      expect(files.length).toBeGreaterThan(0)
      expect(new Set(files).size).toBe(files.length)
      for (const relPath of files) {
        expect(relPath.startsWith('/')).toBe(false)
        expect(relPath.includes('..')).toBe(false)
      }

      const tables = FEATURE_TABLES[feature]
      expect(tables.length).toBeGreaterThan(0)
      expect(new Set(tables).size).toBe(tables.length)
      for (const table of tables) {
        expect(table).toMatch(/^[a-z][a-z0-9_]*$/)
      }
    }
  })

  it('keeps custom models named index*.ts (not barrel index.ts), skips .d.ts files, and handles empty table queries', () => {
    const root = mkdtempSync(join(tmpdir(), 'stacks-features-hard-'))
    const templates = mkdtempSync(join(tmpdir(), 'stacks-features-hard-tpl-'))
    tempDirs.push(root, templates)

    mkdirSync(join(root, 'app/Models'), { recursive: true })
    writeFileSync(join(root, 'app/Models/index.ts'), `export {}\n`)
    writeFileSync(join(root, 'app/Models/index.mjs'), `export {}\n`)
    writeFileSync(join(root, 'app/Models/types.d.ts'), `export type T = { table: 'ghost' }\n`)
    writeFileSync(join(root, 'app/Models/index_entry.ts'), `export default { table: 'index_entries' }\n`)
    writeFileSync(join(root, 'app/Models/indexed_item.ts'), `export default { table: "indexed_items" }\n`)

    const files = appModelFiles(root, templates)
    expect(files).toEqual([
      join(root, 'app/Models/index_entry.ts'),
      join(root, 'app/Models/indexed_item.ts'),
    ])

    expect(appModelClaimsTable('index_entries', root, templates)).toBe(true)
    expect(appModelClaimsTable('indexed_items', root, templates)).toBe(true)
    expect(appModelClaimsTable('ghost', root, templates)).toBe(false)
    expect(appModelClaimsTable('', root, templates)).toBe(false)
  })
})
