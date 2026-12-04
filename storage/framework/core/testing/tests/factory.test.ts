import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { afterAll, beforeEach, describe, expect, it } from 'bun:test'

const DB_PATH = join(tmpdir(), `stacks-testing-factory-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = DB_PATH
process.env.APP_ENV = 'testing'

for (const suffix of ['', '-wal', '-shm']) {
  if (existsSync(`${DB_PATH}${suffix}`))
    unlinkSync(`${DB_PATH}${suffix}`)
}

const { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')

const release = await acquireDbConfigLock()
try {
  await ensureDatabaseConfigLoaded()
  initializeDbConfig({
    app: { env: 'testing' },
    database: { default: 'sqlite', connections: { sqlite: { database: DB_PATH, prefix: '' } } },
  })
}
finally {
  release()
}

const {
  assertDatabaseCount,
  assertDatabaseHas,
  clearFactoryDefinitions,
  defineFactoryState,
  Factory,
  factory,
} = await import('../src/database')

await db.unsafe(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name VARCHAR(255) NOT NULL,
    email VARCHAR(255) NOT NULL,
    role VARCHAR(50) NOT NULL DEFAULT 'member',
    active INTEGER NOT NULL DEFAULT 1
  )
`).execute()

await db.unsafe(`
  CREATE TABLE IF NOT EXISTS posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    author_id INTEGER,
    title VARCHAR(255) NOT NULL,
    status VARCHAR(50) NOT NULL DEFAULT 'draft'
  )
`).execute()

await db.unsafe(`
  CREATE TABLE IF NOT EXISTS roles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name VARCHAR(100) NOT NULL
  )
`).execute()

await db.unsafe(`
  CREATE TABLE IF NOT EXISTS role_user (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    role_id INTEGER NOT NULL,
    assigned_by VARCHAR(100)
  )
`).execute()

await db.unsafe(`
  CREATE TABLE IF NOT EXISTS custom_pivots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    role_id INTEGER NOT NULL,
    priority INTEGER NOT NULL DEFAULT 0
  )
`).execute()

beforeEach(async () => {
  await db.unsafe('DELETE FROM custom_pivots').execute()
  await db.unsafe('DELETE FROM role_user').execute()
  await db.unsafe('DELETE FROM posts').execute()
  await db.unsafe('DELETE FROM roles').execute()
  await db.unsafe('DELETE FROM users').execute()

  clearFactoryDefinitions()

  let userSeq = 0
  Factory.define('User', () => {
    userSeq++
    return {
      name: `User ${userSeq}`,
      email: `user${userSeq}@example.com`,
      role: 'member',
      active: 1,
    }
  })

  let postSeq = 0
  Factory.define('Post', () => {
    postSeq++
    return {
      title: `Post ${postSeq}`,
      status: 'draft',
    }
  })

  let roleSeq = 0
  Factory.define('Role', () => {
    roleSeq++
    return {
      name: `role-${roleSeq}`,
    }
  })

  defineFactoryState('User', 'admin', () => ({ role: 'admin' }))
  defineFactoryState('User', 'suspended', { active: 0 })
  defineFactoryState('Post', 'published', { status: 'published' })
})

afterAll(() => {
  clearFactoryDefinitions()
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(`${DB_PATH}${suffix}`))
      unlinkSync(`${DB_PATH}${suffix}`)
  }
})

