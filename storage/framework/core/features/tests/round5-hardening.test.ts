import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appModelClaimsTable, migrationTable } from '../src/index'

describe('@stacksjs/features Round 5 hardening', () => {
  it('migrationTable lowercases table names, requires -index-in-, and anchors alterMatch', () => {
    expect(migrationTable('0001-create-Posts-table.sql')).toBe('posts')
    expect(migrationTable('0002-create-posts_slug_idx-index-in-Posts.sql')).toBe('posts')
    // Must not falsely match `-in-` inside a non-index migration
    expect(migrationTable('0003-create-sign_in_logs-table.sql')).toBe('sign_in_logs')
    expect(migrationTable('0004-log-in-attempts.sql')).toBeNull()
    // Anchored alterMatch requires trailing .sql
    expect(migrationTable('0005-alter-Orders-add-status.sql')).toBe('orders')
    expect(migrationTable('0005-alter-orders-add-status.txt')).toBeNull()
  })

  it('appModelClaimsTable ignores commented-out table declarations', () => {
    const root = mkdtempSync(join(tmpdir(), 'stacks-features-comments-'))
    try {
      mkdirSync(join(root, 'app/Models'), { recursive: true })
      writeFileSync(join(root, 'app/Models/Custom.ts'), [
        '// table: \'posts\'',
        '/* table: "orders" */',
        'export default defineModel({ name: "Custom", table: "custom_items" })',
      ].join('\n'))

      expect(appModelClaimsTable('posts', root)).toBe(false)
      expect(appModelClaimsTable('orders', root)).toBe(false)
      expect(appModelClaimsTable('custom_items', root)).toBe(true)
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
