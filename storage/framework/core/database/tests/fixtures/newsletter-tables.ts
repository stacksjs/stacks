/**
 * `migrateNewsletterTables` against a real database (stacksjs/stacks#3543).
 *
 * The app shape the issue describes: the framework's models out of its schema,
 * and `subscribers` + `subscriber_emails` written by hand, which is all the
 * signup needed before lists. After the guarantee, the newsletter's own
 * `subscribe()` has to work there, and the people already signed up have to
 * be on the default list as they stood.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { overridesReady } from '@stacksjs/config'
import { getLiveTables } from '../../src/fk-audit'
import { frameworkRouteAdmission } from '../../src/framework-route-admission'
import { excludedFrameworkModels } from '../../src/model-sources'
import { migrateNewsletterTables } from '../../src/newsletter-tables'
import { sqlHelpers } from '../../src/sql-helpers'
import { tableExists } from '../../src/table-exists'
import { db, ensureDatabaseConfigLoaded, getDatabaseDialect } from '../../src/utils'

await overridesReady
await ensureDatabaseConfigLoaded()
const dialect = getDatabaseDialect()
const sql = sqlHelpers(dialect)

async function run(statement: string): Promise<void> {
  await db.unsafe(statement).execute()
}

async function reset(): Promise<void> {
  for (const table of ['email_list_subscribers', 'email_lists', 'subscriber_emails', 'subscribers'])
    await run(`DROP TABLE IF EXISTS ${table}`)
}

/** What an app wrote by hand when the signup needed only these two. */
async function handWrittenSignupTables(): Promise<void> {
  await run(`CREATE TABLE subscribers (${sql.pkColumn}, uuid VARCHAR(255), email VARCHAR(255) NOT NULL, status VARCHAR(50) NOT NULL DEFAULT 'subscribed', source VARCHAR(100), unsubscribed_at ${sql.nullableTimestamp}, created_at ${sql.datetime} DEFAULT ${sql.utcNow}, updated_at ${sql.nullableTimestamp})`)
  await run(`CREATE TABLE subscriber_emails (${sql.pkColumn}, email VARCHAR(255), source VARCHAR(100), subscriber_id INTEGER, created_at ${sql.datetime} DEFAULT ${sql.utcNow}, updated_at ${sql.nullableTimestamp})`)
}

async function seedSubscribers(): Promise<void> {
  await db.insertInto('subscribers').values([
    { uuid: crypto.randomUUID(), email: 'a@example.com', status: 'subscribed', source: 'homepage', created_at: '2026-01-02 03:04:05' },
    // One person under two spellings (#3155): the opt-out stands.
    { uuid: crypto.randomUUID(), email: 'B@Example.com', status: 'subscribed', source: 'blog', created_at: '2026-01-03 00:00:00' },
    { uuid: crypto.randomUUID(), email: 'b@example.com', status: 'unsubscribed', source: 'blog', created_at: '2026-01-04 00:00:00', unsubscribed_at: '2026-02-01 00:00:00' },
    { uuid: crypto.randomUUID(), email: 'c@example.com', status: 'unsubscribed', source: 'homepage', unsubscribed_at: '2026-03-01 00:00:00' },
    { uuid: crypto.randomUUID(), email: 'd@example.com', status: 'bounced', source: 'homepage' },
    { uuid: crypto.randomUUID(), email: 'f@example.com', status: 'subscribed', source: 'homepage' },
    { uuid: crypto.randomUUID(), email: 'F@example.com', status: 'complained', source: 'homepage' },
    { uuid: crypto.randomUUID(), email: 'e@example.com', status: 'paused', source: 'homepage' },
  ]).execute()
}

function stamp(value: unknown): string | null {
  if (value === null || value === undefined)
    return null
  return value instanceof Date ? value.toISOString().slice(0, 19).replace('T', ' ') : String(value).slice(0, 19).replace('T', ' ')
}

function truthy(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 't' || value === 'true'
}

async function memberships(): Promise<Array<Record<string, unknown>>> {
  return await db.unsafe('SELECT m.*, s.email FROM email_list_subscribers m JOIN subscribers s ON s.id = m.subscriber_id ORDER BY m.subscriber_id').execute() as unknown as Array<Record<string, unknown>>
}

/**
 * The verdict boot gives `POST /api/email/subscribe` in an app whose own
 * models are just `User`, from the live tables: a reason means the route is
 * withheld, and the newsletter form gets a 404.
 */
async function signupRouteVerdict(): Promise<string | undefined> {
  const userRoot = mkdtempSync(join(tmpdir(), 'stacks-newsletter-models-'))
  try {
    writeFileSync(join(userRoot, 'User.ts'), `export default { name: 'User', table: 'users' }\n`)
    const admit = await frameworkRouteAdmission({
      excluded: excludedFrameworkModels({ userRoot, includeFrameworkDefaults: false }),
      liveTables: getLiveTables,
      appActionsRoot: join(userRoot, 'Actions'),
      frameworkActionsRoot: resolve(import.meta.dir, '../../../../defaults/app/Actions'),
    })
    return admit?.('Actions/SubscriberEmailAction')
  }
  finally {
    rmSync(userRoot, { recursive: true, force: true })
  }
}

// 1. An app that serves signups on the two hand-written tables, upgrading.
await reset()
await handWrittenSignupTables()
await seedSubscribers()
assert.match(await signupRouteVerdict() ?? '', /email_lists/, 'before: the signup route is withheld, as in the issue')

