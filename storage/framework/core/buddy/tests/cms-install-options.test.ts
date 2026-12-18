import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  copyFeatureMigrations,
  featureMigrationCounts,
  parseCmsSubsystemFlags,
  readCmsTablePrefix,
  setCmsConfigOptions,
} from '../src/commands/features'

const roots: string[] = []

function makeProject(): { root: string, defaultsRoot: string, templateRoot: string } {
  const root = mkdtempSync(join(tmpdir(), 'stacks-cms-install-'))
  roots.push(root)
  const defaultsRoot = join(root, 'node_modules/@stacksjs/defaults')
  const migrationsSrc = join(defaultsRoot, 'project/database/migrations')
  const templateRoot = join(root, 'storage/framework/defaults')
  mkdirSync(migrationsSrc, { recursive: true })
  mkdirSync(join(templateRoot, 'app/Models/Content'), { recursive: true })
  mkdirSync(join(root, 'config'), { recursive: true })

  // Seed representative CMS migrations (including generic SQL-inferred files).
  writeFileSync(join(migrationsSrc, '0000000023-create-pages-table.sql'), 'CREATE TABLE "pages" ("id" INTEGER PRIMARY KEY, "site_id" INTEGER REFERENCES "sites"("id"));\n')
  writeFileSync(join(migrationsSrc, '0000000026-create-authors-table.sql'), 'CREATE TABLE "authors" ("id" INTEGER PRIMARY KEY, "email" TEXT);\n')
  writeFileSync(join(migrationsSrc, '0000000045-create-posts-table.sql'), 'CREATE TABLE "posts" ("id" INTEGER PRIMARY KEY, "author_id" INTEGER REFERENCES "authors"("id"));\n')
  writeFileSync(join(migrationsSrc, '0000000100-create-tags-table.sql'), 'CREATE TABLE "tags" ("id" INTEGER PRIMARY KEY, "name" TEXT);\n')
  writeFileSync(join(migrationsSrc, '0000000119-create-taggable_models-table.sql'), 'CREATE TABLE "taggable_models" ("id" INTEGER PRIMARY KEY, "tag_id" INTEGER, "taggable_id" INTEGER);\n')
  writeFileSync(join(migrationsSrc, '0000000132-add-trait-model-owner-ids.sql'), 'ALTER TABLE "taggable_models" ADD COLUMN "extra" INTEGER;\n')
  writeFileSync(join(migrationsSrc, '0000000120-create-commentables-table.sql'), 'CREATE TABLE "commentables" ("id" INTEGER PRIMARY KEY, "body" TEXT);\n')
  writeFileSync(join(migrationsSrc, '1785502251846-create-redirects-table.sql'), 'CREATE TABLE "redirects" ("id" INTEGER PRIMARY KEY, "from_path" TEXT);\n')
  writeFileSync(join(migrationsSrc, '1785502251861-auto-misc.sql'), 'CREATE TABLE "_qb_tmp_redirects" ("id" INTEGER PRIMARY KEY);\nDROP TABLE "redirects";\nALTER TABLE "_qb_tmp_redirects" RENAME TO "redirects";\n')

  return { root, defaultsRoot, templateRoot }
}

