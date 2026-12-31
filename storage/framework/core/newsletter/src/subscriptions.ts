import type { ConfirmResult, SubscribeOptions, SubscribeResult, SubscriptionStatus, UnsubscribeResult } from './types'
import { Buffer } from 'node:buffer'
import { createHmac, timingSafeEqual } from 'node:crypto'
import process from 'node:process'
import { db, getDatabaseDialect, mutationCount, sqlDateTime, sqlHelpers, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { lists } from './lists'

/**
 * Subscribe / unsubscribe primitives.
 *
 * Subscriptions are stored on the `email_list_subscribers` pivot — that's
 * what makes "same email on multiple lists" work without breaking the
 * unique constraint on `subscribers.email`. Each pivot row carries its
 * own UUID, which doubles as the per-list unsubscribe token so a user
 * unsubscribing from "Weekly Digest" doesn't accidentally drop "Order
 * Confirmations".
 */

/** An address as one person: trimmed and lowercased, the way it is stored. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

/**
 * An address a subscription can be stored under, normalized, or null.
 *
 * One `@`, a dot in the domain, no spaces, quotes or angle brackets, at most
 * 254 characters: the shape every mail system accepts. Checking only for an
 * `@` let `<b>@x` onto lists and into every page that prints an address. The
 * public signup endpoint and `subscribe()` share this check.
 */
export function emailAddress(value: unknown): string | null {
  if (typeof value !== 'string')
    return null

  const email = normalizeEmail(value)
  if (email.length > 254)
    return null
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1F\x7F\\]/.test(email))
    return null

  if (!/^[^\s@<>"'(),;:]+@[^\s@<>"'(),;:]+\.[^\s@<>"'(),;:]{2,}$/.test(email))
    return null

  const atIndex = email.indexOf('@')
  const domain = email.slice(atIndex + 1)
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..'))
    return null

  return email
}

/** A named list that does not exist, or that a public caller may not join. */
export class NewsletterListUnavailableError extends Error {
  constructor(list: string | number, reason: 'missing' | 'private') {
    super(reason === 'missing' ? `[newsletter] List '${String(list)}' not found` : `[newsletter] List '${String(list)}' is not public`)
    this.name = 'NewsletterListUnavailableError'
  }
}

/**
 * Every subscriber row for an address, oldest first, whatever case each was
 * stored in.
 *
 * Addresses used to be stored as typed while the sync looked them up
 * lowercased, so `Alice@Example.com` and `alice@example.com` were two people:
 * a sync re-subscribed someone who had opted out under the other spelling,
 * and a bounce for one spelling left the other on the list
 * (stacksjs/stacks#3155). New rows are stored normalized; rows already stored
 * with capitals are matched here, so they still count as the same person.
 * The address is bound, never inlined.
 */
export async function subscriberIdsForEmail(email: string): Promise<number[]> {
  const param = sqlHelpers(getDatabaseDialect()).param(1)
  const rows = await db.unsafe(
    `SELECT id FROM subscribers WHERE lower(email) = ${param} ORDER BY id`,
    [normalizeEmail(email)],
  ) as unknown as Array<{ id: number | string }>
  return rows.map(row => Number(row.id))
}

/** The list rows for any of `subscriberIds` on `listId`. */
async function listMemberships(subscriberIds: number[], listId: number): Promise<Array<{ id: number, uuid: string, status: string }>> {
  const found: Array<{ id: number, uuid: string, status: string }> = []

  for (const subscriberId of subscriberIds) {
    const row = await db
      .selectFrom('email_list_subscribers')
      .selectAll()
      .where('subscriber_id', '=', subscriberId)
      .where('email_list_id', '=', listId)
      .executeTakeFirst() as { id: number, uuid: string, status: string } | undefined
    if (row)
      found.push(row)
  }

  return found
}

/**
 * Where an address stands on a list: unsubscribed when any of its rows there
 * is, subscribed when one is, otherwise null. An opt-out under one spelling
 * stands for the person.
 */
