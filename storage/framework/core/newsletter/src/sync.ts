import type { CampaignRecipientStatus } from './types'
import { db, getDatabaseDialect, sqlDateTime, sqlHelpers, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { emailAddress, normalizeEmail, subscribe } from './subscriptions'

const SYNC_CHUNK_SIZE = 200

/**
 * Putting an audience you already have onto a list.
 *
 * `subscribe()` is the right call when a person asks: it even flips a
 * previously-unsubscribed row back on, because someone signing up again means
 * they want back in.
 *
 * A bulk sync is the opposite situation. The input is "every contact in my
 * database", not a request from any of them, so the same behaviour would
 * silently resurrect everyone who had opted out - rude, and in most
 * jurisdictions unlawful. This never revives an unsubscribed row and never
 * adds a suppressed address (a bounce or a spam complaint), and it reports
 * what it skipped so the caller can say so out loud.
 *
 * Idempotent: running it after every enrolment change is the intended use.
 */

export interface SyncContact {
  email: string
  /** Where this contact came from, recorded on new subscriptions. */
  source?: string
}

export interface SyncSkippedAddresses {
  unsubscribed: string[]
  suppressed: string[]
  invalid: string[]
}

export interface SyncListOptions {
  source?: string
}

export interface SyncListResult {
  /** Newly subscribed. */
  added: number
  /** Already on the list and still subscribed. */
  existing: number
  /** On the list but unsubscribed - deliberately left alone. */
  unsubscribed: number
  /** Bounced, complained or otherwise suppressed - not added. */
  suppressed: number
  /** Not a usable email address. */
  invalid: number
  /** The addresses skipped, for a caller that wants to show them. */
  skipped: SyncSkippedAddresses
}

export function looksLikeEmail(value: string): boolean {
  return emailAddress(value) !== null
}

/** What a sync should do with one contact. */
export type SyncDecision = 'add' | 'existing' | 'skip-unsubscribed' | 'skip-suppressed' | 'skip-invalid' | 'skip-duplicate'

export interface SyncContactState {
  /** Already seen in this run - two children can share one parent address. */
  duplicate: boolean
  /** On the email suppression list (bounced, complained, unsubscribed there). */
  suppressed: boolean
  /** The pivot row's status, or null when the address is not on the list. */
  listStatus: CampaignRecipientStatus | null
}

/**
 * The decision itself, separated from the reading and writing.
 *
 * All the judgement a sync makes lives here: an address that opted out stays
 * out, a suppressed address is never added back, a repeated address counts
 * once, and anything that is not an address at all is reported rather than
 * attempted.
 */
export function syncDecision(email: string, state: SyncContactState): SyncDecision {
  if (!looksLikeEmail(email))
    return 'skip-invalid'

  if (state.duplicate)
    return 'skip-duplicate'

  if (state.suppressed)
    return 'skip-suppressed'

  // The one that matters: `subscribe()` would flip this back on, because it
  // assumes the person asked. A sync has no such request behind it.
  if (state.listStatus === 'unsubscribed')
    return 'skip-unsubscribed'

  if (state.listStatus === 'bounced' || state.listStatus === 'complained')
    return 'skip-suppressed'

  if (state.listStatus === 'subscribed' || state.listStatus === 'pending')
    return 'existing'

  return 'add'
}

export async function syncListSubscribers(
  list: string | number,
  contacts: readonly SyncContact[],
  options: SyncListOptions = {},
): Promise<SyncListResult> {
  const result: SyncListResult = {
    added: 0,
    existing: 0,
    unsubscribed: 0,
    suppressed: 0,
    invalid: 0,
    skipped: { unsubscribed: [], suppressed: [], invalid: [] },
  }

  if (contacts.length === 0)
    return result

  const resolvedList = await resolveListRecord(list)
  const listId = resolvedList?.id ?? 0
  const useDirectBatchInsert = listId > 0 && !resolvedList?.doubleOptIn

  // Deduplicate and filter invalid addresses up front in a single O(N) pass.
  const seen = new Set<string>()
  const uniqueContacts: Array<{ email: string, source: string }> = []

  for (const contact of contacts) {
    const raw = String(contact.email ?? '')
    const email = normalizeEmail(raw)

    if (!looksLikeEmail(email)) {
      result.invalid++
      result.skipped.invalid.push(raw)
      continue
    }

    if (seen.has(email))
      continue

    seen.add(email)
    uniqueContacts.push({
      email,
      source: contact.source ?? options.source ?? 'sync',
    })
  }

  const dialect = getDatabaseDialect()
  const helpers = sqlHelpers(dialect)
  const now = sqlDateTime()

  for (let start = 0; start < uniqueContacts.length; start += SYNC_CHUNK_SIZE) {
    const chunk = uniqueContacts.slice(start, start + SYNC_CHUNK_SIZE)
    const emails = chunk.map(c => c.email)

    // 1. Batch-fetch all existing subscribers matching lower(email) in this chunk.
    const emailPlaceholders = emails.map((_, idx) => helpers.param(idx + 1)).join(', ')
    const subscriberRows = await db.unsafe(
      `SELECT id, lower(email) AS normalized_email, status FROM subscribers WHERE lower(email) IN (${emailPlaceholders}) ORDER BY id`,
      emails,
    ) as unknown as Array<{ id: number | string, normalized_email: string, status?: string | null }>

    const subsByEmail = new Map<string, Array<{ id: number, status: string | null }>>()
    const allSubscriberIds: number[] = []

    for (const row of subscriberRows) {
      const norm = String(row.normalized_email ?? '').trim().toLowerCase()
      const id = Number(row.id)
      const listForEmail = subsByEmail.get(norm)
      const entry = { id, status: row.status ? String(row.status) : null }
      if (listForEmail)
        listForEmail.push(entry)
      else
        subsByEmail.set(norm, [entry])
      allSubscriberIds.push(id)
    }

    // 2. Batch-fetch all memberships on `listId` for matched subscribers.
    const membershipsBySubId = new Map<number, string[]>()

    if (listId > 0 && allSubscriberIds.length > 0) {
      const membershipRows = await db
        .selectFrom('email_list_subscribers')
        .select(['subscriber_id', 'status'])
        .where('email_list_id', '=', listId)
        .where('subscriber_id', 'in', allSubscriberIds)
        .execute() as Array<{ subscriber_id: number | string, status?: string | null }>

      for (const row of membershipRows) {
        const sid = Number(row.subscriber_id)
        const st = row.status ? String(row.status) : ''
        if (!st)
          continue

        const existing = membershipsBySubId.get(sid)
        if (existing)
          existing.push(st)
        else
          membershipsBySubId.set(sid, [st])
      }
    }

    // 3. Batch-fetch email suppressions for this chunk.
    const suppressedSet = await batchSuppressedEmails(emails)

    // 4. Classify each contact in memory and collect those to add.
    const toAdd: Array<{ email: string, source: string, existingSubscriberId: number | null }> = []

    for (const item of chunk) {
      const subs = subsByEmail.get(item.email) ?? []
      const listStatus = computeListStatus(subs, membershipsBySubId)
      const decision = syncDecision(item.email, {
        duplicate: false,
        suppressed: suppressedSet.has(item.email),
        listStatus,
      })

      switch (decision) {
        case 'skip-invalid':
          result.invalid++
          result.skipped.invalid.push(item.email)
          continue
        case 'skip-duplicate':
          continue
        case 'skip-suppressed':
          result.suppressed++
          result.skipped.suppressed.push(item.email)
          continue
        case 'skip-unsubscribed':
          result.unsubscribed++
          result.skipped.unsubscribed.push(item.email)
          continue
        case 'existing':
          result.existing++
          continue
        case 'add':
          toAdd.push({
            email: item.email,
            source: item.source,
            existingSubscriberId: subs.length > 0 ? subs[0]!.id : null,
          })
          break
      }
    }

    if (toAdd.length === 0)
      continue

    if (useDirectBatchInsert) {
      await db.transaction(async (tx) => {
        const missingEmails = toAdd.filter(item => item.existingSubscriberId === null)

        if (missingEmails.length > 0) {
          for (const item of missingEmails) {
            await tx.insertInto('subscribers').values({
              email: item.email,
              status: 'subscribed',
              subscribed: true,
              created_at: now,
              updated_at: now,
            } as never).execute()
          }

          const addedEmails = missingEmails.map(m => m.email)
          const addedPlaceholders = addedEmails.map((_, idx) => helpers.param(idx + 1)).join(', ')
          const createdRows = await tx.unsafe(
            `SELECT id, lower(email) AS normalized_email FROM subscribers WHERE lower(email) IN (${addedPlaceholders}) ORDER BY id`,
            addedEmails,
          ) as unknown as Array<{ id: number | string, normalized_email: string }>
          const createdIdByEmail = new Map<string, number>()

          for (const row of createdRows) {
            const norm = String(row.normalized_email ?? '').trim().toLowerCase()
            if (!createdIdByEmail.has(norm))
              createdIdByEmail.set(norm, Number(row.id))
          }

          for (const item of missingEmails) {
            item.existingSubscriberId = createdIdByEmail.get(item.email) ?? null
          }
        }

        for (const item of toAdd) {
          if (item.existingSubscriberId === null)
            continue

          await tx.insertInto('email_list_subscribers').values({
            uuid: crypto.randomUUID(),
            email_list_id: listId,
            subscriber_id: item.existingSubscriberId,
            status: 'subscribed',
            subscribed_at: now,
            source: item.source,
            created_at: now,
            updated_at: now,
          } as never).execute()

          result.added++
        }
      }, sqliteWriteOptions())
    }
    else {
      for (const item of toAdd) {
        const outcome = await subscribe(item.email, {
          list,
          source: item.source,
          upsert: true,
        })

        if (outcome.suppressed) {
          result.suppressed++
          result.skipped.suppressed.push(item.email)
        }
        else if (outcome.created) {
          result.added++
        }
        else {
          result.existing++
        }
      }
    }
  }

  return result
}

function computeListStatus(
  subs: Array<{ id: number, status: string | null }>,
  membershipsBySubId: Map<number, string[]>,
): string | null {
  if (subs.length === 0)
    return null

  const membershipStatuses: string[] = []

  for (const sub of subs) {
    const statuses = membershipsBySubId.get(sub.id)
    if (statuses)
      membershipStatuses.push(...statuses)
  }

  if (membershipStatuses.includes('complained'))
    return 'complained'
  if (membershipStatuses.includes('unsubscribed'))
    return 'unsubscribed'
  if (membershipStatuses.includes('bounced'))
    return 'bounced'

  if (membershipStatuses.length === 0) {
    for (const sub of subs) {
      if (sub.status === 'complained' || sub.status === 'unsubscribed' || sub.status === 'bounced')
        return sub.status
    }
  }

  return membershipStatuses.find(s => s === 'subscribed') ?? membershipStatuses[0] ?? null
}

/**
 * Batch-check whether any of `emails` appear in `email_suppressions`.
 * Falls back gracefully when the table does not exist yet.
 */
async function batchSuppressedEmails(emails: string[]): Promise<Set<string>> {
  const result = new Set<string>()
  if (emails.length === 0)
    return result

  const helpers = sqlHelpers(getDatabaseDialect())
  const placeholders = emails.map((_, idx) => helpers.param(idx + 1)).join(', ')

  try {
    const rows = await db.unsafe(
      `SELECT lower(email) AS email FROM email_suppressions WHERE lower(email) IN (${placeholders})`,
      emails,
    ) as unknown as Array<{ email?: string | null }>

    for (const row of rows) {
      if (row.email)
        result.add(String(row.email).trim().toLowerCase())
    }

    return result
  }
  catch {
    // Table may not exist yet in apps without email_suppressions migration.
    return result
  }
}

/** The list's id and double_opt_in flag, whether named by slug or numeric id. */
async function resolveListRecord(list: string | number): Promise<{ id: number, doubleOptIn: boolean } | null> {
  const row = (typeof list === 'number'
    ? await db.selectFrom('email_lists').select(['id', 'double_opt_in']).where('id', '=', list).executeTakeFirst()
    : await db.selectFrom('email_lists').select(['id', 'double_opt_in']).where('slug', '=', list).executeTakeFirst()) as { id?: number | string, double_opt_in?: unknown } | undefined

  if (!row?.id)
    return null

  const optIn = row.double_opt_in === true || row.double_opt_in === 1 || row.double_opt_in === '1' || row.double_opt_in === 'true'
  return { id: Number(row.id), doubleOptIn: optIn }
}