describe('FactoryBuilder', () => {
  it('supports backward-compatible make, makeMany, create, and createMany', async () => {
    const made = await factory('User').make({ name: 'Ada' })
    expect(made.name).toBe('Ada')
    await assertDatabaseCount('users', 0)

    const manyMade = await factory('User').makeMany(3)
    expect(manyMade).toHaveLength(3)
    await assertDatabaseCount('users', 0)

    const created = await factory('User').create({ email: 'ada@example.com' })
    expect(created.id).toBeDefined()
    expect(created.email).toBe('ada@example.com')

    const manyCreated = await factory('User').createMany(2, { role: 'editor' })
    expect(manyCreated).toHaveLength(2)
    await assertDatabaseCount('users', 3)
    await assertDatabaseCount('users', 2, { role: 'editor' })
  })

  it('supports .count(n) returning arrays for make() and create()', async () => {
    const made = await factory('User').count(3).make()
    expect(Array.isArray(made)).toBe(true)
    expect(made).toHaveLength(3)
    await assertDatabaseCount('users', 0)

    const created = await factory('User').count(4).create()
    expect(created).toHaveLength(4)
    await assertDatabaseCount('users', 4)

    expect(() => factory('User').count(0)).toThrow(/positive integer count/)
    expect(() => factory('User').count(-2)).toThrow(/positive integer count/)
  })

  it('supports named states, partial states, callback states, and immutability', async () => {
    const adminBase = factory('User').state('admin')
    const suspendedAdmin = adminBase
      .state('suspended')
      .state((attrs, idx) => ({ name: `${String(attrs.name)} #${idx}` }))
      .state({ email: 'boss@example.com' })

    const plainAdmin = await adminBase.create()
    expect(plainAdmin.role).toBe('admin')
    expect(plainAdmin.active).toBe(1)

    const special = await suspendedAdmin.create()
    expect(special.role).toBe('admin')
    expect(special.active).toBe(0)
    expect(special.email).toBe('boss@example.com')
    expect(String(special.name)).toContain('#0')

    await expect(factory('User').state('nonexistent').make()).rejects.toThrow(/not defined/)
  })

  it('supports .sequence() round-robin across objects and callbacks', async () => {
    const users = await factory('User')
      .count(5)
      .sequence({ role: 'admin' }, { role: 'editor' })
      .sequence(index => ({ name: `Seq #${index + 1}` }))
      .create()

    expect(users.map(u => u.role)).toEqual(['admin', 'editor', 'admin', 'editor', 'admin'])
    expect(users.map(u => u.name)).toEqual(['Seq #1', 'Seq #2', 'Seq #3', 'Seq #4', 'Seq #5'])
  })

  it('supports .for() with existing parent models and parent factories', async () => {
    const owner = await factory('User').create({ name: 'Owner' })

    // Auto-detects `user_id` from the factory-created model symbol
    const post1 = await factory('Post').for(owner).create({ title: 'Owned' })
    expect(post1.user_id).toBe(owner.id)

    // Explicit custom foreign key
    const post2 = await factory('Post').for(owner, 'author_id').create({ title: 'Authored' })
    expect(post2.author_id).toBe(owner.id)

    // Parent factory creates a single parent for the batch
    const batch = await factory('Post')
      .count(3)
      .for(factory('User').state('admin'))
      .create()

    expect(batch[0]!.user_id).toBe(batch[1]!.user_id)
    expect(batch[1]!.user_id).toBe(batch[2]!.user_id)
    expect(batch[0]!.user_id).not.toBe(owner.id)
    await assertDatabaseCount('users', 2)
    await assertDatabaseCount('posts', 5)
  })

  it('supports .recycle() to reuse existing parent models across .for() calls', async () => {
    const existing = await factory('User').create({ name: 'Recycled' })

    const posts = await factory('Post')
      .count(3)
      .for(factory('User'))
      .recycle(existing)
      .create()

    expect(posts.every(p => p.user_id === existing.id)).toBe(true)
    // No duplicate users were created!
    await assertDatabaseCount('users', 1)

    // Round-robin recycling across multiple parents
    const second = await factory('User').create({ name: 'Second' })
    const mixed = await factory('Post')
      .count(4)
      .for(factory('User'))
      .recycle([existing, second])
      .create()

    expect(mixed.map(p => p.user_id)).toEqual([existing.id, second.id, existing.id, second.id])
    await assertDatabaseCount('users', 2)
  })

  it('supports .has() to create child records linked to each parent', async () => {
    const users = await factory('User')
      .count(2)
      .has(factory('Post').count(3).state('published'))
      .create()

    expect(users).toHaveLength(2)
    await assertDatabaseCount('posts', 6)
    await assertDatabaseCount('posts', 3, { user_id: users[0]!.id, status: 'published' })
    await assertDatabaseCount('posts', 3, { user_id: users[1]!.id, status: 'published' })

    // Explicit foreign key on .has()
    const author = await factory('User')
      .has(factory('Post').count(2), 'author_id')
      .create()
    await assertDatabaseCount('posts', 2, { author_id: author.id })
  })

  it('supports .hasAttached() with factory or existing records and static/dynamic pivot data', async () => {
    const user = await factory('User')
      .hasAttached(factory('Role').count(2), { assigned_by: 'seeder' })
      .create()

    await assertDatabaseCount('roles', 2)
    await assertDatabaseCount('role_user', 2, { user_id: user.id, assigned_by: 'seeder' })

    const existingRoles = await factory('Role').count(2).create()
    const user2 = await factory('User')
      .hasAttached(
        existingRoles,
        (_parent, _rel, idx) => ({ priority: (idx + 1) * 10 }),
        'custom_pivots',
      )
      .create()

    await assertDatabaseCount('custom_pivots', 2, { user_id: user2.id })
    await assertDatabaseHas('custom_pivots', { user_id: user2.id, role_id: existingRoles[0]!.id, priority: 10 })
    await assertDatabaseHas('custom_pivots', { user_id: user2.id, role_id: existingRoles[1]!.id, priority: 20 })
  })

  it('runs afterMaking and afterCreating hooks in order', async () => {
    const log: string[] = []

    const made = await factory('User')
      .afterMaking((record, idx) => {
        log.push(`make:${idx}:${String(record.role)}`)
        return { ...record, name: `Hooked ${String(record.name)}` }
      })
      .afterCreating(() => {
        log.push('should-not-run-on-make')
      })
      .make()

    expect(String(made.name)).toStartWith('Hooked ')
    expect(log).toEqual(['make:0:member'])

    log.length = 0
    const created = await factory('User')
      .afterMaking((record) => {
        log.push('afterMaking')
        return { ...record, role: 'superadmin' }
      })
      .afterCreating((record) => {
        log.push(`afterCreating:${String(record.id)}`)
      })
      .create()

    expect(created.role).toBe('superadmin')
    expect(log).toEqual(['afterMaking', `afterCreating:${String(created.id)}`])
  })
})