export async function listStatusForEmail(email: string, listId: number): Promise<string | null> {
  const subscriberIds = await subscriberIdsForEmail(email)
  if (!subscriberIds.length)
    return null

  const memberships = await listMemberships(subscriberIds, listId)
  if (memberships.some(row => row.status === 'complained'))
    return 'complained'
  if (memberships.some(row => row.status === 'unsubscribed'))
    return 'unsubscribed'
  if (memberships.some(row => row.status === 'bounced'))
    return 'bounced'

  // Respect a global opt-out / suppression on the subscribers row even when no
  // pivot exists yet for this list, so bulk sync never resurrects globally
  // unsubscribed, bounced, or complained contacts.
  if (!memberships.length) {
    for (const subscriberId of subscriberIds) {
      const row = await db
        .selectFrom('subscribers')
        .select(['status'])
        .where('id', '=', subscriberId)
        .executeTakeFirst() as { status?: string } | undefined
      if (row?.status === 'complained' || row?.status === 'unsubscribed' || row?.status === 'bounced')
        return row.status
    }
  }

  return memberships.find(row => row.status === 'subscribed')?.status ?? memberships[0]?.status ?? null
}

/** A stored boolean, which some dialects answer as 1/0 or '1'/'0'. */
function truthy(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true'
}

async function resolveList(listRef: string | number | undefined, publicOnly = false, defaultDoubleOptIn = false): Promise<{ id: number, doubleOptIn: boolean }> {
  if (listRef == null || listRef === '') {
    // Default list — auto-create on first use so dev/staging works
    // out of the box without a "go seed a list first" step. Single opt-in
    // unless the caller asks (the signup action does, from
    // `email.newsletter.doubleOptIn`): nobody chose it for a list that made itself.
    let list = await lists.find('default')
    if (!list)
      list = await lists.create({ name: 'Default', slug: 'default', doubleOptIn: defaultDoubleOptIn })
    return { id: list.id, doubleOptIn: truthy((list as { double_opt_in?: unknown }).double_opt_in) }
  }

  const list = await lists.find(listRef)
  if (!list)
    throw new NewsletterListUnavailableError(listRef, 'missing')

  const row = list as { is_public?: unknown, isPublic?: unknown, double_opt_in?: unknown, doubleOptIn?: unknown }
  if (publicOnly && !truthy(row.is_public ?? row.isPublic))
    throw new NewsletterListUnavailableError(listRef, 'private')

  return { id: list.id, doubleOptIn: truthy(row.double_opt_in ?? row.doubleOptIn) }
}

/**
 * Sign the person behind `subscriberId` back up globally when they had used
 * the legacy unsubscribe link, which marks the `subscribers` row itself.
 * Answers whether it did.
 */
async function reactivateSubscriber(
  subscriberId: number,
  status: 'subscribed' | 'pending' = 'subscribed',
  forceResubscribe = false,
): Promise<{ reactivated: boolean, suppressedStatus: 'bounced' | 'complained' | null }> {
  const row = await db
    .selectFrom('subscribers')
    .select(['status'])
    .where('id', '=', subscriberId)
    .executeTakeFirst() as { status?: string } | undefined

  if ((row?.status === 'bounced' || row?.status === 'complained') && !forceResubscribe)
    return { reactivated: false, suppressedStatus: row.status }

  // Waiting on a confirmation elsewhere, now joining without one: they are
  // subscribed. Not a reactivation, since they never left.
  if (row?.status === 'pending' && status === 'subscribed') {
    await db.updateTable('subscribers').set({ status }).where('id', '=', subscriberId).execute()
    return { reactivated: false, suppressedStatus: null }
  }

  if (row?.status !== 'unsubscribed' && !(forceResubscribe && (row?.status === 'bounced' || row?.status === 'complained')))
    return { reactivated: false, suppressedStatus: null }

  await db
    .updateTable('subscribers')
    .set({ status, unsubscribed_at: null })
    .where('id', '=', subscriberId)
    .execute()
  return { reactivated: true, suppressedStatus: null }
}

