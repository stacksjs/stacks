import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  acquireDbConfigLock,
  assertDestructiveCommandAllowed,
  assertSafeMigrationSql,
  createQueryBuilder,
  Database,
  DB,
  db,
  DestructiveCommandProhibitedError,
  initializeDbConfig,
  isDestructiveCommandsProhibited,
  isDestructiveSql,
  prohibitDestructiveCommands,
  resetDatabase,
  resetDatabaseConnection,
  shouldRouteToReplica,
  withPrimaryConnection,
} from '../src'

describe('DB.prohibitDestructiveCommands & query-builder withExists', () => {
  let tmpDir: string
  let releaseLock: () => void

  beforeAll(async () => {
    releaseLock = await acquireDbConfigLock()
    tmpDir = mkdtempSync(join(tmpdir(), 'stacks-db-destructive-'))
    initializeDbConfig({
      app: { env: 'testing' },
      database: {
        default: 'sqlite',
        connections: { sqlite: { database: join(tmpDir, 'test.sqlite') } },
        queryLogging: { enabled: false },
      },
    })
  })

  afterEach(() => {
    DB.prohibitDestructiveCommands(false)
  })

  afterAll(() => {
    DB.prohibitDestructiveCommands(false)
    resetDatabaseConnection()
    rmSync(tmpDir, { recursive: true, force: true })
    releaseLock()
  })

  it('toggles destructive command prohibition via DB, Database, and standalone helpers', () => {
    expect(isDestructiveCommandsProhibited()).toBe(false)
    expect(DB.isDestructiveCommandsProhibited()).toBe(false)
    expect(Database.isDestructiveCommandsProhibited()).toBe(false)

    DB.prohibitDestructiveCommands(true)
    expect(isDestructiveCommandsProhibited()).toBe(true)
    expect(DB.isDestructiveCommandsProhibited()).toBe(true)
    expect(Database.isDestructiveCommandsProhibited()).toBe(true)
    expect(() => assertDestructiveCommandAllowed('migrate:fresh')).toThrow(DestructiveCommandProhibitedError)

    Database.prohibitDestructiveCommands(false)
    expect(isDestructiveCommandsProhibited()).toBe(false)
    expect(() => assertDestructiveCommandAllowed('migrate:fresh')).not.toThrow()

    prohibitDestructiveCommands()
    expect(isDestructiveCommandsProhibited()).toBe(true)
  })

  it('blocks resetDatabase() when destructive commands are prohibited', async () => {
    DB.prohibitDestructiveCommands(true)
    const result = await resetDatabase()
    expect(result.isErr).toBe(true)
    if (result.isErr) {
      expect(result.error).toBeInstanceOf(DestructiveCommandProhibitedError)
      expect(result.error.message).toContain('prohibited')
    }
  })

  it('detects destructive SQL statements while ignoring comments and safe DDL', () => {
    expect(isDestructiveSql('DROP TABLE users;')).toBe(true)
    expect(isDestructiveSql('ALTER TABLE users DROP COLUMN bio;')).toBe(true)
    expect(isDestructiveSql('TRUNCATE TABLE sessions;')).toBe(true)
    expect(isDestructiveSql('DROP DATABASE prod;')).toBe(true)
    expect(isDestructiveSql('-- DROP TABLE users\nCREATE TABLE posts (id INTEGER PRIMARY KEY);')).toBe(false)
    expect(isDestructiveSql('ALTER TABLE users ADD COLUMN nickname TEXT;')).toBe(false)

    DB.prohibitDestructiveCommands(true)
    expect(() => assertSafeMigrationSql('DROP TABLE users;')).toThrow(DestructiveCommandProhibitedError)
    expect(() => assertSafeMigrationSql('CREATE TABLE safe_table (id INTEGER PRIMARY KEY);')).not.toThrow()
  })

  it('supports withPrimaryConnection() override in read-replica routing', () => {
    const opts = {
      policy: { autoRoute: true as const },
      replicas: [{ host: 'replica-1.internal' }],
    }
    expect(shouldRouteToReplica(opts)).toBe(true)
    withPrimaryConnection(() => {
      expect(shouldRouteToReplica(opts)).toBe(false)
    })
    expect(shouldRouteToReplica(opts)).toBe(true)
  })

  it('supports withExists on both db.selectFrom() and createQueryBuilder().selectFrom()', async () => {
    await db.unsafe('CREATE TABLE qb_users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)').execute()
    await db.unsafe('CREATE TABLE qb_posts (id INTEGER PRIMARY KEY AUTOINCREMENT, qb_user_id INTEGER, published INTEGER)').execute()

    await db.insertInto('qb_users').values({ name: 'Alice' }).execute()
    await db.insertInto('qb_users').values({ name: 'Bob' }).execute()
    await db.insertInto('qb_users').values({ name: 'Carol' }).execute()

    await db.insertInto('qb_posts').values({ qb_user_id: 1, published: 1 }).execute()
    await db.insertInto('qb_posts').values({ qb_user_id: 2, published: 0 }).execute()

    // Unconstrained via db.selectFrom()
    const rows = await db
      .selectFrom('qb_users')
      .withExists('qb_posts')
      .withExists('qb_posts as has_any_posts')
      .orderBy('id', 'asc')
      .execute() as Array<Record<string, unknown>>

    expect(rows.map(r => [r.name, r.qb_posts_exists, r.has_any_posts])).toEqual([
      ['Alice', true, true],
      ['Bob', true, true],
      ['Carol', false, false],
    ])

    // Constrained via createQueryBuilder()
    const qb = createQueryBuilder()
    const constrained = await (qb.selectFrom('qb_users') as any)
      .withExists({
        'qb_posts as has_published_posts': (q: any) => q.where('published', '=', 1),
      })
      .orderBy('id', 'asc')
      .execute() as Array<Record<string, unknown>>

    expect(constrained.map(r => [r.name, r.has_published_posts])).toEqual([
      ['Alice', true],
      ['Bob', false],
      ['Carol', false],
    ])
  })
})
