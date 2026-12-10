import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

/**
 * GDPR access, erasure, retention and the processing register
 * (stacksjs/stacks#365), against a real SQLite database.
 *
 * Two subjects share every table, so each assertion that one subject's rows
 * changed is paired with one that the other's did not - "erasure touched the
 * right rows" and "erasure touched only the right rows" are different claims.
 */

const DB_PATH = join(tmpdir(), `stacks-gdpr-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = DB_PATH
process.env.APP_ENV = 'test'

const { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')
const {
  anonymizedRows,
  buildProcessingRegister,
  eraseSubject,
  exportSubjectData,
  GdprDeclarationError,
  gdprRetentionDefaults,
  GdprSubjectNotFoundError,
  pruneRetainedData,
  renderProcessingRegister,
  resolveGdprPlan,
} = await import('../src/gdpr')
const { loadModelRegistry } = await import('../src/model-registry')
const { config } = await import('@stacksjs/config')

async function forceConfig(): Promise<void> {
  const release = await acquireDbConfigLock()
  try {
    await ensureDatabaseConfigLoaded()
    initializeDbConfig({
      app: { env: 'test' },
      database: { default: 'sqlite', connections: { sqlite: { database: DB_PATH, prefix: '' } } },
    })
  }
  finally {
    release()
  }
}

const string = { name: 'string' }
const enumRule = { name: 'enum' }

/** The fixture schema, declared the way an app would declare it. */
const models = {
  User: {
    name: 'User',
    table: 'users',
    traits: { gdpr: { basis: 'contract', purpose: 'Account' } },
    attributes: {
      name: { personal: true, validation: { rule: string } },
      email: { personal: true, unique: true, validation: { rule: string } },
      password: { personal: { export: false }, validation: { rule: string } },
      role: { validation: { rule: string } },
    },
  },
  Customer: {
    name: 'Customer',
    table: 'customers',
    belongsTo: ['User'],
    traits: { gdpr: { basis: 'contract', purpose: 'Orders' } },
    attributes: {
      name: { personal: true, required: true, validation: { rule: string } },
      email: { personal: true, validation: { rule: string } },
      tier: { validation: { rule: string } },
    },
  },
  Order: {
    name: 'Order',
    table: 'orders',
    belongsTo: ['Customer'],
    traits: { gdpr: { subject: { via: 'Customer' }, basis: 'legal_obligation', purpose: 'Tax records' } },
    attributes: {
      deliveryAddress: { personal: true, validation: { rule: string } },
      total: { validation: { rule: { name: 'number' } } },
    },
  },
  OrderNote: {
    name: 'OrderNote',
    table: 'order_notes',
    belongsTo: ['Order'],
    traits: { gdpr: { subject: { via: 'Order' }, erasure: 'delete' } },
    attributes: { body: { personal: true, validation: { rule: string } } },
  },
  SocialAccount: {
    name: 'SocialAccount',
    table: 'social_accounts',
    belongsTo: ['User'],
    traits: { gdpr: { erasure: 'delete' } },
    attributes: { providerEmail: { personal: true, validation: { rule: string } } },
  },
  ConsentEvent: {
    name: 'ConsentEvent',
    table: 'consent_events',
    traits: { gdpr: { subject: { email: 'recipient' }, erasure: 'keep', basis: 'legal_obligation' } },
    attributes: { recipient: { personal: true, required: true, validation: { rule: string } } },
  },
  Visit: {
    name: 'Visit',
    table: 'visits',
    traits: { gdpr: { retention: { days: 30 } } },
    attributes: { ipAddress: { personal: true, validation: { rule: string } } },
  },
  Lead: {
    name: 'Lead',
    table: 'leads',
    traits: { gdpr: { retention: { days: 90, action: 'anonymize', column: 'captured_at' } } },
    attributes: {
      email: { personal: true, required: true, unique: true, validation: { rule: string } },
      source: { validation: { rule: string } },
    },
  },
  // Belongs to a user and says nothing about it: the register must flag it.
  Bookmark: {
    name: 'Bookmark',
    table: 'bookmarks',
    belongsTo: ['User'],
    attributes: { url: { validation: { rule: string } } },
  },
} as const

const SCHEMA = [
  `CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, name TEXT, email TEXT UNIQUE, password TEXT, role TEXT, created_at TEXT, updated_at TEXT)`,
  `CREATE TABLE customers (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER REFERENCES users(id), name TEXT NOT NULL, email TEXT, tier TEXT, created_at TEXT, updated_at TEXT)`,
  `CREATE TABLE orders (id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER REFERENCES customers(id), delivery_address TEXT, total INTEGER, created_at TEXT, updated_at TEXT)`,
  `CREATE TABLE order_notes (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER REFERENCES orders(id), body TEXT, created_at TEXT, updated_at TEXT)`,
  `CREATE TABLE social_accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER REFERENCES users(id), provider_email TEXT, created_at TEXT, updated_at TEXT)`,
  `CREATE TABLE consent_events (id INTEGER PRIMARY KEY AUTOINCREMENT, recipient TEXT NOT NULL, purpose TEXT, created_at TEXT, updated_at TEXT)`,
  `CREATE TABLE visits (id INTEGER PRIMARY KEY AUTOINCREMENT, ip_address TEXT, path TEXT, created_at TEXT, updated_at TEXT)`,
  `CREATE TABLE leads (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, source TEXT, captured_at TEXT, created_at TEXT, updated_at TEXT)`,
  `CREATE TABLE bookmarks (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, url TEXT, created_at TEXT, updated_at TEXT)`,
  `CREATE TABLE gdpr_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, type TEXT NOT NULL, subject_id INTEGER, actor TEXT, status TEXT NOT NULL, summary TEXT, occurred_at TEXT NOT NULL, created_at TEXT, updated_at TEXT)`,
]

const TABLES = ['order_notes', 'orders', 'customers', 'social_accounts', 'consent_events', 'visits', 'leads', 'bookmarks', 'gdpr_requests', 'users']

async function rows(table: string): Promise<Array<Record<string, any>>> {
  return await (db as any).selectFrom(table).selectAll().orderBy('id', 'asc').execute()
}

async function seed(): Promise<void> {
  const q = db as any
  for (const table of TABLES)
    await q.deleteFrom(table).execute()
  await db.unsafe(`DELETE FROM sqlite_sequence`).execute()

  const stamp = '2026-01-01 00:00:00'
  await q.insertInto('users').values({ uuid: 'u-ada', name: 'Ada Lovelace', email: 'ada@example.com', password: 'hash-ada', role: 'admin', created_at: stamp }).execute()
  await q.insertInto('users').values({ uuid: 'u-bob', name: 'Bob Byron', email: 'bob@example.com', password: 'hash-bob', role: 'member', created_at: stamp }).execute()

  await q.insertInto('customers').values({ user_id: 1, name: 'Ada L.', email: 'ada@shop.test', tier: 'gold', created_at: stamp }).execute()
  await q.insertInto('customers').values({ user_id: 2, name: 'Bob B.', email: 'bob@shop.test', tier: 'silver', created_at: stamp }).execute()

  await q.insertInto('orders').values({ customer_id: 1, delivery_address: '1 Analytical Way', total: 1200, created_at: stamp }).execute()
  await q.insertInto('orders').values({ customer_id: 1, delivery_address: '2 Engine Rd', total: 800, created_at: stamp }).execute()
  await q.insertInto('orders').values({ customer_id: 2, delivery_address: '3 Poet Lane', total: 500, created_at: stamp }).execute()

  await q.insertInto('order_notes').values({ order_id: 1, body: 'Leave by the door', created_at: stamp }).execute()
  await q.insertInto('order_notes').values({ order_id: 3, body: 'Ring twice', created_at: stamp }).execute()

  await q.insertInto('social_accounts').values({ user_id: 1, provider_email: 'ada@github.test', created_at: stamp }).execute()
  await q.insertInto('social_accounts').values({ user_id: 2, provider_email: 'bob@github.test', created_at: stamp }).execute()

  await q.insertInto('consent_events').values({ recipient: 'ada@example.com', purpose: 'marketing', created_at: stamp }).execute()
  await q.insertInto('consent_events').values({ recipient: 'bob@example.com', purpose: 'marketing', created_at: stamp }).execute()

  await q.insertInto('bookmarks').values({ user_id: 1, url: 'https://example.com', created_at: stamp }).execute()
}

beforeAll(async () => {
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(`${DB_PATH}${suffix}`))
      unlinkSync(`${DB_PATH}${suffix}`)
  }
  await forceConfig()
  for (const statement of SCHEMA)
    await db.unsafe(statement).execute()
})

beforeEach(async () => {
  await forceConfig()
  await seed()
})

afterAll(() => {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      if (existsSync(`${DB_PATH}${suffix}`))
        unlinkSync(`${DB_PATH}${suffix}`)
    }
    catch {
      // best effort
    }
  }
})

describe('declarations', () => {
  test('derive the subject link from belongsTo User, and from the User model itself', () => {
    const plan = resolveGdprPlan(models)
    const byName = Object.fromEntries(plan.models.map(model => [model.model, model]))

    expect(plan.problems).toEqual([])
    expect(byName.User!.subject).toEqual({ kind: 'column', columns: ['id'], where: {} })
    expect(byName.Customer!.subject).toEqual({ kind: 'column', columns: ['user_id'], where: {} })
    expect(byName.Order!.subject).toEqual({ kind: 'via', model: 'Customer', foreignKey: 'customer_id' })
    expect(byName.OrderNote!.depth).toBe(2)
    expect(byName.Visit!.subject).toBeNull()
    expect(plan.unclassified).toEqual(['Bookmark'])
  })

  test('a declaration that cannot be honoured is reported, by model, rather than guessed at', () => {
    const plan = resolveGdprPlan({
      Ticket: {
        name: 'Ticket',
        belongsTo: ['User'],
        attributes: { status: { personal: true, required: true, validation: { rule: enumRule } } },
      },
      Stray: {
        name: 'Stray',
        traits: { gdpr: { subject: { via: 'Customer' } } },
        attributes: { note: { personal: true, validation: { rule: string } } },
      },
      Membership: { name: 'Membership', belongsTo: ['User'], traits: { gdpr: {} }, attributes: {} },
      Log: { name: 'Log', traits: { gdpr: { retention: { days: 0 } } }, attributes: {} },
    })

    expect(plan.problems.map(p => p.model).sort()).toEqual(['Log', 'Membership', 'Stray', 'Ticket'])
    expect(plan.problems.find(p => p.model === 'Ticket')!.message).toContain('NOT NULL enum')
  })

  test('a column the migrations made NOT NULL through its rule is never anonymized to NULL', () => {
    // How almost every model says "required": on the validation rule, which is
    // what the migrations read. The plan read only the bare `required` flag,
    // so `User.name` looked nullable, erasure wrote NULL into it, and the
    // database refused the erasure of every user (stacksjs/stacks#3253).
    const required = { name: 'string', isRequired: true }
    const plan = resolveGdprPlan({
      User: {
        name: 'User',
        traits: { gdpr: { erasure: 'anonymize' } },
        attributes: {
          name: { personal: true, validation: { rule: required } },
          email: { personal: true, unique: true, validation: { rule: required } },
          avatar: { personal: true, validation: { rule: string } },
          bio: { personal: true, nullable: true, validation: { rule: required } },
        },
      },
    })

    expect(plan.problems).toEqual([])
    const personal = Object.fromEntries(plan.models[0]!.personal.map(field => [field.column, field]))
    expect(personal.name).toMatchObject({ perRow: false, anonymizeTo: '[erased]' })
    // Unique as well: a placeholder of the row's own.
    expect(personal.email).toMatchObject({ perRow: true })
    // Not required, or declared nullable whatever the rule says: NULL.
    expect(personal.avatar).toMatchObject({ perRow: false, anonymizeTo: null })
    expect(personal.bio).toMatchObject({ perRow: false, anonymizeTo: null })
  })

  test('the shipped User is erasable: its required columns get placeholders', async () => {
    const defaults = await loadModelRegistry({
      defaultsRoot: join(import.meta.dir, '../../../defaults/app/Models'),
      userRoot: join(tmpdir(), 'stacks-gdpr-no-user-models'),
    })
    const user = resolveGdprPlan(defaults).models.find(model => model.model === 'User')!
    const personal = Object.fromEntries(user.personal.map(field => [field.column, field]))
    expect(personal.name).toMatchObject({ perRow: false, anonymizeTo: '[erased]' })
    expect(personal.email).toMatchObject({ perRow: true })
    expect(personal.password).toMatchObject({ perRow: false, anonymizeTo: '[erased]' })
    expect(personal.avatar).toMatchObject({ anonymizeTo: null })
  })

  test('every built-in model declaration resolves, and nothing that belongs to a user is unclassified', async () => {
    const defaults = await loadModelRegistry({
      defaultsRoot: join(import.meta.dir, '../../../defaults/app/Models'),
      userRoot: join(tmpdir(), 'stacks-gdpr-no-user-models'),
    })
    const plan = resolveGdprPlan(defaults)

    expect(plan.problems).toEqual([])
    expect(plan.unclassified).toEqual([])
    expect(plan.models.map(model => model.model)).toContain('User')
  })
})

describe('access', () => {
  test('exports declared fields plus ids and timestamps, never an undeclared or unexportable column', async () => {
    const result = await exportSubjectData(1, { models, actor: 'test' })

    expect(result.subject).toEqual({ id: 1 })
    expect(result.data.User).toEqual([
      { id: 1, uuid: 'u-ada', created_at: '2026-01-01 00:00:00', updated_at: null, name: 'Ada Lovelace', email: 'ada@example.com' },
    ])
    // `role` is not personal and `password` is personal but not exported.
    expect(Object.keys(result.data.User![0]!)).not.toContain('role')
    expect(Object.keys(result.data.User![0]!)).not.toContain('password')
    expect(Object.keys(result.data.Customer![0]!)).not.toContain('tier')
    expect(result.processing.Order).toEqual({ purpose: 'Tax records', basis: 'legal_obligation', retentionDays: null })
  })

  test('contains only the subject\'s rows, followed through via chains and email-keyed ledgers', async () => {
    const result = await exportSubjectData('ada@example.com', { models })

    expect(result.data.Customer!.map(row => row.email)).toEqual(['ada@shop.test'])
    expect(result.data.Order!.map(row => row.delivery_address)).toEqual(['1 Analytical Way', '2 Engine Rd'])
    expect(result.data.OrderNote!.map(row => row.body)).toEqual(['Leave by the door'])
    expect(result.data.ConsentEvent!.map(row => row.recipient)).toEqual(['ada@example.com'])
    expect(JSON.stringify(result)).not.toContain('bob')
    // No subject link, so not exported: retention-only and unclassified models.
    expect(result.data.Visit).toBeUndefined()
    expect(result.data.Bookmark).toBeUndefined()
  })

  test('records an access audit row', async () => {
    await exportSubjectData(2, { models, actor: 'api:user:2' })
    const audit = await rows('gdpr_requests')

    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ type: 'access', subject_id: 2, actor: 'api:user:2', status: 'completed' })
    expect(JSON.parse(audit[0]!.summary).models.User).toBe(1)
  })

  test('an unknown subject is an error, not an empty export', async () => {
    await expect(exportSubjectData('nobody@example.com', { models })).rejects.toBeInstanceOf(GdprSubjectNotFoundError)
  })

  test('refuses to run over a declaration it cannot honour', async () => {
    const broken = { ...models, Ticket: { name: 'Ticket', belongsTo: ['User'], attributes: { status: { personal: true, required: true, validation: { rule: enumRule } } } } }
    await expect(exportSubjectData(1, { models: broken })).rejects.toBeInstanceOf(GdprDeclarationError)
  })
})

describe('erasure', () => {
  test('a dry run reports exactly what would change and changes nothing', async () => {
    const before = await Promise.all(TABLES.map(rows))
    const result = await eraseSubject(1, { models, dryRun: true, revokeCredentials: false })
    const after = await Promise.all(TABLES.map(rows))

    expect(after).toEqual(before)
    expect(result.dryRun).toBe(true)
    expect(result.changes.map(({ model, action, matched, changed }) => ({ model, action, matched, changed }))).toEqual([
      { model: 'ConsentEvent', action: 'keep', matched: 1, changed: 0 },
      { model: 'Customer', action: 'anonymize', matched: 1, changed: 1 },
      { model: 'Order', action: 'anonymize', matched: 2, changed: 2 },
      { model: 'OrderNote', action: 'delete', matched: 1, changed: 1 },
      { model: 'SocialAccount', action: 'delete', matched: 1, changed: 1 },
      { model: 'User', action: 'anonymize', matched: 1, changed: 1 },
    ])
  })

  test('anonymizes or deletes per declaration, and leaves every other subject untouched', async () => {
    const bobBefore = {
      user: (await rows('users'))[1],
      customer: (await rows('customers'))[1],
      orders: (await rows('orders')).filter(row => row.customer_id === 2),
      notes: (await rows('order_notes')).filter(row => row.order_id === 3),
      social: (await rows('social_accounts')).filter(row => row.user_id === 2),
    }

    const result = await eraseSubject('ada@example.com', { models, actor: 'cli', revokeCredentials: false })
    expect(result.dryRun).toBe(false)

    const [ada, bob] = await rows('users')
    // Nullable columns become NULL; `role` is not personal and survives.
    expect(ada).toMatchObject({ id: 1, name: null, email: null, password: null, role: 'admin', uuid: 'u-ada' })
    expect(bob).toEqual(bobBefore.user)

    const customers = await rows('customers')
    // NOT NULL and not unique: a placeholder, not NULL.
    expect(customers[0]).toMatchObject({ user_id: 1, name: '[erased]', email: null, tier: 'gold' })
    expect(customers[1]).toEqual(bobBefore.customer)

    const orders = await rows('orders')
    expect(orders.filter(row => row.customer_id === 1).map(row => [row.delivery_address, row.total])).toEqual([[null, 1200], [null, 800]])
    expect(orders.filter(row => row.customer_id === 2)).toEqual(bobBefore.orders)

    expect(await rows('order_notes')).toEqual(bobBefore.notes)
    expect(await rows('social_accounts')).toEqual(bobBefore.social)
    // Kept, by declaration.
    expect((await rows('consent_events')).map(row => row.recipient)).toEqual(['ada@example.com', 'bob@example.com'])
    // Unclassified: erasure does not reach it, which is why the register flags it.
    expect(await rows('bookmarks')).toHaveLength(1)
  })

  test('forgets the password hashes kept for the subject\'s password history, and no one else\'s (stacksjs/stacks#3604)', async () => {
    await db.unsafe('CREATE TABLE IF NOT EXISTS password_histories (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, password VARCHAR(255) NOT NULL, created_at TIMESTAMP)').execute()
    await db.unsafe('DELETE FROM password_histories').execute()
    for (const userId of [1, 2, 1])
      await db.unsafe('INSERT INTO password_histories (user_id, password) VALUES (?, ?)', [userId, `hash-replaced-${userId}`]).execute()

    const result = await eraseSubject('ada@example.com', { models, actor: 'cli' })
    expect(result.credentialsRevoked).toBe(true)
    const left = await db.unsafe('SELECT user_id, password FROM password_histories ORDER BY id').execute() as Array<{ user_id: number, password: string }>
    expect(left.map(row => [Number(row.user_id), row.password])).toEqual([[2, 'hash-replaced-2']])
    await db.unsafe('DROP TABLE password_histories').execute()
  })

  test('records the erasure in the audit ledger, without the erased data', async () => {
    await eraseSubject(1, { models, actor: 'cli', revokeCredentials: false })
    const audit = await rows('gdpr_requests')

    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ type: 'erasure', subject_id: 1, actor: 'cli', status: 'completed' })
    expect(audit[0]!.summary).not.toContain('ada')
    expect(JSON.parse(audit[0]!.summary).changes).toContainEqual({ model: 'Order', action: 'anonymize', matched: 2, changed: 2 })
  })

  test('is idempotent: a second run finds nothing left to change', async () => {
    await eraseSubject(1, { models, revokeCredentials: false })
    const afterFirst = await Promise.all(TABLES.filter(t => t !== 'gdpr_requests').map(rows))

    const second = await eraseSubject(1, { models, revokeCredentials: false })
    const afterSecond = await Promise.all(TABLES.filter(t => t !== 'gdpr_requests').map(rows))

    expect(afterSecond).toEqual(afterFirst)
    expect(second.changes.every(change => change.changed === 0)).toBe(true)
  })

  test('a unique NOT NULL column gets a placeholder unique to the row', async () => {
    const leads = {
      ...models,
      Lead: { ...models.Lead, belongsTo: ['User'], traits: { gdpr: { erasure: 'anonymize' } } },
    }
    try { await db.unsafe(`ALTER TABLE leads ADD COLUMN user_id INTEGER`).execute() }
    catch {}
    await (db as any).insertInto('leads').values({ email: 'ada@lead.test', user_id: 1, source: 'ads' }).execute()
    await (db as any).insertInto('leads').values({ email: 'ada2@lead.test', user_id: 1, source: 'ads' }).execute()

    await eraseSubject(1, { models: leads, revokeCredentials: false })

    expect((await rows('leads')).map(row => row.email)).toEqual(['erased-1', 'erased-2'])
    await (db as any).deleteFrom('leads').execute()
  })

  test('says which rows are anonymized, from whatever personal columns a row carries', async () => {
    await eraseSubject('ada@example.com', { models, revokeCredentials: false })
    const [ada, bob] = await rows('users')

    expect(await anonymizedRows('User', [ada!, bob!], { models })).toEqual([true, false])
    // A list's projection, without the password: still answerable.
    expect(await anonymizedRows('User', [{ id: 1, name: ada!.name, email: ada!.email }], { models })).toEqual([true])
    // One personal column that still holds a value is not an anonymized row.
    expect(await anonymizedRows('User', [{ ...ada!, name: 'Ada' }], { models })).toEqual([false])
    // No personal column at all says nothing either way.
    expect(await anonymizedRows('User', [{ id: 1 }], { models })).toEqual([false])
    expect(await anonymizedRows('Nobody', [ada!], { models })).toEqual([false])
  })

  test('rolls back every change, audit row included, when one write fails', async () => {
    // Declares a personal column the table does not have: the anonymize
    // UPDATE fails after earlier models were already written in the transaction.
    const broken = {
      ...models,
      User: { ...models.User, attributes: { ...models.User.attributes, nickname: { personal: true, validation: { rule: string } } } },
    }
    const before = await Promise.all(TABLES.map(rows))

    await expect(eraseSubject(1, { models: broken, revokeCredentials: false })).rejects.toThrow()

    expect(await Promise.all(TABLES.map(rows))).toEqual(before)
  })
})

describe('retention', () => {
  const now = new Date('2026-06-01T12:00:00.000Z')

  beforeEach(async () => {
    const q = db as any
    // Both timestamp spellings the tables hold: the database clock's and the framework's.
    await q.insertInto('visits').values({ ip_address: '10.0.0.1', path: '/old', created_at: '2026-04-01 08:00:00' }).execute()
    await q.insertInto('visits').values({ ip_address: '10.0.0.2', path: '/edge', created_at: '2026-05-02T11:00:00.000' }).execute()
    await q.insertInto('visits').values({ ip_address: '10.0.0.3', path: '/edge-inside', created_at: '2026-05-02 13:00:00' }).execute()
    await q.insertInto('visits').values({ ip_address: '10.0.0.4', path: '/new', created_at: '2026-05-31T09:00:00.000' }).execute()
    await q.insertInto('visits').values({ ip_address: '10.0.0.5', path: '/undated', created_at: null }).execute()

    await q.insertInto('leads').values({ email: 'old@lead.test', source: 'fair', captured_at: '2026-01-15 00:00:00' }).execute()
    await q.insertInto('leads').values({ email: 'new@lead.test', source: 'fair', captured_at: '2026-05-15 00:00:00' }).execute()
  })

  test('prunes only rows past the policy, measured to the hour across timestamp spellings', async () => {
    const result = await pruneRetainedData({ models, now })

    // The cutoff is 2026-05-02T12:00Z: 11:00 that day is expired, 13:00 is not.
    expect((await rows('visits')).map(row => row.path)).toEqual(['/edge-inside', '/new', '/undated'])
    expect(result.changes.find(change => change.model === 'Visit')).toMatchObject({ action: 'delete', matched: 2, changed: 2 })
  })

  test('anonymizes in place when the policy says so, and only the expired rows', async () => {
    await pruneRetainedData({ models, now })
    const leads = await rows('leads')

    expect(leads.map(row => [row.email, row.source])).toEqual([[`erased-${leads[0]!.id}`, 'fair'], ['new@lead.test', 'fair']])
  })

  test('a dry run changes nothing and records nothing; a real run records once', async () => {
    const before = await rows('visits')
    const dry = await pruneRetainedData({ models, now, dryRun: true })

    expect(await rows('visits')).toEqual(before)
    expect(dry.changes.find(change => change.model === 'Visit')!.changed).toBe(2)
    expect(await rows('gdpr_requests')).toHaveLength(0)

    await pruneRetainedData({ models, now })
    const again = await pruneRetainedData({ models, now })
    const audit = await rows('gdpr_requests')

    expect(again.changes.every(change => change.changed === 0)).toBe(true)
    expect(audit.map(row => row.type)).toEqual(['retention'])
  })

  test('reports a declared table this database does not have, instead of failing the whole run', async () => {
    const extra = { ...models, Ghost: { name: 'Ghost', table: 'ghosts', traits: { gdpr: { retention: { days: 1 } } }, attributes: {} } }
    const result = await pruneRetainedData({ models: extra, now })

    expect(result.skipped).toEqual(['ghosts'])
    expect(result.changes.find(change => change.model === 'Visit')!.changed).toBe(2)
  })

  test('bounded retention advances over unexpired candidates and resumes the same cutoff', async () => {
    const scoped = { Visit: models.Visit }
    let after: Record<string, string | number> | undefined
    let calls = 0
    let deleted = 0
    do {
      const result = await pruneRetainedData({ models: scoped, now, batchSize: 1, after })
      expect(result.changes[0]!.changed).toBeLessThanOrEqual(1)
      expect(result.cutoffs.Visit).toBe('2026-05-02T12:00:00.000Z')
      deleted += result.changes[0]!.changed
      after = result.next
      calls++
      expect(calls).toBeLessThan(6)
    } while (Object.keys(after ?? {}).length)
    expect(deleted).toBe(2)
    expect((await rows('visits')).map(row => row.path)).toEqual(['/edge-inside', '/new', '/undated'])
    expect(calls).toBe(4)
    expect((await pruneRetainedData({ models: scoped, now, batchSize: 1 })).changes[0]!.changed).toBe(0)
  })

  test('bounded previews preserve data and invalid bounds fail before writes', async () => {
    const before = await rows('visits')
    const scoped = { Visit: models.Visit }
    const result = await pruneRetainedData({ models: scoped, now, batchSize: 1, dryRun: true })
    expect(result.next?.Visit).toBeDefined()
    expect(await rows('visits')).toEqual(before)
    for (const batchSize of [0, -1, 1.5, 10001, Number.NaN])
      await expect(pruneRetainedData({ models: scoped, now, batchSize })).rejects.toThrow('batchSize')
    await expect(pruneRetainedData({ models: scoped, now: new Date('invalid'), batchSize: 1 })).rejects.toThrow('valid date')
    expect(await rows('gdpr_requests')).toHaveLength(0)
  })

  test('a backlog is written a page at a time, and a run that fails part way records what it wrote', async () => {
    // 600 more expired visits, so the expired rows span two pages of 500.
    await db.unsafe(`INSERT INTO visits (ip_address, path, created_at) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 600) SELECT '10.1.0.1', 'backlog', '2026-01-01 00:00:00' FROM n`).execute()
    const backlog = (await rows('visits')).filter(row => row.path === 'backlog')
    const failAt = backlog[550]!.id
    await db.unsafe(`CREATE TRIGGER reject_one_visit BEFORE DELETE ON visits WHEN OLD.id = ${Number(failAt)} BEGIN SELECT RAISE(ABORT, 'disk full'); END`).execute()
    try {
      await expect(pruneRetainedData({ models: { Visit: models.Visit }, now })).rejects.toThrow('disk full')
    }
    finally { await db.unsafe('DROP TRIGGER reject_one_visit').execute() }

    // The first page (ids up to backlog[496], with three older rows) stays
    // deleted, the failing page does not, and the ledger says how many went.
    const left = await rows('visits')
    expect(left.filter(row => row.path === 'backlog').map(row => row.id)).toEqual(backlog.slice(497).map(row => row.id))
    const [failed] = await rows('gdpr_requests')
    expect(failed).toMatchObject({ type: 'retention', status: 'failed' })
    expect(JSON.parse(failed!.summary)).toMatchObject({ changes: [{ model: 'Visit', changed: 499 }], error: expect.stringContaining('disk full') })

    // The next run carries on from there.
    const rerun = await pruneRetainedData({ models: { Visit: models.Visit }, now })
    expect(rerun.changes[0]).toMatchObject({ changed: 103 })
    expect((await rows('visits')).map(row => row.path)).toEqual(['/edge-inside', '/new', '/undated'])
  })

  test('bounded deletion rolls back when its audit cannot be saved', async () => {
    const before = await rows('visits')
    await db.unsafe("CREATE TRIGGER reject_retention_audit BEFORE INSERT ON gdpr_requests BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END").execute()
    try {
      await expect(pruneRetainedData({ models: { Visit: models.Visit }, now, batchSize: 1 })).rejects.toThrow('audit unavailable')
      expect(await rows('visits')).toEqual(before)
    }
    finally { await db.unsafe('DROP TRIGGER reject_retention_audit').execute() }
  })
})

// stacksjs/stacks#3618. The activity feed and the request log declared no
// retention, so they grew forever. They are now kept for
// logging.activityRetentionDays and logging.requestRetentionDays, which a
// compliance profile fills in, and pruned with every declared policy.
describe('retention defaults for the framework\'s log tables', () => {
  const now = new Date('2026-06-01T12:00:00.000Z')
  const SETTINGS = ['ACTIVITY_RETENTION_DAYS', 'REQUEST_RETENTION_DAYS'] as const
  const savedEnv = Object.fromEntries(SETTINGS.map(name => [name, process.env[name]]))
  const savedProfile = config.compliance.profile
  let logModels: Record<string, any> = {}

  beforeAll(async () => {
    // The built-in declarations themselves, so a change to either model shows here.
    const defaults = await loadModelRegistry({
      defaultsRoot: join(import.meta.dir, '../../../defaults/app/Models'),
      userRoot: join(tmpdir(), 'stacks-gdpr-no-user-models'),
    })
    logModels = { User: models.User, Activity: defaults.Activity, Request: defaults.Request }
    await db.unsafe(`CREATE TABLE activities (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, user_id INTEGER, description TEXT, ip_address TEXT, created_at TEXT, updated_at TEXT)`).execute()
    await db.unsafe(`CREATE TABLE requests (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, path TEXT, ip_address TEXT, user_agent TEXT, created_at TEXT, updated_at TEXT, deleted_at TEXT)`).execute()
  })

  beforeEach(async () => {
    for (const name of SETTINGS)
      delete process.env[name]
    const q = db as any
    await q.deleteFrom('activities').execute()
    await q.deleteFrom('requests').execute()
    // 367 and 364 days before `now`: either side of a year's retention.
    await q.insertInto('activities').values({ user_id: 1, description: 'old', ip_address: '10.0.0.1', created_at: '2025-05-30 12:00:00' }).execute()
    await q.insertInto('activities').values({ user_id: 1, description: 'recent', ip_address: '10.0.0.2', created_at: '2025-06-02 12:00:00' }).execute()
    await q.insertInto('requests').values({ path: '/old', ip_address: '10.0.0.3', created_at: '2025-05-30 12:00:00' }).execute()
    await q.insertInto('requests').values({ path: '/recent', ip_address: '10.0.0.4', created_at: '2025-06-02T12:00:00.000' }).execute()
  })

  afterEach(() => {
    config.compliance.profile = savedProfile
    for (const name of SETTINGS) {
      if (savedEnv[name] === undefined)
        delete process.env[name]
      else
        process.env[name] = savedEnv[name]
    }
  })

  const kept = async () => ({
    activities: (await rows('activities')).map(row => row.description),
    requests: (await rows('requests')).map(row => row.path),
  })

  test('under soc2, rows past a year are pruned from both tables and newer rows are kept', async () => {
    config.compliance.profile = 'soc2'
    expect(await gdprRetentionDefaults()).toEqual({ Activity: 366, Request: 366 })

    const result = await pruneRetainedData({ models: logModels, now })

    expect(await kept()).toEqual({ activities: ['recent'], requests: ['/recent'] })
    expect(result.changes.find(change => change.model === 'Activity')).toMatchObject({ action: 'delete', changed: 1 })
    expect(result.changes.find(change => change.model === 'Request')).toMatchObject({ action: 'delete', changed: 1 })
    expect((await rows('gdpr_requests')).map(row => row.type)).toEqual(['retention'])
  })

  test('under hipaa, the same rows are inside six years and kept', async () => {
    config.compliance.profile = 'hipaa'
    expect(await gdprRetentionDefaults()).toEqual({ Activity: 6 * 365 + 2, Request: 6 * 365 + 2 })

    await pruneRetainedData({ models: logModels, now })

    expect(await kept()).toEqual({ activities: ['old', 'recent'], requests: ['/old', '/recent'] })
  })

  test('without a profile or a setting, every row is kept, as before', async () => {
    config.compliance.profile = false
    expect(await gdprRetentionDefaults()).toEqual({ Activity: 0, Request: 0 })

    const result = await pruneRetainedData({ models: logModels, now })

    expect(result.changes).toEqual([])
    expect(await kept()).toEqual({ activities: ['old', 'recent'], requests: ['/old', '/recent'] })
    expect(await rows('gdpr_requests')).toHaveLength(0)
  })

  test('a setting wins over the profile, and a model\'s own retention wins over both', async () => {
    config.compliance.profile = 'hipaa'
    process.env.REQUEST_RETENTION_DAYS = '30'
    expect(await gdprRetentionDefaults()).toEqual({ Activity: 6 * 365 + 2, Request: 30 })

    const activity = logModels.Activity
    const declared = { ...logModels, Activity: { ...activity, traits: { ...activity.traits, gdpr: { ...activity.traits.gdpr, retention: { days: 1000 } } } } }
    const plan = resolveGdprPlan(declared, { retentionDefaults: { Activity: 30, Request: 0 } })
    expect(plan.models.find(model => model.model === 'Activity')!.retention).toEqual({ days: 1000, column: 'created_at', action: 'delete' })
    expect(plan.models.find(model => model.model === 'Request')!.retention).toBeNull()
    // Not a whole number of days: ignored, like any retention setting.
    expect(resolveGdprPlan(logModels, { retentionDefaults: { Request: 1.5 } }).models.find(model => model.model === 'Request')!.retention).toBeNull()
  })

  test('an access export states how long the subject\'s activity is kept', async () => {
    const exported = await exportSubjectData(1, { models: logModels, retentionDefaults: { Activity: 366 } })

    expect(exported.data.Activity).toHaveLength(2)
    expect(exported.processing.Activity).toMatchObject({ basis: 'legitimate_interests', retentionDays: 366 })
  })
})

describe('processing register', () => {
  test('is derived from the declarations and byte-stable', () => {
    const plan = resolveGdprPlan(models)
    const first = renderProcessingRegister(buildProcessingRegister(plan))
    const second = renderProcessingRegister(buildProcessingRegister(resolveGdprPlan({ ...models })))

    expect(second).toBe(first)
    expect(first).toContain('| Order | `orders` | via Customer (`customer_id`) | `delivery_address` | anonymize | - | legal_obligation | Tax records |')
    expect(first).toContain('| User | `users` | `id` | `name`, `email`, `password` (not exported) | anonymize | - | contract | Account |')
    expect(first).toContain('| Lead | `leads` | none (not reachable by access or erasure) | `email` | - | anonymize after 90 days (`captured_at`) | - | - |')
    expect(first).toContain('- Bookmark')
    expect(first).not.toMatch(/[\u2013\u2014]/)
  })

  test('renders the same register as JSON', () => {
    const register = buildProcessingRegister(resolveGdprPlan(models))
    const parsed = JSON.parse(renderProcessingRegister(register, 'json'))

    expect(parsed.unclassified).toEqual(['Bookmark'])
    expect(parsed.entries.map((entry: { model: string }) => entry.model)).toEqual(
      ['ConsentEvent', 'Customer', 'Lead', 'Order', 'OrderNote', 'SocialAccount', 'User', 'Visit'],
    )
  })
})

test('exports sensitive fields and anonymizes them to encrypted placeholders exactly once', async () => {
  const { encryptValue, isEncrypted } = await import('../src/utils/encrypted')
  process.env.APP_KEY ??= 'sensitive-field-tests-encryption-key'
  await db.unsafe('CREATE TABLE clinical_cases (id INTEGER PRIMARY KEY, user_id INTEGER, note TEXT NOT NULL)').execute()
  await db.unsafe('INSERT INTO clinical_cases VALUES (?, ?, ?)', [1, 1, await encryptValue('clinical diagnosis')]).execute()
  const clinical = {
    User: models.User,
    ClinicalCase: {
      name: 'ClinicalCase',
      table: 'clinical_cases',
      belongsTo: ['User'],
      attributes: { note: { required: true, sensitive: true } },
    },
  } as const
  try {
    expect((await exportSubjectData(1, { models: clinical })).data.ClinicalCase)
      .toEqual([{ id: 1, note: 'clinical diagnosis' }])
    const first = await eraseSubject(1, { models: clinical, revokeCredentials: false })
    expect(first.changes.find(change => change.model === 'ClinicalCase')?.changed).toBe(1)
    const stored = await rows('clinical_cases')
    expect(isEncrypted(stored[0]!.note)).toBe(true)
    expect(await anonymizedRows('ClinicalCase', stored, { models: clinical })).toEqual([true])
    expect((await exportSubjectData(1, { models: clinical })).data.ClinicalCase)
      .toEqual([{ id: 1, note: '[erased]' }])
    const again = await eraseSubject(1, { models: clinical, revokeCredentials: false })
    expect(again.changes.find(change => change.model === 'ClinicalCase')?.changed).toBe(0)
    expect(await rows('clinical_cases')).toEqual(stored)
  }
  finally {
    await db.unsafe('DROP TABLE clinical_cases').execute()
  }
})