/**
 * Put an address on a list (the default list when none is named).
 *
 * One `subscribers` row per person, one `email_list_subscribers` row per
 * list. A person who had opted out, of this list or globally, is signed back
 * up and `reactivated` says so; they keep their original token, so an old
 * unsubscribe link they kept still works. Calling it again for someone
 * already on the list changes nothing and answers `created: false`.
 *
 * A `'bounced'` or `'complained'` address is suppressed and will NOT be
 * re-subscribed unless `{ forceResubscribe: true }` is explicitly passed —
 * instead it returns `{ status: 'bounced' | 'complained', suppressed: true }`.
 *
 * With `confirmation: 'list'` on a list that has `double_opt_in`, a new or
 * returning address is stored `pending` and `pending` is true: campaigns skip
 * it until `confirm(token)`. Asking again while pending changes nothing, so
 * the caller can send the confirmation email again.
 */
export async function subscribe(email: string, options: SubscribeOptions = {}): Promise<SubscribeResult> {
  const address = emailAddress(email)
  if (!address)
    throw new Error('[newsletter] subscribe() requires a valid email address')

  email = address
  const list = await resolveList(options.list, options.publicOnly, options.defaultListDoubleOptIn === true)
  const listId = list.id
  const source = (options.source ?? 'api').slice(0, 100)
  const confirming = options.confirmation === 'list' && list.doubleOptIn
  const joined: 'pending' | 'subscribed' = confirming ? 'pending' : 'subscribed'
  const forceResubscribe = options.forceResubscribe === true

  // Upsert the Subscriber row — `subscribers.email` is unique, so the
  // same address shared across multiple lists points at one row.
  let subscriberIds = await subscriberIdsForEmail(email)

  if (!subscriberIds.length) {
    await db
      .insertInto('subscribers')
      .values({ uuid: crypto.randomUUID(), email, status: joined, source })
      .execute()

    subscriberIds = await subscriberIdsForEmail(email)
  }

  const subscriberId = subscriberIds[0]!
  const { reactivated: globalReactivated, suppressedStatus: globalSuppressed } = await reactivateSubscriber(subscriberId, joined, forceResubscribe)
  let reactivated = globalReactivated

  // Pivot row: one per (subscriber, list)
  const existing = (await listMemberships(subscriberIds, listId))[0]

  const suppressedStatus: 'bounced' | 'complained' | null
    = (existing?.status === 'bounced' || existing?.status === 'complained')
      ? existing.status
      : globalSuppressed

  if (suppressedStatus && !forceResubscribe) {
    return {
      created: false,
      reactivated: false,
      email,
      listId,
      subscriberId,
      pending: false,
      confirms: confirming,
      token: existing?.uuid ?? '',
      status: suppressedStatus,
      suppressed: true,
    }
  }

  if (existing) {
    // Pending, and added again by a caller that does not ask for
    // confirmation (an import, an admin): subscribed now.
    if (existing.status === 'pending' && !confirming) {
      await db
        .updateTable('email_list_subscribers')
        .set({ status: 'subscribed', subscribed_at: sqlDateTime() })
        .where('id', '=', Number(existing.id))
        .execute()
      return {
        created: false,
        reactivated,
        email,
        listId,
        subscriberId,
        pending: false,
        confirms: confirming,
        token: existing.uuid,
        status: 'subscribed',
        suppressed: false,
      }
    }

    if (
      existing.status === 'unsubscribed'
      || (forceResubscribe && (existing.status === 'bounced' || existing.status === 'complained'))
    ) {
      // Returning subscriber (or explicitly force-resubscribed bounce/complaint) —
      // flip them back and keep the original token so an old unsubscribe link still works.
      await db
        .updateTable('email_list_subscribers')
        .set({ status: joined, unsubscribed_at: null, ...(confirming ? {} : { subscribed_at: sqlDateTime() }) })
        .where('id', '=', Number(existing.id))
        .execute()
      reactivated = true
      return {
        created: false,
        reactivated,
        email,
        listId,
        subscriberId,
        pending: confirming,
        confirms: confirming,
        token: existing.uuid,
        status: joined,
        suppressed: false,
      }
    }

    const currentStatus = (existing.status as SubscriptionStatus) || 'subscribed'
    return {
      created: false,
      reactivated,
      email,
      listId,
      subscriberId,
      pending: existing.status === 'pending',
      confirms: confirming,
      token: existing.uuid,
      status: currentStatus,
      suppressed: false,
    }
  }

  const uuid = crypto.randomUUID()
  await db
    .insertInto('email_list_subscribers')
    .values({
      uuid,
      subscriber_id: subscriberId,
      email_list_id: listId,
      status: joined,
      source,
      ...(confirming ? {} : { subscribed_at: sqlDateTime() }),
    })
    .execute()

  return {
    created: true,
    reactivated,
    email,
    listId,
    subscriberId,
    pending: confirming,
    confirms: confirming,
    token: uuid,
    status: joined,
    suppressed: false,
  }
}

