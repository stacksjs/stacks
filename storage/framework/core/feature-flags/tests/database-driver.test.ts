import { afterAll, describe, expect, it } from 'bun:test'
import { createQueryBuilder, setConfig } from '@stacksjs/query-builder'
import { DatabaseFeatureFlagDriver } from '../src/drivers/database'
import { FeatureFlagStoreError } from '../src/errors'
import { featureFlagMigrationSql } from '../src/schema'

/*
 * `setConfig` is PROCESS-WIDE query-builder state, not this file's own.
 *
 * Pointing it at `:memory:` here and leaving it there meant every later test
 * file in the run shared a query-builder configured for a database this file
 * owns - and once the in-memory handle went away, `db` queries elsewhere threw
 * `RangeError: Cannot use a closed database`. It cost `core/email` two tests
 * that pass on their own (stacksjs/stacks#2415).
 *
 * The `afterAll` below hands the shared caches back so the next file rebuilds
 * from the app config.
 */
setConfig({ dialect: 'sqlite', database: { database: ':memory:' } } as any)
const database = createQueryBuilder() as any
const driver = new DatabaseFeatureFlagDriver(database, {
  table: 'test_feature_flags',
  dialect: 'sqlite',
  autoCreate: true,
})

afterAll(async () => {
  await database.unsafe('DROP TABLE IF EXISTS test_feature_flags').execute()

  /*
   * Drop both cached layers - the Stacks `db` proxy's query builder and the
   * connection bun-query-builder caches under it - so nothing downstream is
   * left holding this file's in-memory database.
   *
   * Imported HERE rather than at module scope: importing `@stacksjs/database`
   * before the `setConfig` above initializes the shared config against the app
   * database, and this file's own tests then run against a connection it does
   * not own.
   */
  const { resetDatabaseConnection } = await import('@stacksjs/database')

  resetDatabaseConnection()
})

describe('DatabaseFeatureFlagDriver', () => {
  it('provisions package-owned SQLite schema only when configured', async () => {
    await driver.set('checkout', 'user:1', true)
    const rows = await database.unsafe("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'test_feature_flags'").execute()
    expect(rows).toEqual([{ name: 'test_feature_flags' }])
  })

  it('creates, updates, and reads JSON values', async () => {
    await driver.set('layout', 'user:1', { variant: 'compact', density: 2 })
    expect(await driver.get('layout', 'user:1')).toEqual({ variant: 'compact', density: 2 })

    await driver.set('layout', 'user:1', { variant: 'visual', density: 1 })
    expect(await driver.get('layout', 'user:1')).toEqual({ variant: 'visual', density: 1 })

    const rows = await database.unsafe("SELECT COUNT(*) AS count FROM test_feature_flags WHERE name = 'layout' AND scope = 'user:1'").execute()
    expect(Number(rows[0].count)).toBe(1)
  })

  it('preserves one row under concurrent first writes', async () => {
    await Promise.all(Array.from({ length: 20 }, (_, index) => driver.set('race', 'global', index)))
    const rows = await database.unsafe("SELECT COUNT(*) AS count FROM test_feature_flags WHERE name = 'race' AND scope = 'global'").execute()
    expect(Number(rows[0].count)).toBe(1)
    expect(typeof await driver.get('race', 'global')).toBe('number')
  })

  it('lists and deletes scoped values', async () => {
    await driver.set('a', 'tenant:1', true)
    await driver.set('b', 'tenant:1', 'variant')
    await driver.set('a', 'tenant:2', false)
    expect(await driver.stored('tenant:1')).toEqual({ a: true, b: 'variant' })

    await driver.delete('a', 'tenant:1')
    expect(await driver.stored('tenant:1')).toEqual({ b: 'variant' })
    await driver.deleteForAllScopes(['a'])
    expect(await driver.get('a', 'tenant:2')).toBeUndefined()
  })

  it('clears the table without dropping package schema', async () => {
    await driver.clear()
    expect(await driver.stored('tenant:1')).toEqual({})
    await driver.set('after-clear', 'global', true)
    expect(await driver.get('after-clear', 'global')).toBe(true)
  })

  it('add() stores a value only when none is stored, and returns the stored one', async () => {
    expect(await driver.add('first-wins', 'user:9', 'compact')).toBe('compact')
    expect(await driver.add('first-wins', 'user:9', 'visual')).toBe('compact')
    const other = new DatabaseFeatureFlagDriver(database, { table: 'test_feature_flags', dialect: 'sqlite' })
    expect(await other.add('first-wins', 'user:9', 'visual')).toBe('compact')
    expect(await driver.get('first-wins', 'user:9')).toBe('compact')
  })

  it('generates safe dialect-specific publishable SQL', () => {
    expect(featureFlagMigrationSql({ dialect: 'sqlite', table: 'flags' })).toHaveLength(2)
    expect(featureFlagMigrationSql({ dialect: 'postgres', table: 'flags' }).join(' ')).toContain('TIMESTAMPTZ')
    expect(featureFlagMigrationSql({ dialect: 'mysql', table: 'flags' })).toHaveLength(1)
    expect(() => featureFlagMigrationSql({ table: 'flags; DROP TABLE users' })).toThrow(FeatureFlagStoreError)
  })

  it('reports corrupt stored JSON with flag context', async () => {
    await database.unsafe("INSERT INTO test_feature_flags (name, scope, value) VALUES ('corrupt', 'global', '{bad')").execute()
    await expect(driver.get('corrupt', 'global')).rejects.toThrow(/corrupt/)
  })

  it('does not provision schema unless autoCreate is enabled', async () => {
    const manual = new DatabaseFeatureFlagDriver(database, { table: 'missing_flags' })
    await expect(manual.get('flag', 'global')).rejects.toThrow(/no such table/i)
  })
})