const first = await migrateNewsletterTables({ doubleOptIn: true })
assert.equal(first.success, true, first.error)
assert.deepEqual(first.created, ['email_lists', 'email_list_subscribers'])
assert.deepEqual(first.joined, { subscribed: 1, unsubscribed: 3, bounced: 1, complained: 1 })

const list = await db.selectFrom('email_lists').selectAll().where('slug', '=', 'default').executeTakeFirst() as Record<string, unknown>
assert(list, 'the default list exists')
assert.equal(truthy(list.double_opt_in), true, 'the default list keeps the configured double opt-in')
assert.equal(truthy(list.is_public), true)
assert.equal(await signupRouteVerdict(), undefined, 'after: the signup route is served')

const rows = await memberships()
assert.deepEqual(rows.map(row => [row.email, row.status]), [
  ['a@example.com', 'subscribed'],
  ['B@Example.com', 'unsubscribed'],
  ['c@example.com', 'unsubscribed'],
  ['d@example.com', 'bounced'],
  ['f@example.com', 'complained'],
  ['e@example.com', 'unsubscribed'],
])
assert(rows.every(row => Number(row.email_list_id) === Number(list.id)))
assert.equal(new Set(rows.map(row => row.uuid)).size, rows.length, 'every membership has its own unsubscribe token')
assert.equal(stamp(rows[0]!.subscribed_at), '2026-01-02 03:04:05', 'subscribed since they signed up')
assert.equal(rows[0]!.source, 'homepage')
assert.equal(stamp(rows[1]!.unsubscribed_at), '2026-02-01 00:00:00', 'opted out when they opted out')
assert.equal(rows[1]!.subscribed_at ?? null, null)

// The newsletter itself, on the tables the guarantee made.
const { listStatusForEmail, subscribe } = await import('@stacksjs/newsletter')
const joining = await subscribe('new@example.com', { confirmation: 'list', source: 'homepage' })
assert.equal(joining.created, true)
assert.equal(joining.pending, true, 'the default list asks new addresses to confirm')
assert.equal(await listStatusForEmail('b@example.com', Number(list.id)), 'unsubscribed')
assert.equal((await subscribe('a@example.com', { confirmation: 'list' })).created, false, 'already on the list')

// Again: nothing to create, nobody joins twice.
const second = await migrateNewsletterTables({ doubleOptIn: true })
assert.equal(second.success, true, second.error)
assert.deepEqual(second.created, [])
assert.deepEqual(second.joined, {})
assert.equal((await memberships()).length, 7)

// 2. An app without the signup's own tables gets no list tables, and is told why the route is withheld.
await reset()
await run(`CREATE TABLE subscribers (${sql.pkColumn}, email VARCHAR(255) NOT NULL, status VARCHAR(50))`)
const untouched = await migrateNewsletterTables()
assert.equal(untouched.success, true, untouched.error)
assert.deepEqual(untouched.created, [])
assert.equal(await tableExists('email_lists'), false)
assert.deepEqual(untouched.incomplete, ['subscriber_emails'], 'migrate says the signup route stays withheld')

// 3. A backfill that fails takes the table back out, so the next migrate retries it.
await reset()
await handWrittenSignupTables()
await seedSubscribers()
await run(`CREATE TABLE email_lists (${sql.pkColumn}, name VARCHAR(255) NOT NULL)`)
const failed = await migrateNewsletterTables()
assert.equal(failed.success, false, 'an email_lists without the newsletter columns cannot take the default list')
assert.equal(await tableExists('email_list_subscribers'), false, 'the membership table is taken back out')
await run('DROP TABLE email_lists')
const retried = await migrateNewsletterTables()
assert.equal(retried.success, true, retried.error)
assert.equal((await memberships()).length, 6, 'the retry puts everyone on the list')

// 4. PostgreSQL: a list table from a corpus generated before 9cd16ee9edd holds integers.
if (sql.isPostgres) {
  await reset()
  await handWrittenSignupTables()
  await run(`CREATE TABLE email_lists (${sql.bigPkColumn}, name VARCHAR(255) NOT NULL, slug VARCHAR(255), description TEXT, status VARCHAR(50) NOT NULL DEFAULT 'active', is_public INTEGER DEFAULT 1, double_opt_in INTEGER DEFAULT 1, subscriber_count INTEGER DEFAULT 0, active_count INTEGER DEFAULT 0, unsubscribed_count INTEGER DEFAULT 0, bounced_count INTEGER DEFAULT 0, uuid VARCHAR(255), created_at TIMESTAMP DEFAULT now(), updated_at TIMESTAMP)`)
  await run(`INSERT INTO email_lists (name, slug, is_public, double_opt_in) VALUES ('Old', 'old', 0, 1)`)
  const repaired = await migrateNewsletterTables()
  assert.equal(repaired.success, true, repaired.error)
  assert.deepEqual(repaired.converted, ['email_lists.is_public', 'email_lists.double_opt_in'])
  const old = await db.selectFrom('email_lists').selectAll().where('slug', '=', 'old').executeTakeFirst() as Record<string, unknown>
  assert.equal(old.is_public, false)
  assert.equal(old.double_opt_in, true)
  const { lists } = await import('@stacksjs/newsletter')
  assert.equal((await lists.create({ name: 'Weekly' })).slug, 'weekly', 'the newsletter can create a list again')
  assert.deepEqual((await migrateNewsletterTables()).converted, [], 'converted once')
}

await reset()
console.log('newsletter tables OK')