const CONFIRMATION_TOKEN_PREFIX = 'doi.'
const DEFAULT_CONFIRMATION_TTL_MS = 24 * 60 * 60 * 1000

function resolveNewsletterSigningSecret(secret?: string): string {
  const key = secret ?? process.env.APP_KEY
  if (!key || typeof key !== 'string' || key.trim() === '')
    throw new Error('[newsletter] Signing secret is required (pass secret or configure APP_KEY)')

  return key
}

function hmacBase64Url(data: string, secret: string): string {
  return createHmac('sha256', secret).update(data).digest('base64url')
}

function safeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.length !== bufB.length)
    return false

  return timingSafeEqual(bufA, bufB)
}

export interface ConfirmationTokenInput {
  /** The `email_list_subscribers.id` or `subscriberId` identifying the membership. */
  subscriptionId: number
  email: string
  listId: number
  /** Expiration timestamp (ms since epoch or Date). Defaults to 24h from now. */
  expiresAt?: number | Date
  /** Convenience TTL in ms (ignored when `expiresAt` is provided). Default 24h. */
  ttlMs?: number
  nowMs?: number
}

export interface ConfirmationTokenPayload {
  subscriptionId: number
  email: string
  listId: number
  expiresAt: number
}

export type VerifyConfirmationTokenResult
  = | { ok: true, payload: ConfirmationTokenPayload }
    | { ok: false, reason: 'invalid' | 'expired' }

/**
 * Create an expiring HMAC-SHA256 double opt-in confirmation token.
 *
 * Distinct from the permanent per-list unsubscribe UUID so confirmation links
 * expire (default 24h TTL) and never leak the permanent unsubscribe token.
 */
export function signConfirmationToken(input: ConfirmationTokenInput, secret?: string): string {
  const normalizedEmail = emailAddress(input.email)
  if (!normalizedEmail)
    throw new Error('[newsletter] signConfirmationToken() requires a valid email address')
  if (!Number.isSafeInteger(input.subscriptionId) || input.subscriptionId <= 0)
    throw new RangeError('[newsletter] subscriptionId must be a positive integer')
  if (!Number.isSafeInteger(input.listId) || input.listId <= 0)
    throw new RangeError('[newsletter] listId must be a positive integer')

  const key = resolveNewsletterSigningSecret(secret)
  const nowMs = input.nowMs ?? Date.now()
  const expiresAt = input.expiresAt instanceof Date
    ? input.expiresAt.getTime()
    : typeof input.expiresAt === 'number'
      ? input.expiresAt
      : nowMs + (input.ttlMs ?? DEFAULT_CONFIRMATION_TTL_MS)

  if (!Number.isFinite(expiresAt) || expiresAt <= 0)
    throw new RangeError('[newsletter] expiresAt must be a valid timestamp')

  const payload: ConfirmationTokenPayload = {
    subscriptionId: input.subscriptionId,
    email: normalizedEmail,
    listId: input.listId,
    expiresAt: Math.floor(expiresAt),
  }
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const signature = hmacBase64Url(`${CONFIRMATION_TOKEN_PREFIX}${encoded}`, key)
  return `${CONFIRMATION_TOKEN_PREFIX}${encoded}.${signature}`
}

