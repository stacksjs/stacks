import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { usersLastLoginAtSql } from '../src/auth-tables'
import { USERS_GUARANTEED_COLUMNS } from '../src/managed-columns'
import { sqlHelpers } from '../src/sql-helpers'

/**
 * stacksjs/stacks#3606: an access review needs each account's last sign-in,
 * and Stacks recorded none. `users.last_login_at` is guaranteed the way
 * `password_changed_at` is: a dialect-aware ALTER built once in
 * auth-tables.ts and run, failure-swallowed, by `ensureUsersAuthColumns`.
 */
describe('users.last_login_at defensive ALTER (stacksjs/stacks#3606)', () => {
  test('per-dialect DDL', () => {
    expect(usersLastLoginAtSql(sqlHelpers('sqlite'))).toBe('ALTER TABLE users ADD COLUMN last_login_at TIMESTAMP')
    expect(usersLastLoginAtSql(sqlHelpers('postgres'))).toBe('ALTER TABLE users ADD COLUMN last_login_at TIMESTAMP')
    // DATETIME NULL for the same reasons as password_changed_at: no implicit
    // NOT NULL zero date, no session-timezone conversion.
    expect(usersLastLoginAtSql(sqlHelpers('mysql'))).toBe('ALTER TABLE users ADD COLUMN last_login_at DATETIME NULL')
  })

  test('the committed users table lacks it until the ALTER runs, then stores a stamp', () => {
    const db = new Database(':memory:')
    db.exec(readFileSync(resolve(__dirname, '../../../../..', 'database/migrations/0000000044-create-users-table.sql'), 'utf8'))
    db.run(`INSERT INTO users (name, email, password) VALUES ('U', 'u@example.com', 'hash')`)
    expect(() => db.run(`UPDATE users SET last_login_at = '2026-12-04 00:00:00' WHERE id = 1`)).toThrow(/no such column/i)

    db.exec(usersLastLoginAtSql(sqlHelpers('sqlite')))
    db.run(`UPDATE users SET last_login_at = '2026-12-04 00:00:00' WHERE id = 1`)
    expect((db.query('SELECT last_login_at FROM users WHERE id = 1').get() as { last_login_at: string }).last_login_at).toBe('2026-12-04 00:00:00')
    expect(() => db.exec(usersLastLoginAtSql(sqlHelpers('sqlite')))).toThrow(/duplicate column/i)
    db.close()
  })

  test('ensureUsersAuthColumns runs it, and the migration differ never proposes dropping it', () => {
    const source = readFileSync(resolve(__dirname, '../src/auth-tables.ts'), 'utf-8')
    const body = source.slice(source.indexOf('export async function ensureUsersAuthColumns'), source.indexOf('export async function migrateAuthTables'))
    expect(body).toMatch(/usersLastLoginAtSql\(sql\)/)
    expect(USERS_GUARANTEED_COLUMNS).toContain('last_login_at')
  })
})
