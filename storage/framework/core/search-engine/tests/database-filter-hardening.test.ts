import { describe, expect, it } from 'bun:test'
import { buildDatabaseFilterSql } from '../src/drivers/database'

describe('database search driver recursive-descent filter parser', () => {
  it('preserves parenthesized OR inside AND (prevents cross-tenant leak)', () => {
    const res = buildDatabaseFilterSql(`(status = 'draft' OR status = 'review') AND tenant_id = 5`, 'sqlite')
    expect(res.sql).toBe('((("status" = ? OR "status" = ?)) AND "tenant_id" = ?)')
    expect(res.params).toEqual(['draft', 'review', 5])
  })

  it('keeps quoted AND/OR keywords intact as literal string values', () => {
    const res = buildDatabaseFilterSql(`title = 'Tom AND Jerry OR Spike' AND active = true`, 'sqlite')
    expect(res.sql).toBe('("title" = ? AND "active" = ?)')
    expect(res.params).toEqual(['Tom AND Jerry OR Spike', 1])
  })

  it('binds native booleans on Postgres and integers on SQLite/MySQL', () => {
    const pg = buildDatabaseFilterSql(`published = true AND archived = false`, 'postgres')
    expect(pg.params).toEqual([true, false])

    const sqlite = buildDatabaseFilterSql(`published = true AND archived = false`, 'sqlite')
    expect(sqlite.params).toEqual([1, 0])

    const mysql = buildDatabaseFilterSql(`published = true`, 'mysql')
    expect(mysql.sql).toBe('`published` = ?')
    expect(mysql.params).toEqual([1])
  })

  it('supports IN, NOT IN, NOT, and IS [NOT] NULL', () => {
    const inRes = buildDatabaseFilterSql(`status IN ['open', 'pending'] AND role NOT IN ('guest', 'banned')`, 'sqlite')
    expect(inRes.sql).toBe('("status" IN (?, ?) AND "role" NOT IN (?, ?))')
    expect(inRes.params).toEqual(['open', 'pending', 'guest', 'banned'])

    const nullRes = buildDatabaseFilterSql(`deleted_at IS NULL AND verified_at IS NOT NULL`, 'postgres')
    expect(nullRes.sql).toBe('("deleted_at" IS NULL AND "verified_at" IS NOT NULL)')
    expect(nullRes.params).toEqual([])
  })

  it('throws on malformed filter syntax instead of silently dropping clauses', () => {
    expect(() => buildDatabaseFilterSql(`(status = 'open' AND tenant_id = 5`, 'sqlite')).toThrow(/Unbalanced parentheses/)
    expect(() => buildDatabaseFilterSql(`status LIKE '%foo%'`, 'sqlite')).toThrow(/Expected comparison operator/)
    expect(() => buildDatabaseFilterSql(`title = 'unterminated`, 'sqlite')).toThrow(/Unterminated quoted string/)
  })
})