/** Verify an expiring HMAC-SHA256 confirmation token issued by `signConfirmationToken()`. */
export function verifyConfirmationToken(
  token: string,
  secret?: string,
  options: { nowMs?: number } = {},
): VerifyConfirmationTokenResult {
  if (typeof token !== 'string' || !token.startsWith(CONFIRMATION_TOKEN_PREFIX))
    return { ok: false, reason: 'invalid' }

  const rest = token.slice(CONFIRMATION_TOKEN_PREFIX.length)
  const dot = rest.indexOf('.')
  if (dot <= 0 || dot === rest.length - 1 || rest.indexOf('.', dot + 1) !== -1)
    return { ok: false, reason: 'invalid' }

  const encoded = rest.slice(0, dot)
  const sig = rest.slice(dot + 1)

  let key: string

  try {
    key = resolveNewsletterSigningSecret(secret)
  }
  catch {
    return { ok: false, reason: 'invalid' }
  }

  const expected = hmacBase64Url(`${CONFIRMATION_TOKEN_PREFIX}${encoded}`, key)
  if (!safeEquals(sig, expected))
    return { ok: false, reason: 'invalid' }

  let parsed: unknown

  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
  }
  catch {
    return { ok: false, reason: 'invalid' }
  }

  const candidate = parsed as Partial<ConfirmationTokenPayload> | null

  if (
    !candidate || typeof candidate !== 'object'
    || typeof candidate.subscriptionId !== 'number'
    || typeof candidate.email !== 'string'
    || typeof candidate.listId !== 'number'
    || typeof candidate.expiresAt !== 'number'
  ) {
    return { ok: false, reason: 'invalid' }
  }

  const nowMs = options.nowMs ?? Date.now()
  if (nowMs > candidate.expiresAt)
    return { ok: false, reason: 'expired' }

  return {
    ok: true,
    payload: {
      subscriptionId: candidate.subscriptionId,
      email: candidate.email,
      listId: candidate.listId,
      expiresAt: candidate.expiresAt,
    },
  }
}

export interface ConfirmationEmailMessage {
  to: string
  subject: string
  html: string
  text: string
  from?: string
  confirmUrl: string
  token: string
}

export interface SendConfirmationEmailOptions {
  /** Base confirmation URL (appends `?token=...` or replaces `{token}`), or builder callback. */
  confirmUrl: string | ((token: string) => string)
  /** HMAC signing secret for the expiring token (falls back to `APP_KEY`). */
  secret?: string
  expiresAt?: number | Date
  ttlMs?: number
  subject?: string
  from?: string
  /** Injectable mail sender for testing or custom transports; defaults to `@stacksjs/email`. */
  send?: (message: ConfirmationEmailMessage) => Promise<unknown> | unknown
}

export interface SendConfirmationEmailResult {
  ok: true
  email: string
  listId: number
  token: string
  confirmUrl: string
}

function buildConfirmationUrl(confirmUrl: string | ((token: string) => string), token: string): string {
  if (typeof confirmUrl === 'function')
    return confirmUrl(token)
  if (confirmUrl.includes('{token}'))
    return confirmUrl.replaceAll('{token}', encodeURIComponent(token))

  const sep = confirmUrl.includes('?') ? '&' : '?'
  return `${confirmUrl}${sep}token=${encodeURIComponent(token)}`
}

/**
 * Issue a fresh expiring double opt-in token and send the confirmation email.
 * Never embeds the permanent per-list unsubscribe UUID in the confirmation link.
 */
