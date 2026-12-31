/**
 * The newsletter's list tables, for an app that serves signups without the
 * framework's models (stacksjs/stacks#3543).
 *
 * `POST /api/email/subscribe` used to write `subscribers` and
 * `subscriber_emails` and nothing else. Since signups join a list
 * (b72c77c383), it also writes `email_lists` and `email_list_subscribers`
 * through `@stacksjs/newsletter`. An app with
 * `database.models.includeFrameworkDefaults` off never had those two: the
 * framework's models are out of its schema, `generate:migrations` emits
 * nothing for them, and the app had hand-written only the two tables the
 * signup needed then. Upgrading withheld the framework route (a 404 on every
 * newsletter form) or, where the app registered the route itself, failed
 * every signup with a 500. Nothing said so before production.
 *
 * So `buddy migrate`, which every deploy runs before a release serves,
 * creates them: whenever `subscribers` and `subscriber_emails` exist, the two
 * list tables do too. An app whose models own the tables already has them
 * after the batch, and nothing here runs.
 *
 * The moment this creates `email_list_subscribers` is the moment every
 * existing subscriber predates lists, so that is when they join the default
 * list, each as they stand: someone subscribed keeps getting campaigns,
 * someone who opted out stays out. Without it, nobody who signed up before
 * the upgrade would ever be sent a campaign.
 *
 * Shapes follow the `EmailList` and `EmailListSubscriber` models, with the
 * generated migrations' index names, so an app that later brings the models
 * in finds its `CREATE ... IF NOT EXISTS` already satisfied. There are no
 * foreign keys: `subscribers` here is a table the app wrote by hand, and a
 * key whose type differs from its `id` (MySQL insists they match exactly)
 * would fail the migrate it is meant to fix.
 */

import { randomUUID } from 'node:crypto'
import { log } from '@stacksjs/logging'
import { indexSqlForDialect, isDuplicateIndexError, resolvedDatabaseDriver } from './dialect'
import { sqlDateTime, sqlHelpers } from './sql-helpers'
import { tableExists } from './table-exists'
import { db, getDatabaseDialect } from './utils'

type SqlHelpers = ReturnType<typeof sqlHelpers>

/** The tables a signup wrote before lists, whose presence says this app serves one. */
export const signupTables = ['subscribers', 'subscriber_emails'] as const

/** The tables this guarantees, in the order they are created. */
export const newsletterListTables = ['email_lists', 'email_list_subscribers'] as const

/** `CREATE TABLE IF NOT EXISTS email_lists`, as the `EmailList` model declares it. */
export function emailListsTableSql(sql: SqlHelpers): string {
  const { bigPkColumn, boolTrue, datetime, nullableTimestamp, utcNow } = sql
  return `CREATE TABLE IF NOT EXISTS email_lists (
    ${bigPkColumn},
    name VARCHAR(255) NOT NULL,
    slug VARCHAR(255),
    description TEXT,
    subscriber_count INTEGER DEFAULT 0,
    active_count INTEGER DEFAULT 0,
    unsubscribed_count INTEGER DEFAULT 0,
    bounced_count INTEGER DEFAULT 0,
    status VARCHAR(50) NOT NULL DEFAULT 'active',
    is_public BOOLEAN DEFAULT ${boolTrue},
    double_opt_in BOOLEAN DEFAULT ${boolTrue},
    created_at ${datetime} NOT NULL DEFAULT ${utcNow},
    updated_at ${nullableTimestamp},
    uuid VARCHAR(255)
  )`
}

/** `CREATE TABLE IF NOT EXISTS email_list_subscribers`, as `EmailListSubscriber` declares it. */
export function emailListSubscribersTableSql(sql: SqlHelpers): string {
  const { bigPkColumn, bigInteger, datetime, nullableTimestamp, utcNow } = sql
  return `CREATE TABLE IF NOT EXISTS email_list_subscribers (
    ${bigPkColumn},
    email_list_id ${bigInteger} NOT NULL,
    subscriber_id ${bigInteger} NOT NULL,
    status VARCHAR(50) NOT NULL DEFAULT 'subscribed',
    source VARCHAR(100) DEFAULT 'api',
    subscribed_at ${nullableTimestamp},
    unsubscribed_at ${nullableTimestamp},
    created_at ${datetime} NOT NULL DEFAULT ${utcNow},
    updated_at ${nullableTimestamp},
    uuid VARCHAR(255)
  )`
}

