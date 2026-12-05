import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  acquireDbConfigLock,
  buildMysqlDumpInvocation,
  db,
  escapeSqlLiteral,
  extractDownStatements,
  findMigrationFilePath,
  initializeDbConfig,
  onBeforeFirstQuery,
  quoteMysqlIdent,
  quotePostgresIdent,
  registerBeforeQueryHook,
} from '../src'

describe('Database security hardening & pre-query hooks', () => {
  describe('schema-dump escaping & credential safety', () => {
    it('passes MySQL password via MYSQL_PWD env instead of -p argv', () => {
      const { cmd, env } = buildMysqlDumpInvocation({
        name: 'app_db',
        host: '127.0.0.1',
        port: 3306,
        username: 'root',
        password: 'super-secret-password',
      })

      expect(cmd[0]).toBe('mysqldump')
      expect(cmd.join(' ')).not.toContain('super-secret-password')
      expect(cmd.some(arg => arg.startsWith('-p'))).toBe(false)
      expect(env.MYSQL_PWD).toBe('super-secret-password')
    })

    it('properly escapes embedded quotes in Postgres and MySQL identifiers', () => {
      expect(quotePostgresIdent('users')).toBe('"users"')
      expect(quotePostgresIdent('weird"table')).toBe('"weird""table"')
      expect(quoteMysqlIdent('users')).toBe('`users`')
      expect(quoteMysqlIdent('weird`table')).toBe('`weird``table`')
    })

    it('escapes backslashes and quotes in MySQL literals and quotes in SQLite/Postgres literals', () => {
      expect(escapeSqlLiteral("001_user's\\path.sql", 'mysql')).toBe("001_user''s\\\\path.sql")
      expect(escapeSqlLiteral("001_user's\\path.sql", 'sqlite')).toBe("001_user''s\\path.sql")
      expect(escapeSqlLiteral("001_user's\\path.sql", 'postgres')).toBe("001_user''s\\path.sql")
    })
  })

  describe('rollback path containment & identifier quoting', () => {
    let tempRoot: string
    let migrationsDir: string
    let siblingDir: string

    beforeAll(() => {
      tempRoot = mkdtempSync(join(tmpdir(), 'stacks-rollback-sec-'))
      migrationsDir = join(tempRoot, 'migrations')
      siblingDir = join(tempRoot, 'migrations-evil')
      mkdirSync(migrationsDir, { recursive: true })
      mkdirSync(siblingDir, { recursive: true })
      writeFileSync(join(migrationsDir, '001_create_orders.sql'), 'CREATE TABLE orders (id INT);')
      writeFileSync(join(tempRoot, 'outside.sql'), 'DROP TABLE secrets;')
      writeFileSync(join(siblingDir, 'evil.sql'), 'DROP TABLE secrets;')
    })

    afterAll(() => {
      rmSync(tempRoot, { recursive: true, force: true })
    })

    it('allows valid migration files inside migrationsDir and blocks traversal escapes', () => {
      expect(findMigrationFilePath(migrationsDir, '001_create_orders.sql')).toBe(join(migrationsDir, '001_create_orders.sql'))
      expect(findMigrationFilePath(migrationsDir, '001_create_orders')).toBe(join(migrationsDir, '001_create_orders.sql'))

      expect(findMigrationFilePath(migrationsDir, '../outside.sql')).toBeNull()
      expect(findMigrationFilePath(migrationsDir, '../outside')).toBeNull()
      expect(findMigrationFilePath(migrationsDir, '../migrations-evil/evil.sql')).toBeNull()
      expect(findMigrationFilePath(migrationsDir, '/etc/passwd')).toBeNull()
      expect(findMigrationFilePath(migrationsDir, '001_create_orders.sql\0.txt')).toBeNull()
      expect(findMigrationFilePath(migrationsDir, '')).toBeNull()
    })

    it('quotes table names in generated DROP TABLE IF EXISTS down statements', () => {
      const sql = 'CREATE TABLE "order" (id INT);\nCREATE TABLE items (id INT);'
      expect(extractDownStatements(sql, 'sqlite')).toEqual([
        'DROP TABLE IF EXISTS "items"',
        'DROP TABLE IF EXISTS "order"',
      ])
      expect(extractDownStatements(sql, 'mysql')).toEqual([
        'DROP TABLE IF EXISTS `items`',
        'DROP TABLE IF EXISTS `order`',
      ])
    })
  })

  describe('registerBeforeQueryHook & onBeforeFirstQuery', () => {
    let releaseLock: () => void
    let tempDir: string
    const cleanups: Array<() => void> = []

    beforeAll(async () => {
      releaseLock = await acquireDbConfigLock()
      tempDir = mkdtempSync(join(tmpdir(), 'stacks-before-query-'))
      initializeDbConfig({
        app: { env: 'testing' },
        database: {
          default: 'sqlite',
          connections: {
            sqlite: { database: join(tempDir, 'hooks.sqlite') },
          },
        },
      })
      await db.unsafe('CREATE TABLE IF NOT EXISTS hook_items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)').execute()
    })

    afterEach(() => {
      while (cleanups.length > 0) cleanups.pop()?.()
    })

    afterAll(() => {
      rmSync(tempDir, { recursive: true, force: true })
      releaseLock()
    })

    it('fires async pre-query hooks before direct db.* queries without recursing on hook queries', async () => {
      let hookCalls = 0
      const unsub = registerBeforeQueryHook(async () => {
        hookCalls++
        // Executing queries inside the hook must not recurse
        await db.unsafe('INSERT INTO hook_items (name) VALUES (?)', [`from-hook-${hookCalls}`]).execute()
      })
      cleanups.push(unsub)

      const rows = await db.selectFrom('hook_items').selectAll().execute()
      expect(hookCalls).toBe(1)
      expect(rows.length).toBeGreaterThanOrEqual(1)
      expect(rows.some((r: Record<string, unknown>) => r.name === 'from-hook-1')).toBe(true)
    })

    it('fires onBeforeFirstQuery exactly once and supports early cancellation', async () => {
      let firstCount = 0
      cleanups.push(onBeforeFirstQuery(async () => {
        firstCount++
      }))

      let cancelledCount = 0
      const cancel = onBeforeFirstQuery(async () => {
        cancelledCount++
      })
      cancel()

      await db.selectFrom('hook_items').selectAll().execute()
      await db.selectFrom('hook_items').selectAll().execute()

      expect(firstCount).toBe(1)
      expect(cancelledCount).toBe(0)
    })
  })
})