export async function sendConfirmationEmail(
  subscription: { subscriptionId?: number, subscriberId?: number, email: string, listId: number },
  options: SendConfirmationEmailOptions,
): Promise<SendConfirmationEmailResult> {
  const email = emailAddress(subscription.email)
  if (!email)
    throw new Error('[newsletter] sendConfirmationEmail() requires a valid email address')

  const subscriptionId = subscription.subscriptionId ?? subscription.subscriberId
  if (!subscriptionId)
    throw new Error('[newsletter] sendConfirmationEmail() requires subscriptionId or subscriberId')

  const token = signConfirmationToken({
    subscriptionId,
    email,
    listId: subscription.listId,
    expiresAt: options.expiresAt,
    ttlMs: options.ttlMs,
  }, options.secret)

  const resolvedUrl = buildConfirmationUrl(options.confirmUrl, token)
  const subject = options.subject ?? 'Please confirm your subscription'
  const text = `Please confirm your subscription by visiting:\n\n${resolvedUrl}\n\nIf you did not request this, you can safely ignore this email.`
  const escapedUrl = resolvedUrl.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const html = `<p>Please confirm your subscription by clicking the link below:</p><p><a href="${escapedUrl}">Confirm subscription</a></p><p>If you did not request this, you can safely ignore this email.</p>`

  const message: ConfirmationEmailMessage = {
    to: email,
    subject,
    html,
    text,
    ...(options.from ? { from: options.from } : {}),
    confirmUrl: resolvedUrl,
    token,
  }

  if (options.send) {
    await options.send(message)
  }
  else {
    const { mail } = await import('@stacksjs/email')
    await mail.send({
      to: message.to,
      subject: message.subject,
      html: message.html,
      text: message.text,
      ...(message.from ? { from: message.from } : {}),
    } as never)
  }

  return {
    ok: true,
    email,
    listId: subscription.listId,
    token,
    confirmUrl: resolvedUrl,
  }
}

/**
 * Complete a double opt-in.
 *
 * Accepts either:
 * - An expiring HMAC confirmation token (`doi.<payload>.<sig>`) from
 *   `signConfirmationToken()` / `sendConfirmationEmail()`, OR
 * - A legacy membership UUID token.
 *
 * A pending membership becomes subscribed (and so does the person, if their own
 * row was waiting too). Confirming twice is harmless and says `alreadyConfirmed`.
 * A token that has since unsubscribed, bounced, complained, or expired is refused.
 */
export interface ConfirmOptions {
  secret?: string
  nowMs?: number
  allowLegacyUuid?: boolean
  /** Request the confirmed membership's unsubscribe link token for the welcome email. */
  includeUnsubscribeToken?: boolean
}

export async function confirm(
  token: string,
  options: ConfirmOptions = {},
): Promise<ConfirmResult> {
  if (!token)
    return { ok: false }

  type Membership = { id: number, uuid: string, status: string, subscriber_id: number, email_list_id: number }
  let pivot: Membership | undefined

  if (token.startsWith(CONFIRMATION_TOKEN_PREFIX)) {
    const verified = verifyConfirmationToken(token, options.secret, { nowMs: options.nowMs })
    if (!verified.ok)
      return verified.reason === 'expired' ? { ok: false, expired: true } : { ok: false }

    const { subscriptionId, email, listId } = verified.payload
    const subscriberIds = await subscriberIdsForEmail(email)
    if (!subscriberIds.length)
      return { ok: false }

    // Look up by pivot id first; fall back to matching subscriberId + listId
    // so callers passing either `email_list_subscribers.id` or `subscriberId` work.
    const byPivotId = await db
      .selectFrom('email_list_subscribers')
      .selectAll()
      .where('id', '=', subscriptionId)
      .where('email_list_id', '=', listId)
      .executeTakeFirst() as Membership | undefined

    if (byPivotId && subscriberIds.includes(Number(byPivotId.subscriber_id))) {
      pivot = byPivotId
    }
    else if (subscriberIds.includes(subscriptionId)) {
      pivot = await db
        .selectFrom('email_list_subscribers')
        .selectAll()
        .where('subscriber_id', '=', subscriptionId)
        .where('email_list_id', '=', listId)
        .executeTakeFirst() as Membership | undefined
    }
  }
  else if (options.allowLegacyUuid === true) {
    pivot = await db
      .selectFrom('email_list_subscribers')
      .selectAll()
      .where('uuid', '=', token)
      .executeTakeFirst() as Membership | undefined
  }
  else {
    return { ok: false }
  }

  if (!pivot || pivot.status === 'unsubscribed' || pivot.status === 'bounced' || pivot.status === 'complained')
    return { ok: false }

  const { id, uuid, subscriber_id: subscriberId, email_list_id: listId } = pivot
  return await db.transaction(async (tx) => {
    const person = await tx
      .selectFrom('subscribers')
      .select(['email', 'status'])
      .where('id', '=', Number(subscriberId))
      .executeTakeFirst() as { email: string, status: string } | undefined

    if (!person || !['pending', 'subscribed'].includes(person.status))
      return { ok: false }

    // Only the request that changes pending to subscribed sends a welcome.
    // A concurrent unsubscribe, bounce or complaint must win over this link.
    const changed = await tx
      .updateTable('email_list_subscribers')
      .set({ status: 'subscribed', subscribed_at: sqlDateTime() })
      .where('id', '=', Number(id))
      .where('status', '=', 'pending')
      .executeTakeFirst()

    if (!mutationCount(changed)) {
      const current = await tx.selectFrom('email_list_subscribers')
        .select(['status'])
        .where('id', '=', Number(id))
        .executeTakeFirst() as { status: string } | undefined
      if (current?.status !== 'subscribed')
        return { ok: false }

      return { ok: true, alreadyConfirmed: true, email: person.email, listId }
    }

    if (person.status === 'pending') {
      await tx
        .updateTable('subscribers')
        .set({ status: 'subscribed' })
        .where('id', '=', Number(subscriberId))
        .where('status', '=', 'pending')
        .execute()
    }

    return {
      ok: true,
      email: person.email,
      listId,
      ...(options.includeUnsubscribeToken ? { unsubscribeToken: uuid } : {}),
    }
  }, sqliteWriteOptions())
}