/** Each table's indexes, named as the generated migrations name them. */
export const newsletterListIndexes: Record<typeof newsletterListTables[number], string[]> = {
  email_lists: [
    'CREATE UNIQUE INDEX IF NOT EXISTS email_lists_email_lists_slug_unique ON email_lists (slug)',
    'CREATE UNIQUE INDEX IF NOT EXISTS email_lists_email_lists_uuid_unique ON email_lists (uuid)',
  ],
  email_list_subscribers: [
    'CREATE UNIQUE INDEX IF NOT EXISTS email_list_subscribers_email_list_subscribers_uuid_unique ON email_list_subscribers (uuid)',
  ],
}

/** A `subscribers` row as the backfill reads it. Any column but `id` may be missing. */
export interface SubscriberRow {
  id: number | string
  email?: unknown
  status?: unknown
  source?: unknown
  created_at?: unknown
  unsubscribed_at?: unknown
}

export type MembershipStatus = 'subscribed' | 'unsubscribed' | 'pending' | 'bounced' | 'complained'

/** A default-list row the backfill writes, before its list id and token. */
export interface DefaultListMembership {
  subscriberId: number
  status: MembershipStatus
  source: string
  subscribedAt: unknown
  unsubscribedAt: unknown
}

/**
 * Which state wins when one person has rows in several. A complaint, opt-out
 * or bounce under any spelling of an address stands for the person, as it does
 * in `@stacksjs/newsletter` (stacksjs/stacks#3155), so they come first.
 */
const PRECEDENCE: MembershipStatus[] = ['complained', 'unsubscribed', 'bounced', 'subscribed', 'pending']

/**
 * The default-list memberships for the subscribers that predate lists: one
 * per person, never one per row.
 *
 * Rows whose addresses differ only in case are one person (#3155); two
 * memberships would send that person every campaign twice. The membership
 * goes on the oldest row, which is the one `subscribe()` uses, and takes the
 * state that wins by {@link PRECEDENCE}. A state the newsletter does not know
 * reads as unsubscribed: nobody is sent a campaign on a guess.
 *
 * A row without an address cannot be sent anything, so it joins nothing.
 */
export function defaultListMemberships(rows: SubscriberRow[]): DefaultListMembership[] {
  const people = new Map<string, SubscriberRow[]>()

  for (const row of [...rows].sort((a, b) => Number(a.id) - Number(b.id))) {
    const address = typeof row.email === 'string' ? row.email.trim().toLowerCase() : ''
    if (!address)
      continue

    const person = people.get(address)
    if (person)
      person.push(row)
    else
      people.set(address, [row])
  }

  return [...people.values()].map((person) => {
    const states = person.map(row => membershipStatus(row.status))
    const status = PRECEDENCE.find(state => states.includes(state)) ?? 'unsubscribed'
    const first = person[0]!
    const standing = person.find(row => membershipStatus(row.status) === status)
    return {
      subscriberId: Number(first.id),
      status,
      source: typeof first.source === 'string' && first.source ? first.source.slice(0, 100) : 'import',
      subscribedAt: status === 'subscribed' ? first.created_at ?? null : null,
      unsubscribedAt: status === 'unsubscribed' ? standing?.unsubscribed_at ?? null : null,
    }
  })
}

function membershipStatus(value: unknown): MembershipStatus {
  const status = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return (PRECEDENCE as string[]).includes(status) ? status as MembershipStatus : 'unsubscribed'
}

