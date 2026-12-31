import type Stripe from 'stripe'
import { db } from '@stacksjs/database/runtime'
import { log } from '@stacksjs/logging'
import { formatDate, isUniqueViolation } from '@stacksjs/orm'
import { subscriptionPeriodEnd } from '../driver/stripe'
import { stripe } from '../drivers/stripe'
import { invalidateEntitlements } from '../entitlements'
import { serializeById } from './serialize'

/**
 * Keeping the `subscriptions` table in step with Stripe.
 *
 * A subscription started through Checkout, changed or cancelled in the
 * customer portal, renewed, or moved to `past_due` by a failed payment is news
 * that only reaches the app as a webhook. `syncStripeSubscription` writes what
 * Stripe holds now to the row with that `provider_id`, creating it when there
 * is none. It reads the subscription from Stripe rather than trusting the
 * event, so events arriving late or out of order cannot move a row backwards:
 * every sync writes the latest state.
 *
 * Who the row belongs to:
 * - `user_id`: the user whose `stripe_id` is the subscription's customer (the
 *   payer), or the subscription's `metadata.user_id`.
 * - `owner_type` / `owner_id`: what it entitles when that is not the payer (a
 *   team): `metadata.owner_type` / `metadata.owner_id`, which a checkout with
 *   `owner` sets.
 * - `plan`: the lookup key of its licensed (not metered) price: the pricing
 *   key `config/saas.ts` plans are found by.
 *
 * `handleWebhookEvent` runs it for subscription, checkout and invoice events
 * unless `config.saas.syncSubscriptions` is `false`; `reconcileStripeSubscriptions`
 * repairs whatever a missed delivery left stale.
 */

/** Statuses after which Stripe never changes a subscription again. */
export const FINAL_SUBSCRIPTION_STATUSES = ['canceled', 'incomplete_expired'] as const

export interface SyncedSubscription {
  /** The local row id. */
  id: number
  providerId: string
  status: string
  plan: string | null
  owner: { type: string, id: string } | null
  userId: number | null
  /** When access ends: a cancellation at period end, or the end of a cancelled subscription. */
  endsAt: Date | null
  /** The row was created by this sync. */
  created: boolean
  /** What the row held before, when it existed. */
  previous: { status: string, plan: string | null, endsAt: Date | null } | null
  /** Whether status, plan or end changed. */
  changed: boolean
}

export type SubscriptionSyncedHandler = (synced: SyncedSubscription, subscription: Stripe.Subscription) => Promise<void> | void

const syncedHandlers: SubscriptionSyncedHandler[] = []

/**
 * Run `handler` after every sync that created or changed a row: to email a
 * customer, emit an app event, or clear a cache of your own. A handler that
 * throws fails the webhook delivery, so Stripe retries it.
 */
export function onSubscriptionSynced(handler: SubscriptionSyncedHandler): () => void {
  syncedHandlers.push(handler)
  return () => {
    const at = syncedHandlers.indexOf(handler)
    if (at >= 0)
      syncedHandlers.splice(at, 1)
  }
}

type Row = Record<string, unknown> & { id: number, provider_status?: string, plan?: string | null, ends_at?: unknown, owner_type?: string | null, owner_id?: string | null, user_id?: number | null, type?: string }

function toDate(value: unknown): Date | null {
  if (value === null || value === undefined || value === '')
    return null

  const text = String(value)
  const date = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(text) ? `${text.replace(' ', 'T')}Z` : text)
  return Number.isNaN(date.getTime()) ? null : date
}

const fromSeconds = (seconds: number | null | undefined): Date | null => typeof seconds === 'number' ? new Date(seconds * 1000) : null

/** The licensed item: what the customer subscribed to, as opposed to metered usage prices on the same subscription. */
export function licensedItem(subscription: Stripe.Subscription): Stripe.SubscriptionItem | undefined {
  const items = subscription.items?.data ?? []
  return items.find(item => item.price?.recurring?.usage_type !== 'metered') ?? items[0]
}

/** When the subscription's access ends, if it is set to: cancelled at period end, at a date, or already ended. */
export function subscriptionEndsAt(subscription: Stripe.Subscription): Date | null {
  if (subscription.ended_at)
    return fromSeconds(subscription.ended_at)
  if (subscription.cancel_at)
    return fromSeconds(subscription.cancel_at)
  if (subscription.cancel_at_period_end)
    return fromSeconds(subscriptionPeriodEnd(subscription))

  return null
}

function customerOf(subscription: Stripe.Subscription): string | null {
  const customer = subscription.customer
  if (typeof customer === 'string')
    return customer

  return customer?.id ?? null
}

interface SubscriptionSyncQueryLike {
  where: (col: string, op: string, val: unknown) => SubscriptionSyncQueryLike
  whereIn: (col: string, vals: readonly unknown[]) => SubscriptionSyncQueryLike
  whereNotIn: (col: string, vals: readonly unknown[]) => SubscriptionSyncQueryLike
  select: (cols: string[]) => SubscriptionSyncQueryLike
  selectAll: () => SubscriptionSyncQueryLike
  values: (row: Record<string, unknown>) => SubscriptionSyncQueryLike
  set: (row: Record<string, unknown>) => SubscriptionSyncQueryLike
  execute: () => Promise<unknown[]>
  executeTakeFirst: () => Promise<unknown>
}

