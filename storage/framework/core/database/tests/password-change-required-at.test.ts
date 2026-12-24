import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { usersPasswordChangeRequiredAtSql } from '../src/auth-tables'
import { USERS_GUARANTEED_COLUMNS } from '../src/managed-columns'
import { sqlHelpers } from '../src/sql-helpers'

/**
 * stacksjs/stacks#3605: an account can be disabled, and `users.password_change_required_at`
 * says when. It is guaranteed the way `last_login_at` is: a dialect-aware
 * ALTER built once in auth-tables.ts and run, failure-swallowed, by
 * `ensureUsersAuthColumns`, so every app has it whatever its User model
 * declares.
 */
describe('users.password_change_required_at defensive ALTER ', () => {
  test('per-dialect DDL', () => {
    expect(usersPasswordChangeRequiredAtSql(sqlHelpers('sqlite'))).toBe('ALTER TABLE users ADD COLUMN password_change_required_at TIMESTAMP')
    expect(usersPasswordChangeRequiredAtSql(sqlHelpers('postgres'))).toBe('ALTER TABLE users ADD COLUMN password_change_required_at TIMESTAMP')
    // DATETIME NULL, as for last_login_at: no implicit NOT NULL zero date,
    // no session-timezone conversion.
    expect(usersPasswordChangeRequiredAtSql(sqlHelpers('mysql'))).toBe('ALTER TABLE users ADD COLUMN password_change_required_at DATETIME NULL')
  })

  test('the committed users table lacks it until the ALTER runs, then an account is enabled until it is set', () => {
    const db = new Database(':memory:')
    db.exec(readFileSync(resolve(__dirname, '../../../../..', 'database/migrations/0000000044-create-users-table.sql'), 'utf8'))
    db.run(`INSERT INTO users (name, email, password) VALUES ('U', 'u@example.com', 'hash')`)
    expect(() => db.run(`UPDATE users SET password_change_required_at = '2026-12-09 00:00:00' WHERE id = 1`)).toThrow(/no such column/i)

    db.exec(usersPasswordChangeRequiredAtSql(sqlHelpers('sqlite')))
    expect((db.query('SELECT password_change_required_at FROM users WHERE id = 1').get() as { password_change_required_at: string | null }).password_change_required_at).toBeNull()
    db.run(`UPDATE users SET password_change_required_at = '2026-12-09 00:00:00' WHERE id = 1`)
    expect((db.query('SELECT password_change_required_at FROM users WHERE id = 1').get() as { password_change_required_at: string }).password_change_required_at).toBe('2026-12-09 00:00:00')
    expect(() => db.exec(usersPasswordChangeRequiredAtSql(sqlHelpers('sqlite')))).toThrow(/duplicate column/i)
    db.close()
  })

  test('ensureUsersAuthColumns runs it, and the migration differ never proposes dropping it', () => {
    const source = readFileSync(resolve(__dirname, '../src/auth-tables.ts'), 'utf-8')
    const body = source.slice(source.indexOf('export async function ensureUsersAuthColumns'), source.indexOf('export async function migrateAuthTables'))
    expect(body).toMatch(/usersPasswordChangeRequiredAtSql\(sql\)/)
    expect(USERS_GUARANTEED_COLUMNS).toContain('password_change_required_at')
  })
})
