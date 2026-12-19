import { Database } from 'bun:sqlite'
import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CMS_PREFIXABLE_TABLES,
  CMS_SUBSYSTEMS,
  cmsDisabledTables,
  cmsModelAllowed,
  cmsTablesForSubsystems,
  FEATURE_TABLES,
  migrationFeature,
  normalizeCmsTablePrefix,
  rewriteCmsMigrationForPrefix,
} from '../src'

const repoRoot = join(import.meta.dir, '../../../../..')

describe('CMS subsystems & table prefix helpers (#3710)', () => {
  it('keeps CMS_PREFIXABLE_TABLES aligned 1:1 with FEATURE_TABLES.cms + post_revisions', () => {
    const tables: string[] = [...CMS_PREFIXABLE_TABLES]
    expect(tables.sort()).toEqual([...new Set([...FEATURE_TABLES.cms, 'post_revisions'])].sort())
    expect(CMS_SUBSYSTEMS).toEqual(['pages', 'posts', 'taxonomy', 'comments', 'feeds'])
  })

  it('keeps authors active whenever pages or posts is enabled and gates taggable_models unless both taxonomy and posts are on', () => {
    const pagesOnly = { pages: true, posts: false, taxonomy: false, comments: false, feeds: false }
    expect(cmsTablesForSubsystems(pagesOnly)).toContain('pages')
    expect(cmsTablesForSubsystems(pagesOnly)).toContain('authors')
    expect(cmsTablesForSubsystems(pagesOnly)).not.toContain('posts')
    expect(cmsDisabledTables(pagesOnly)).toContain('posts')
    expect(cmsDisabledTables(pagesOnly)).toContain('taggable_models')
    expect(cmsDisabledTables(pagesOnly)).not.toContain('authors')

    // Taxonomy without posts keeps `tags` active but gates `taggable_models` (which FKs to `posts(id)`).
    const noPosts = { pages: true, posts: false, taxonomy: true, comments: true, feeds: true }
    expect(cmsTablesForSubsystems(noPosts)).toContain('tags')
    expect(cmsTablesForSubsystems(noPosts)).not.toContain('posts')
    expect(cmsTablesForSubsystems(noPosts)).not.toContain('taggable_models')
    expect(cmsDisabledTables(noPosts).sort()).toEqual(['post_revisions', 'posts', 'taggable_models'])

    // Disabling both pages and posts disables authors too.
    const commentsOnly = { pages: false, posts: false, taxonomy: false, comments: true, feeds: false }
    expect(cmsTablesForSubsystems(commentsOnly)).toEqual(['comments', 'commentables'])
    expect(cmsDisabledTables(commentsOnly)).toContain('authors')
  })

  it('gates framework CMS models according to active subsystems', () => {
    const noPosts = { pages: true, posts: false, taxonomy: true, comments: true, feeds: true }
    expect(cmsModelAllowed('Post', noPosts)).toBe(false)
    expect(cmsModelAllowed('Page', noPosts)).toBe(true)
    expect(cmsModelAllowed('Author', noPosts)).toBe(true)
    expect(cmsModelAllowed('Tag', noPosts)).toBe(true)
    expect(cmsModelAllowed('Comment', noPosts)).toBe(true)

    const commentsOnly = { pages: false, posts: false, taxonomy: false, comments: true, feeds: false }
    expect(cmsModelAllowed('Author', commentsOnly)).toBe(false)
    expect(cmsModelAllowed('Page', commentsOnly)).toBe(false)
    expect(cmsModelAllowed('Comment', commentsOnly)).toBe(true)
  })

  it('validates SQL identifier prefixes', () => {
    expect(normalizeCmsTablePrefix(undefined)).toBe('')
    expect(normalizeCmsTablePrefix('')).toBe('')
    expect(normalizeCmsTablePrefix('cms_')).toBe('cms_')
    expect(() => normalizeCmsTablePrefix('1cms_')).toThrow(RangeError)
    expect(() => normalizeCmsTablePrefix('cms-')).toThrow(RangeError)
    expect(() => normalizeCmsTablePrefix(123)).toThrow(TypeError)
  })

  it('rewrites CMS migration filenames, DDL/DML/FKs, rebuild temps, and index names while preserving core tables and string literals', () => {
    const sql = [
      '-- Keeps comments about posts intact',
      'CREATE TABLE "_qb_tmp_taggable_models" (',
      '  "id" INTEGER PRIMARY KEY AUTOINCREMENT,',
      '  "taggable_id" INTEGER not null REFERENCES "posts"("id"),',
      '  "tag_id" INTEGER not null REFERENCES "tags"("id"),',
      '  "site_id" INTEGER REFERENCES "sites"("id"),',
      '  "taggable_type" TEXT not null default \'posts\'',
      ');',
      'INSERT INTO "_qb_tmp_taggable_models" SELECT * FROM "taggable_models";',
      'DROP TABLE "taggable_models";',
      'ALTER TABLE "_qb_tmp_taggable_models" RENAME TO "taggable_models";',
      'CREATE UNIQUE INDEX IF NOT EXISTS "taggable_models_owner_unique" ON "taggable_models" ("tag_id");',
    ].join('\n')

    const rewritten = rewriteCmsMigrationForPrefix('0000000148-align-taggable_models-table.sql', sql, 'cms_')
    expect(rewritten.filename).toBe('0000000148-align-cms_taggable_models-table.sql')
    expect(rewritten.sql).toContain('-- Keeps comments about posts intact')
    expect(rewritten.sql).toContain('CREATE TABLE "_qb_tmp_cms_taggable_models"')
    expect(rewritten.sql).toContain('REFERENCES "cms_posts"("id")')
    expect(rewritten.sql).toContain('REFERENCES "cms_tags"("id")')
    expect(rewritten.sql).toContain('REFERENCES "sites"("id")')
    expect(rewritten.sql).toContain(`default 'posts'`)
    expect(rewritten.sql).toContain('RENAME TO "cms_taggable_models"')
    expect(rewritten.sql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "cms_taggable_models_owner_unique" ON "cms_taggable_models"')
  })

  it('executes every real CMS migration cleanly on SQLite under tablePrefix="cms_" alongside an unrelated bare posts table', () => {
    const migrationsDir = join(repoRoot, 'database/migrations')
    const db = new Database(':memory:')
    try {
      db.run('PRAGMA foreign_keys=ON')
      db.run('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)')
      db.run('CREATE TABLE sites (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)')
      db.run('CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, app_only_col TEXT NOT NULL)')

      let applied = 0
      for (const file of readdirSync(migrationsDir).sort()) {
        if (!file.endsWith('.sql'))
          continue
        const raw = readFileSync(join(migrationsDir, file), 'utf8')
        if (migrationFeature(file, raw) !== 'cms')
          continue
        const { sql } = rewriteCmsMigrationForPrefix(file, raw, 'cms_')
        try {
          db.exec(sql)
        }
        catch (err) {
          if (!String(err).includes('duplicate column name'))
            throw err
        }
        applied++
      }

      expect(applied).toBeGreaterThanOrEqual(20)
      const tables = (db.query(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as Array<{ name: string }>).map(r => r.name)
      expect(tables).toContain('cms_posts')
      expect(tables).toContain('cms_pages')
      expect(tables).toContain('cms_authors')
      expect(tables).toContain('cms_redirects')
      expect(tables).toContain('cms_menus')
      expect(tables).toContain('cms_menu_items')
      expect(tables).toContain('cms_page_revisions')

      const appCols = (db.query('PRAGMA table_info(posts)').all() as Array<{ name: string }>).map(r => r.name)
      expect(appCols).toEqual(['id', 'app_only_col'])

      const pageRevFks = db.query('PRAGMA foreign_key_list(cms_page_revisions)').all() as Array<{ table: string }>
      expect(pageRevFks.map(fk => fk.table).sort()).toEqual(['cms_authors', 'cms_pages'])
    }
    finally {
      db.close()
    }
  })
})

it('prefixes the same conditional and conflict-resolution targets as the migration gate', () => {
  const sql = 'ALTER TABLE IF EXISTS public.posts ADD title text; UPDATE OR IGNORE posts SET title = NULL; REPLACE INTO posts (id) VALUES (1);'
  expect(rewriteCmsMigrationForPrefix('001-auto-misc.sql', sql, 'blog_').sql)
    .toBe('ALTER TABLE IF EXISTS public.blog_posts ADD title text; UPDATE OR IGNORE blog_posts SET title = NULL; REPLACE INTO blog_posts (id) VALUES (1);')
})

it('ignores migration-like folder names on both path styles', () => {
  for (const separator of ['/', '\\']) {
    const folder = `archive-alter-posts-2025${separator}`
    expect(migrationFeature(`${folder}001-auto-misc.sql`)).toBeNull()
    expect(migrationFeature(`${folder}002-alter-orders-status.sql`)).toBe('commerce')
    expect(rewriteCmsMigrationForPrefix(`${folder}003-backfill-pages-url.sql`, '', 'blog_').filename)
      .toBe(`${folder}003-backfill-blog_pages-url.sql`)
  }
})

it('prefixes complete multiword table names in generated index filenames', () => {
  for (const suffix of ['-index', '_index']) {
    const file = `001-create-menu_items_slug_unique${suffix}-in-menu_items.sql`
    expect(rewriteCmsMigrationForPrefix(file, '', 'blog_').filename)
      .toBe(`001-create-blog_menu_items_slug_unique${suffix}-in-blog_menu_items.sql`)
  }
})