export interface NewsletterTablesResult {
  success: boolean
  error?: string
  /** The list tables this run created. */
  created: string[]
  /** Memberships written to the default list, by state. */
  joined: Partial<Record<MembershipStatus, number>>
  /** PostgreSQL yes-or-no columns converted from integer to boolean. */
  converted: string[]
  /**
   * The signup table missing beside the other, so the signup route stays
   * withheld at boot. Said by migrate too, where a deploy log shows it.
   */
  incomplete: string[]
}

/**
 * Create the list tables for an app that serves signups, put the subscribers
 * that predate lists on the default list, and repair an `email_lists` whose
 * yes-or-no columns PostgreSQL holds as integers. Safe on every
 * `buddy migrate`: once the tables exist it only reads the catalog.
 *
 * `doubleOptIn` is the default list's setting when this has to create it,
 * read from `email.newsletter.doubleOptIn` like the signup action reads it,
 * because the list keeps it and every later signup goes by the list.
 */
export async function migrateNewsletterTables(options: { doubleOptIn?: boolean } = {}): Promise<NewsletterTablesResult> {
  const result: NewsletterTablesResult = { success: true, created: [], joined: {}, converted: [], incomplete: [] }
  const driver = resolvedDatabaseDriver()
  const dialect = getDatabaseDialect()
  const sql = sqlHelpers(driver)

  try {
    const missing: string[] = []

    for (const table of signupTables) {
      if (!await tableExists(table, db, dialect))
        missing.push(table)
    }

    if (missing.length === signupTables.length)
      return result

    if (missing.length > 0) {
      result.incomplete = missing
      log.warn(`[newsletter] This database has ${signupTables.filter(table => !missing.includes(table)).join(', ')} but no ${missing.join(', ')}, so POST /api/email/subscribe stays unregistered and a signup form gets a 404. If this app takes newsletter signups, create ${missing.join(', ')} or bring in its model with \`buddy publish model\`.`)
      return result
    }

    for (const table of newsletterListTables) {
      if (await tableExists(table, db, dialect))
        continue

      await db.unsafe(table === 'email_lists' ? emailListsTableSql(sql) : emailListSubscribersTableSql(sql)).execute()
      result.created.push(table)
    }

    for (const table of result.created) {
      for (const statement of newsletterListIndexes[table as typeof newsletterListTables[number]])
        await createIndex(statement, driver)
    }

    if (sql.isPostgres)
      result.converted = await booleanListColumns()

    if (result.created.includes('email_list_subscribers')) {
      try {
        result.joined = await joinDefaultList(options.doubleOptIn ?? await configuredDoubleOptIn())
      }
      catch (error) {
        // Taken back out, so the next migrate creates it again and the
        // backfill runs again. Left in place, the table would say the
        // upgrade had happened and nobody would ever join the list.
        await db.unsafe('DROP TABLE email_list_subscribers').execute()
        result.created = result.created.filter(table => table !== 'email_list_subscribers')
        throw error
      }
    }

    report(result)
    return result
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log.error(`Failed to prepare the newsletter list tables: ${message}`)
    return { ...result, success: false, error: message }
  }
}

/** The default list, created when missing, with every subscriber that predates lists on it. */
async function joinDefaultList(doubleOptIn: boolean): Promise<NewsletterTablesResult['joined']> {
  const rows = await db.unsafe('SELECT * FROM subscribers').execute() as unknown as SubscriberRow[]
  const memberships = defaultListMemberships(Array.isArray(rows) ? rows : [])
  if (memberships.length === 0)
    return {}

  const joined: NewsletterTablesResult['joined'] = {}
  const listId = await defaultListId(doubleOptIn)
  await db.transaction(async (connection) => {
    for (let start = 0; start < memberships.length; start += 200) {
      const chunk = memberships.slice(start, start + 200).map(membership => ({
        uuid: randomUUID(),
        email_list_id: listId,
        subscriber_id: membership.subscriberId,
        status: membership.status,
        source: membership.source,
        subscribed_at: timestampValue(membership.subscribedAt),
        unsubscribed_at: timestampValue(membership.unsubscribedAt),
      }))
      await connection.insertInto('email_list_subscribers').values(chunk).execute()
    }
  })

  for (const membership of memberships)
    joined[membership.status] = (joined[membership.status] ?? 0) + 1
  return joined
}