afterEach(() => {
  for (const dir of roots.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

describe('parseCmsSubsystemFlags (#3710)', () => {
  it('defaults to all enabled with no config patch when no flags are given', () => {
    const res = parseCmsSubsystemFlags()
    expect(res.resolved).toEqual({ pages: true, posts: true, taxonomy: true, comments: true, feeds: true })
    expect(res.configPatch).toBeUndefined()
  })

  it('parses --only and --without comma-separated or repeated flags', () => {
    const only = parseCmsSubsystemFlags('pages,feeds')
    expect(only.resolved).toEqual({ pages: true, posts: false, taxonomy: false, comments: false, feeds: true })
    expect(only.configPatch).toEqual({ pages: true, posts: false, taxonomy: false, comments: false, feeds: true })

    const without = parseCmsSubsystemFlags(undefined, ['posts', 'comments'])
    expect(without.resolved).toEqual({ pages: true, posts: false, taxonomy: true, comments: false, feeds: true })
    expect(without.configPatch).toEqual({ posts: false, comments: false })
  })

  it('rejects unknown subsystem names and combining --only with --without', () => {
    expect(() => parseCmsSubsystemFlags('pages', 'posts')).toThrow('not both')
    expect(() => parseCmsSubsystemFlags('bogus')).toThrow('Unknown CMS subsystem "bogus"')
  })
})

describe('setCmsConfigOptions & readCmsTablePrefix (#3710)', () => {
  it('persists tablePrefix and subsystems into config/cms.ts and updates them cleanly on subsequent calls', async () => {
    const { root } = makeProject()
    writeFileSync(join(root, 'config/cms.ts'), `import type { CmsConfig } from '@stacksjs/types'\n\nexport default {\n  enabled: true,\n} satisfies CmsConfig\n`)

    const changed = await setCmsConfigOptions({
      root,
      tablePrefix: 'cms_',
      subsystems: { posts: false },
    })
    expect(changed).toBe(true)
    expect(readCmsTablePrefix(root)).toBe('cms_')

    const src = readFileSync(join(root, 'config/cms.ts'), 'utf8')
    expect(src).toContain(`tablePrefix: 'cms_'`)
    expect(src).toContain('subsystems: {\n    posts: false,\n  }')

    // Dry run reports change without mutating disk.
    const dryChanged = await setCmsConfigOptions({ root, tablePrefix: 'blog_', dryRun: true })
    expect(dryChanged).toBe(true)
    expect(readCmsTablePrefix(root)).toBe('cms_')

    // Updating existing properties replaces in place rather than duplicating.
    await setCmsConfigOptions({ root, tablePrefix: 'blog_', subsystems: { pages: true, posts: false } })
    const updated = readFileSync(join(root, 'config/cms.ts'), 'utf8')
    expect(updated.match(/tablePrefix:/g)).toHaveLength(1)
    expect(updated.match(/subsystems:/g)).toHaveLength(1)
    expect(readCmsTablePrefix(root)).toBe('blog_')
  })
})

describe('copyFeatureMigrations for CMS subsystems, prefixing, and bare posts collision avoidance (#3710)', () => {
  it('filters out posts and taggable_models migrations when posts subsystem is disabled', async () => {
    const { root, defaultsRoot, templateRoot } = makeProject()
    const copied = await copyFeatureMigrations('cms', root, {
      subsystems: { posts: false },
      defaultsRoot,
      templateRoot,
    })

    expect(copied).toContain('0000000023-create-pages-table.sql')
    expect(copied).toContain('0000000026-create-authors-table.sql')
    expect(copied).toContain('0000000100-create-tags-table.sql')
    expect(copied).toContain('1785502251861-auto-misc.sql')
    expect(copied).not.toContain('0000000045-create-posts-table.sql')
    expect(copied).not.toContain('0000000119-create-taggable_models-table.sql')
    expect(copied).not.toContain('0000000132-add-trait-model-owner-ids.sql')
  })

  it('skips unprefixed posts migrations when app/Models/Post.ts claims table "posts" and leaves existing app posts migration untouched', async () => {
    const { root, defaultsRoot, templateRoot } = makeProject()
    mkdirSync(join(root, 'app/Models'), { recursive: true })
    writeFileSync(join(root, 'app/Models/Post.ts'), `export default { name: 'Post', table: 'posts' }\n`)
    mkdirSync(join(root, 'database/migrations'), { recursive: true })
    writeFileSync(join(root, 'database/migrations/0000000001-create-posts-table.sql'), 'CREATE TABLE "posts" ("id" INTEGER PRIMARY KEY, "app_col" TEXT);\n')

    const copied = await copyFeatureMigrations('cms', root, { defaultsRoot, templateRoot })
    expect(copied).toContain('0000000023-create-pages-table.sql')
    expect(copied).not.toContain('0000000045-create-posts-table.sql')

    const appSql = readFileSync(join(root, 'database/migrations/0000000001-create-posts-table.sql'), 'utf8')
    expect(appSql).toContain('app_col')
  })

  it('rewrites filenames and SQL with tablePrefix="cms_" alongside an app-owned posts table and stays idempotent', async () => {
    const { root, defaultsRoot, templateRoot } = makeProject()
    mkdirSync(join(root, 'app/Models'), { recursive: true })
    writeFileSync(join(root, 'app/Models/Post.ts'), `export default { name: 'Post', table: 'posts' }\n`)
    mkdirSync(join(root, 'database/migrations'), { recursive: true })
    writeFileSync(join(root, 'database/migrations/0000000001-create-posts-table.sql'), 'CREATE TABLE "posts" ("id" INTEGER PRIMARY KEY, "app_col" TEXT);\n')

    const copied = await copyFeatureMigrations('cms', root, {
      tablePrefix: 'cms_',
      defaultsRoot,
      templateRoot,
    })

    expect(copied).toContain('0000000045-create-cms_posts-table.sql')
    expect(copied).toContain('0000000023-create-cms_pages-table.sql')
    expect(copied).toContain('1785502251861-auto-misc.sql')

    const cmsPostsSql = readFileSync(join(root, 'database/migrations/0000000045-create-cms_posts-table.sql'), 'utf8')
    expect(cmsPostsSql).toContain('CREATE TABLE "cms_posts"')
    expect(cmsPostsSql).toContain('REFERENCES "cms_authors"("id")')

    const autoMiscSql = readFileSync(join(root, 'database/migrations/1785502251861-auto-misc.sql'), 'utf8')
    expect(autoMiscSql).toContain('RENAME TO "cms_redirects"')

    // Re-running with the same prefix is an idempotent no-op.
    const secondRun = await copyFeatureMigrations('cms', root, {
      tablePrefix: 'cms_',
      defaultsRoot,
      templateRoot,
    })
    expect(secondRun).toEqual([])

    // featureMigrationCounts recognizes prefixed CMS migrations (plus the app's bare posts file).
    await setCmsConfigOptions({ root, tablePrefix: 'cms_' })
    const counts = featureMigrationCounts('cms', root)
    expect(counts.active).toBe(readdirSync(join(root, 'database/migrations')).length)
  })
})
