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
  migrationFeatureFromSql,
  migrationSqlTables,
  migrationTable,
  rewriteCmsMigrationForPrefix,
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

  it('gates a SQLite rebuild of a disabled feature table, temp foreign-key guard included (stacksjs/stacks#3691)', () => {
    // The shape the generator emits for `<ts>-rebuild-carts.sql`. The guard
    // lines used to be read as a table named `temp`, which no feature owns, so
    // the file ran against a `carts` table the commerce gate never created.
    const rebuild = [
      '-- qb:generated',
      'PRAGMA foreign_keys=OFF;',
      'BEGIN;',
      'CREATE TABLE "_qb_tmp_carts" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "email" TEXT);',
      'INSERT INTO "_qb_tmp_carts" ("id") SELECT "id" FROM "carts";',
      'DROP TABLE "carts";',
      'ALTER TABLE "_qb_tmp_carts" RENAME TO "carts";',
      'CREATE UNIQUE INDEX IF NOT EXISTS "carts_uuid_unique" ON "carts" ("uuid");',
      'CREATE TEMP TABLE "_qb_tmp_carts_guard" ("foreign_key_check" INTEGER NOT NULL ON CONFLICT ROLLBACK);',
      'INSERT INTO temp."_qb_tmp_carts_guard" SELECT NULL FROM pragma_foreign_key_check(\'carts\') LIMIT 1;',
      'DROP TABLE temp."_qb_tmp_carts_guard";',
      'COMMIT;',
      'PRAGMA foreign_keys=ON;',
    ].join('\n')

    expect(migrationSqlTables(rebuild)).toEqual(['carts'])
    expect(migrationFeature('1789486698575-auto-misc.sql', rebuild)).toBe('commerce')
    expect(migrationTable('1789486698575-rebuild-carts.sql')).toBe('carts')
    expect(migrationFeature('1789486698575-rebuild-carts.sql')).toBe('commerce')
    expect(migrationTable('1789486698581-REBUILD-Notifications.SQL')).toBe('notifications')
    expect(migrationTable('0000000001-rebuild-search-index.sql')).toBeNull()

    // `main.` is a real schema: the table behind it still counts, including custom CREATE TABLE (#3679).
    expect(migrationSqlTables('ALTER TABLE main."carts" ADD COLUMN "x" TEXT;')).toEqual(['carts'])
    expect(migrationFeatureFromSql('CREATE TABLE main."forms" ("id" INTEGER PRIMARY KEY);')).toBeNull()
    expect(migrationSqlTables('CREATE TABLE temp."scratch" ("x" INT); DROP TABLE IF EXISTS "temp"."scratch"; UPDATE users SET name = 1;')).toEqual(['users'])
    expect(migrationFeatureFromSql('CREATE TABLE temp."scratch" ("x" INT); UPDATE "carts" SET email = NULL;')).toBe('commerce')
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

describe('migration body ownership', () => {
  it('keeps app-created tables visible after a comment marker in a literal', () => {
    const sql = "UPDATE posts SET body = '-- draft'; CREATE TABLE orders (id int);"
    expect(migrationFeatureFromSql(sql)).toBeNull()
    expect(migrationSqlTables(sql)).toEqual(['posts', 'orders'])
  })

  it('ignores quoted SQL examples but keeps code separated by inline comments', () => {
    const sql = "UPDATE/* batch */posts SET body = 'Don''t DROP TABLE users or CREATE TABLE orders';"
    expect(migrationSqlTables(sql)).toEqual(['posts'])
    expect(migrationFeatureFromSql(sql)).toBe('cms')
    expect(rewriteCmsMigrationForPrefix('001-misc.sql', sql, 'cms_').sql)
      .toBe("UPDATE/* batch */cms_posts SET body = 'Don''t DROP TABLE users or CREATE TABLE orders';")
  })

  it('preserves comments in index clauses while prefixing both identifiers', () => {
    const sql = 'CREATE/*a*/INDEX posts_idx ON -- b\n posts (title);'
    expect(rewriteCmsMigrationForPrefix('001-misc.sql', sql, 'cms_').sql)
      .toBe('CREATE/*a*/INDEX cms_posts_idx ON -- b\n cms_posts (title);')
  })

  it('treats MySQL duplicate-key assignments as columns', () => {
    const sql = 'INSERT INTO posts(id) VALUES (1) ON DUPLICATE KEY UPDATE pages = 2'
    expect(migrationSqlTables(sql)).toEqual(['posts'])
    expect(rewriteCmsMigrationForPrefix('001-misc.sql', sql, 'cms_').sql)
      .toBe('INSERT INTO cms_posts(id) VALUES (1) ON DUPLICATE KEY UPDATE pages = 2')
  })
})

describe('dialect-specific migration targets', () => {
  it('gates PostgreSQL public-schema targets while preserving custom schemas', () => {
    const sql = 'ALTER TABLE IF EXISTS "public"."posts" ADD COLUMN body text; UPDATE public.pages SET title = NULL;'
    expect(migrationSqlTables(sql)).toEqual(['posts', 'pages'])
    expect(migrationFeatureFromSql(sql)).toBe('cms')
    expect(migrationFeatureFromSql('UPDATE tenant.posts SET title = NULL')).toBeNull()
  })

  it('does not treat upsert assignments or foreign key actions as extra tables', () => {
    const sql = [
      'INSERT INTO posts (id) VALUES (1) ON CONFLICT(id) DO UPDATE SET id = 2;',
      'ALTER TABLE posts ADD FOREIGN KEY (author_id) REFERENCES authors(id) ON UPDATE CASCADE;',
    ].join('\n')
    expect(migrationSqlTables(sql)).toEqual(['posts'])
    expect(migrationFeatureFromSql(sql)).toBe('cms')
  })

  it('includes replacement writes and conflict-resolution updates in shared migrations', () => {
    const sql = 'UPDATE OR IGNORE orders SET status = 1; REPLACE INTO users (id) VALUES (1);'
    expect(migrationSqlTables(sql)).toEqual(['orders', 'users'])
    expect(migrationFeatureFromSql(sql)).toBeNull()
  })
})
