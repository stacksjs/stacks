import { describe, expect, it } from 'bun:test'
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

describe('features manifest & migration gating deep edge cases', () => {
  it('ensures FEATURE_TABLES has zero overlapping tables across distinct features', () => {
    const seen = new Map<string, string>()
    for (const feature of FEATURE_NAMES) {
      expect(FEATURE_FILES[feature].length).toBeGreaterThan(0)
      for (const table of FEATURE_TABLES[feature]) {
        const previous = seen.get(table)
        expect(previous).toBeUndefined()
        seen.set(table, feature)
      }
    }
    // Ungated shared tables must never be accidentally claimed
    for (const ungated of ['users', 'subscribers', 'subscriber_emails', 'subscriptions', 'payment_webhook_events', 'email_lists', 'email_list_subscribers', 'categorizable_models']) {
      expect(seen.has(ungated)).toBe(false)
    }
  })

  it('parses create, alter, and index migration filenames accurately including case and unrecognised shapes', () => {
    expect(migrationTable('0000000045-create-posts-table.sql')).toBe('posts')
    expect(migrationTable('0000000085-alter-posts-author_id.sql')).toBe('posts')
    expect(migrationTable('0000000090-create-posts_slug_unique-index-in-posts.sql')).toBe('posts')
    expect(migrationTable('0000000091-create-order_items_sku_index-in-order_items.sql')).toBe('order_items')
    expect(migrationTable('0000000099-CREATE-BOARDS-TABLE.SQL')).toBe('BOARDS')
    expect(migrationTable('0000000001-seed-initial-data.sql')).toBeNull()
    expect(migrationTable('README.md')).toBeNull()

    expect(migrationFeature('0000000045-create-posts-table.sql')).toBe('cms')
    expect(migrationFeature('0000000046-alter-orders-add-discount.sql')).toBe('commerce')
    expect(migrationFeature('0000000047-create-jobs_queue_idx-index-in-jobs.sql')).toBe('queue')
    expect(migrationFeature('0000000048-create-users-table.sql')).toBeNull()
    expect(migrationFeature('0000000049-custom-script.sql')).toBeNull()
  })

  it('appModelFiles excludes byte-identical feature templates, dotfiles, and index files, while keeping modified or custom models', () => {
    const root = mkdtempSync(join(tmpdir(), 'stacks-features-app-'))
    const templates = mkdtempSync(join(tmpdir(), 'stacks-features-tpl-'))
    try {
      // Missing app/Models returns empty
      expect(appModelFiles(root, templates)).toEqual([])

      mkdirSync(join(root, 'app/Models/Content'), { recursive: true })
      mkdirSync(join(templates, 'app/Models/Content'), { recursive: true })

      const postTemplate = `export default { name: 'Post', table: 'posts' }\n`
      writeFileSync(join(templates, 'app/Models/Content/Post.ts'), postTemplate)
      // Unmodified published copy -> excluded
      writeFileSync(join(root, 'app/Models/Content/Post.ts'), postTemplate)
      // Modified copy of feature template -> included
      writeFileSync(join(templates, 'app/Models/Tag.ts'), `export default { name: 'Tag', table: 'tags' }\n`)
      writeFileSync(join(root, 'app/Models/Tag.ts'), `export default { name: 'Tag', table: 'custom_tags' }\n`)
      // Custom user model -> included
      writeFileSync(join(root, 'app/Models/Invoice.ts'), `export default { name: 'Invoice', table: 'invoices' }\n`)
      // Ignored files: dotfile, index.ts, non-js/ts file
      writeFileSync(join(root, 'app/Models/.hidden.ts'), `export default {}\n`)
      writeFileSync(join(root, 'app/Models/index.ts'), `export {}\n`)
      writeFileSync(join(root, 'app/Models/notes.md'), `# notes\n`)

      const files = appModelFiles(root, templates)
      expect(files).toEqual([
        join(root, 'app/Models/Invoice.ts'),
        join(root, 'app/Models/Tag.ts'),
      ])

      expect(appModelClaimsTable('invoices', root, templates)).toBe(true)
      expect(appModelClaimsTable('custom_tags', root, templates)).toBe(true)
      // Byte-identical scaffolded Post.ts does NOT count as user-claimed
      expect(appModelClaimsTable('posts', root, templates)).toBe(false)
      // Regex metacharacters in table name are safely escaped
      expect(appModelClaimsTable('.*', root, templates)).toBe(false)
    }
    finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(templates, { recursive: true, force: true })
    }
  })
})