interface SubscriptionSyncDbLike {
  selectFrom: (table: string) => SubscriptionSyncQueryLike
  insertInto: (table: string) => SubscriptionSyncQueryLike
  updateTable: (table: string) => SubscriptionSyncQueryLike
}

function syncDb(): SubscriptionSyncDbLike {
  return db as unknown as SubscriptionSyncDbLike
}

async function userIdFor(subscription: Stripe.Subscription): Promise<number | null> {
  const customer = customerOf(subscription)

  if (customer) {
    const user = await syncDb().selectFrom('users').where('stripe_id', '=', customer).select(['id']).executeTakeFirst() as { id: number } | undefined
    if (user)
      return Number(user.id)
  }

  const fromMetadata = Number(subscription.metadata?.user_id)
  return Number.isSafeInteger(fromMetadata) && fromMetadata > 0 ? fromMetadata : null
}

// Serialize retrieval and persistence for one provider id in this process.
// Run app callbacks outside the queue: a callback may itself initiate a sync.
const serializeSync = serializeById()

/**
 * Write what Stripe holds for a subscription to its row, creating the row when
 * there is none. Pass an id, or a subscription you already fetched with
 * `refetch: false`. Returns `null` for a subscription no user of this app pays
 * for and no owner was named for: nothing to attach it to.
 */
export async function syncStripeSubscription(input: string | Stripe.Subscription, options: { refetch?: boolean } = {}): Promise<SyncedSubscription | null> {
  const id = typeof input === 'string' ? input : input.id
  const result = await serializeSync(id, () => persistSubscription(id, input, options.refetch))
  if (!result)
    return null

  const { synced, subscription } = result

  if (synced.changed) {
    for (const handler of [...syncedHandlers])
      await handler(synced, subscription)
  }

  return synced
}

async function persistSubscription(id: string, input: string | Stripe.Subscription, refetch?: boolean): Promise<{ synced: SyncedSubscription, subscription: Stripe.Subscription } | null> {
  const subscription = typeof input === 'string' || refetch !== false
    ? await stripe.subscriptions.retrieve(id)
    : input

  let existing = await syncDb().selectFrom('subscriptions').where('provider_id', '=', id).selectAll().executeTakeFirst() as Row | undefined
  const metadata = subscription.metadata ?? {}
  const item = licensedItem(subscription)
  const plan = item?.price?.lookup_key ?? (existing?.plan ?? null) ?? item?.price?.id ?? null
  const ownerType = metadata.owner_type ? String(metadata.owner_type).toLowerCase() : (existing?.owner_type ?? null)
  const ownerId = metadata.owner_id ? String(metadata.owner_id) : (existing?.owner_id ?? null)
  const userId = existing?.user_id ? Number(existing.user_id) : await userIdFor(subscription)
  const endsAt = subscriptionEndsAt(subscription)

  if (!existing && userId === null && !(ownerType && ownerId)) {
    log.warn(`[payments/subscriptions] ${id} belongs to no user of this app and names no owner; not stored`)
    return null
  }

  const values: Record<string, unknown> = {
    provider_status: subscription.status,
    plan,
    provider_price_id: item?.price?.id ?? null,
    unit_price: Number(item?.price?.unit_amount ?? 0),
    quantity: item?.quantity ?? 1,
    trial_ends_at: subscription.trial_end ? formatDate(new Date(subscription.trial_end * 1000)) : null,
    ends_at: endsAt ? formatDate(endsAt) : null,
    owner_type: ownerType,
    owner_id: ownerId,
    ...(userId !== null ? { user_id: userId } : {}),
  }

  let rowId: number
  let created = false

  if (existing) {
    await syncDb().updateTable('subscriptions').set(values).where('id', '=', existing.id).execute()
    rowId = Number(existing.id)
  }
  else {
    try {
      const inserted = await syncDb().insertInto('subscriptions').values({
        ...values,
        type: metadata.type ? String(metadata.type) : 'default',
        provider_id: id,
        provider_type: 'stripe',
      }).executeTakeFirst() as { insertId?: unknown } | undefined
      rowId = Number(inserted?.insertId)
      created = true

      if (!Number.isFinite(rowId) || rowId <= 0) {
        const row = await syncDb().selectFrom('subscriptions').where('provider_id', '=', id).select(['id']).executeTakeFirst() as { id: number }
        rowId = Number(row.id)
      }
    }
    catch (error) {
      // Another process created the row. Compare against it before notifying handlers.
      if (!isUniqueViolation(error))
        throw error

      existing = await syncDb().selectFrom('subscriptions').where('provider_id', '=', id).selectAll().executeTakeFirst() as Row | undefined
      if (!existing)
        throw error

      await syncDb().updateTable('subscriptions').set(values).where('id', '=', existing.id).execute()
      rowId = Number(existing.id)
    }
  }

  const previous = existing
    ? { status: String(existing.provider_status ?? ''), plan: (existing.plan as string | null) ?? null, endsAt: toDate(existing.ends_at) }
    : null
  const changed = !previous
    || previous.status !== subscription.status
    || previous.plan !== plan
    || (previous.endsAt?.getTime() ?? null) !== (endsAt ? Math.floor(endsAt.getTime() / 1000) * 1000 : null)

  if (existing?.owner_type && existing.owner_id && (existing.owner_type !== ownerType || existing.owner_id !== ownerId))
    invalidateEntitlements({ type: existing.owner_type, id: existing.owner_id })
  if (ownerType && ownerId)
    invalidateEntitlements({ type: ownerType, id: ownerId })
  if (userId !== null)
    invalidateEntitlements({ type: 'user', id: userId })

  const synced: SyncedSubscription = {
    id: rowId,
    providerId: id,
    status: subscription.status,
    plan,
    owner: ownerType && ownerId ? { type: ownerType, id: ownerId } : null,
    userId,
    endsAt,
    created,
    previous,
    changed,
  }
  return { synced, subscription }
}