describe('DatabaseFeatureFlagDriver with decisions and rollouts', () => {
  it('lists every stored scope of one feature', async () => {
    await driver.set('listed', 'model:Team:1', true)
    await driver.set('listed', 'model:Team:2', { $feature: { value: false, expiresAt: null } })
    await driver.set('unrelated', 'model:Team:3', true)
    expect(await driver.scopes('listed')).toEqual({
      'model:Team:1': true,
      'model:Team:2': { $feature: { value: false, expiresAt: null } },
    })
    expect(await driver.scopes('nothing-stored')).toEqual({})
  })

  it('round-trips an expiring decision and a rollout through the manager', async () => {
    const { createFeatureFlags } = await import('../src/manager')
    const clock = { now: Date.UTC(2026, 0, 1) }
    const flags = createFeatureFlags({ driver, now: () => clock.now })
    flags.define('db-beta', false)

    await flags.activate('db-beta', true, { id: 5, featureFlagType: 'Team' }, { expiresAt: clock.now + 1000 })
    await flags.rollout('db-beta', 0)
    expect(await flags.runWithFeatureCache(() => flags.active('db-beta', { id: 5, featureFlagType: 'Team' }))).toBe(true)
    expect(await flags.assignments('db-beta')).toEqual([
      { scopeKey: 'model:Team:5', value: true, expiresAt: new Date(clock.now + 1000) },
    ])
    expect(await flags.rolloutOf('db-beta')).toEqual({ percentage: 0, value: true, expiresAt: null })

    clock.now += 1000
    expect(await flags.runWithFeatureCache(() => flags.active('db-beta', { id: 5, featureFlagType: 'Team' }))).toBe(false)
    expect(await flags.assignments('db-beta')).toEqual([])
  })
})

it('compares a row and deletes it in one SQLite statement', async () => {
  await driver.set('renewal', 'global', 'new')
  await driver.deleteIfUnchanged('renewal', 'global', 'old')
  expect(await driver.get('renewal', 'global')).toBe('new')
  await driver.deleteIfUnchanged('renewal', 'global', 'new')
  expect(await driver.get('renewal', 'global')).toBeUndefined()
})

it('persists a renewal when expiry cleanup races the write', async () => {
  const { createFeatureFlags } = await import('../src/manager')
  const writer = createFeatureFlags({ driver, now: () => 100 })
  await writer.activate('race-renewal', false, null, { expiresAt: 101 })
  const expired = await driver.get('race-renewal', 'global')
  expect(expired).toBeDefined()
  // Both operations start together. A read-before-update would yield to
  // cleanup just after finding the expired row.
  await Promise.all([
    driver.set('race-renewal', 'global', true),
    driver.deleteIfUnchanged('race-renewal', 'global', expired!),
  ])
  const reader = createFeatureFlags({ driver: new DatabaseFeatureFlagDriver(database, { table: driver.table }), now: () => 102 })
  expect(await reader.active('race-renewal')).toBe(true)
})

it('writes MySQL-compatible TIMESTAMP values for set and add', async () => {
  // SQLite preserves the timestamp strings the driver passes to the builder.
  const mysql = new DatabaseFeatureFlagDriver(database, { table: driver.table, dialect: 'mysql' })
  await mysql.set('mysql-time', 'tenant:1', true)
  await mysql.add('mysql-time', 'tenant:2', false)
  const rows = await database.selectFrom(driver.table)
    .where('name', '=', 'mysql-time')
    .select(['created_at', 'updated_at'])
    .execute()
  expect(rows).toHaveLength(2)
  for (const row of rows) {
    expect(row.created_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
    expect(row.updated_at).toBe(row.created_at)
  }
})