export async function unsubscribe(token: string): Promise<UnsubscribeResult> {
  if (!token)
    return { ok: false }

  const pivot = await db
    .selectFrom('email_list_subscribers')
    .selectAll()
    .where('uuid', '=', token)
    .executeTakeFirst() as { id: number, status: string, subscriber_id: number, email_list_id: number } | undefined

  if (!pivot)
    return { ok: false }

  const subscriberEmail = async (): Promise<string | undefined> => {
    const row = await db
      .selectFrom('subscribers')
      .select(['email'])
      .where('id', '=', Number(pivot.subscriber_id))
      .executeTakeFirst() as { email: string } | undefined
    return row?.email
  }

  if (pivot.status === 'unsubscribed' || pivot.status === 'bounced' || pivot.status === 'complained') {
    return {
      ok: true,
      alreadyUnsubscribed: true,
      email: await subscriberEmail(),
      listId: pivot.email_list_id,
    }
  }

  await db
    .updateTable('email_list_subscribers')
    .set({ status: 'unsubscribed', unsubscribed_at: sqlDateTime() })
    .where('id', '=', Number(pivot.id))
    .where('status', 'in', ['subscribed', 'pending'])
    .execute()

  return {
    ok: true,
    email: await subscriberEmail(),
    listId: pivot.email_list_id,
  }
}

const BULK_UNSUB_CHUNK_SIZE = 200

/** Bulk unsubscribe by email — used by bounce/complaint handlers. */
export async function unsubscribeAll(email: string): Promise<number> {
  const subscriberIds = await subscriberIdsForEmail(email)
  if (subscriberIds.length === 0)
    return 0

  const now = sqlDateTime()
  let unsubscribedCount = 0

  await db.transaction(async (tx) => {
    for (let start = 0; start < subscriberIds.length; start += BULK_UNSUB_CHUNK_SIZE) {
      const chunk = subscriberIds.slice(start, start + BULK_UNSUB_CHUNK_SIZE)
      const res = await tx
        .updateTable('email_list_subscribers')
        .set({ status: 'unsubscribed', unsubscribed_at: now })
        .where('subscriber_id', 'in', chunk)
        .where('status', 'in', ['subscribed', 'pending'])
        .executeTakeFirst()
      unsubscribedCount += mutationCount(res)

      await tx
        .updateTable('subscribers')
        .set({ status: 'unsubscribed', updated_at: now } as never)
        .where('id', 'in', chunk)
        .where('status', 'in', ['subscribed', 'pending'])
        .execute()
    }
  }, sqliteWriteOptions())

  return unsubscribedCount
}