interface StripeSubscriptionEventObject {
  id?: unknown
  mode?: unknown
  subscription?: string | { id?: string | null } | null
  parent?: { subscription_details?: { subscription?: string | { id?: string | null } | null } }
}

/** The subscription a webhook event is about, if any. */
export function subscriptionIdOfEvent(event: Stripe.Event): string | null {
  const object = event.data?.object as unknown as StripeSubscriptionEventObject | undefined
  if (!object)
    return null
  if (event.type.startsWith('customer.subscription.'))
    return typeof object.id === 'string' ? object.id : null

  if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
    if (object.mode !== 'subscription')
      return null

    return typeof object.subscription === 'string' ? object.subscription : object.subscription?.id ?? null
  }

  if (event.type.startsWith('invoice.')) {
    // `invoice.subscription` until API 2025-03-31; `parent.subscription_details.subscription` since.
    const direct = object.subscription
    const nested = object.parent?.subscription_details?.subscription
    const value = direct ?? nested
    return typeof value === 'string' ? value : value?.id ?? null
  }

  return null
}

/** The event types a subscription's row is synced on. */
export const SUBSCRIPTION_SYNC_EVENTS: readonly string[] = [
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'customer.subscription.paused',
  'customer.subscription.resumed',
  'customer.subscription.pending_update_applied',
  'customer.subscription.pending_update_expired',
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'invoice.paid',
  'invoice.payment_failed',
  'invoice.payment_action_required',
]

export interface ReconcileResult {
  checked: number
  /** Rows created or changed: each was stale. */
  repaired: SyncedSubscription[]
  failed: Array<{ providerId: string, error: string }>
}

/**
 * Compare every live Stripe subscription row with Stripe, and pick up
 * subscriptions created at Stripe in the last `sinceDays` that have no row:
 * the repair for webhooks that never arrived. Schedule it daily.
 */
export async function reconcileStripeSubscriptions(options: { sinceDays?: number } = {}): Promise<ReconcileResult> {
  const rows = await syncDb().selectFrom('subscriptions')
    .where('provider_type', '=', 'stripe')
    .whereNotIn('provider_status', [...FINAL_SUBSCRIPTION_STATUSES])
    .select(['provider_id'])
    .execute() as Array<{ provider_id: string }>
  const seen = new Set<string>()
  const result: ReconcileResult = { checked: 0, repaired: [], failed: [] }

  const sync = async (input: string | Stripe.Subscription): Promise<void> => {
    const id = typeof input === 'string' ? input : input.id
    if (seen.has(id))
      return

    seen.add(id)
    result.checked++

    try {
      const synced = await syncStripeSubscription(input, { refetch: typeof input === 'string' })
      if (synced?.changed)
        result.repaired.push(synced)
    }
    catch (error) {
      result.failed.push({ providerId: id, error: error instanceof Error ? error.message : String(error) })
    }
  }

  for (const row of rows)
    await sync(String(row.provider_id))

  const since = Math.floor(Date.now() / 1000) - (options.sinceDays ?? 3) * 86_400
  const pending: Stripe.Subscription[] = []
  const flushPending = async (): Promise<void> => {
    if (pending.length === 0) return

    const batch = pending.splice(0, pending.length)
    const ids = batch.map(sub => sub.id)
    const knownRows = await syncDb()
      .selectFrom('subscriptions')
      .whereIn('provider_id', ids)
      .select(['provider_id'])
      .execute() as Array<{ provider_id: string }>
    const knownIds = new Set(knownRows.map(r => String(r.provider_id)))

    for (const sub of batch) {
      if (!knownIds.has(sub.id))
        await sync(sub)
    }
  }

  for await (const subscription of stripe.subscriptions.list({ status: 'all', created: { gte: since }, limit: 100 })) {
    if (!seen.has(subscription.id)) {
      pending.push(subscription)
      if (pending.length >= 100)
        await flushPending()
    }
  }

  await flushPending()
  return result
}