/**
 * The default list's id, created when there is none. Outside the backfill's
 * transaction: finding or creating it by slug is safe to repeat, and a list
 * left behind by a failed backfill is the one the first signup would create.
 */
async function defaultListId(doubleOptIn: boolean): Promise<number> {
  const existing = await defaultListRow()
  if (existing)
    return Number(existing.id)

  // The row `@stacksjs/newsletter` writes when a signup finds no default list.
  await db.insertInto('email_lists').values({
    uuid: randomUUID(),
    name: 'Default',
    slug: 'default',
    description: null,
    status: 'active',
    is_public: true,
    double_opt_in: doubleOptIn,
    subscriber_count: 0,
    active_count: 0,
    unsubscribed_count: 0,
    bounced_count: 0,
  }).execute()

  const created = await defaultListRow()
  if (!created)
    throw new Error('The default email list could not be read back after creating it')

  return Number(created.id)
}

async function defaultListRow(): Promise<{ id: number | string } | undefined> {
  return await db.selectFrom('email_lists').select(['id']).where('slug', '=', 'default').executeTakeFirst() as { id: number | string } | undefined
}

/**
 * `is_public` and `double_opt_in` as booleans on PostgreSQL.
 *
 * A PostgreSQL corpus generated before 9cd16ee9edd made them integers, and
 * the newsletter writes booleans, which PostgreSQL refuses for an integer
 * column: the first signup, which creates the default list, would fail. An
 * app whose models own the table gets this ALTER from its own migrations; one
 * without the models has only this. Rows keep their meaning (0 is false,
 * anything else true), and the default is dropped first because an integer
 * default cannot be cast.
 */
async function booleanListColumns(): Promise<string[]> {
  if (!await tableExists('email_lists', db, 'postgres'))
    return []

  const converted: string[] = []

  for (const column of ['is_public', 'double_opt_in']) {
    const rows = await db.unsafe(
      `SELECT data_type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'email_lists' AND column_name = $1`,
      [column],
    ).execute() as unknown as Array<{ data_type: string }>
    const type = rows?.[0]?.data_type
    if (!type || !['smallint', 'integer', 'bigint'].includes(type))
      continue

    await db.unsafe(`ALTER TABLE email_lists ALTER COLUMN ${column} DROP DEFAULT`).execute()
    await db.unsafe(`ALTER TABLE email_lists ALTER COLUMN ${column} TYPE boolean USING ${column} <> 0`).execute()
    await db.unsafe(`ALTER TABLE email_lists ALTER COLUMN ${column} SET DEFAULT true`).execute()
    converted.push(`email_lists.${column}`)
  }

  return converted
}

/** A stored timestamp as an insert can bind it: PostgreSQL and MySQL hand back a Date. */
function timestampValue(value: unknown): string | null {
  if (value instanceof Date) return sqlDateTime(value)
  if (typeof value === 'string') return value

  return null
}

async function configuredDoubleOptIn(): Promise<boolean> {
  try {
    const { config } = await import('@stacksjs/config')
    return (config as { email?: { newsletter?: { doubleOptIn?: unknown } } })?.email?.newsletter?.doubleOptIn === true
  }
  catch {
    return false
  }
}

async function createIndex(statement: string, driver: string): Promise<void> {
  try {
    await db.unsafe(indexSqlForDialect(statement, driver)).execute()
  }
  catch (error) {
    if (!isDuplicateIndexError(error))
      throw error
  }
}

function report(result: NewsletterTablesResult): void {
  if (result.created.length > 0) {
    const counts = Object.entries(result.joined).map(([status, count]) => `${count} ${status}`).join(', ')
    log.info(`[newsletter] Created ${result.created.join(' and ')}, which newsletter signups need.${counts ? ` Existing subscribers joined the default list as they stood: ${counts}.` : ''}`)
  }

  if (result.converted.length > 0)
    log.info(`[newsletter] Converted ${result.converted.join(' and ')} to boolean, the type the newsletter writes.`)
}

