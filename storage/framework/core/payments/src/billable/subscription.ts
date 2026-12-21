import type { UserModel } from '@stacksjs/orm'
import type Stripe from 'stripe'
import { config } from '@stacksjs/config'
import { db } from '@stacksjs/database/runtime'
import { HttpError } from '@stacksjs/error-handling'
import { formatDate, isUniqueViolation } from '@stacksjs/orm'

type SubscriptionsTable = Record<string, unknown>

import { stripe } from '../drivers/stripe'
import { manageCustomer } from './customer'
import { managePrice } from './price'
import { subscriptionPeriodEnd } from '../driver/stripe'
import { billableKeyParts, freshIdempotencyKey, stacksIdempotencyKey } from '../idempotency'
import { invalidateEntitlements } from '../entitlements'
import {
  addPrice,
  applyCoupon,
  applyPromotionCode,
  decrementQuantity,
  incrementAndInvoice,
  incrementQuantity,
  removeCoupon,
  removePrice,
  swapPrices,
  updateQuantity,
} from './seats'
import { syncStripeSubscription } from './subscription-sync'
import { endTrial, extendTrial } from './trials'

export interface SubscriptionManager {
  /**
   * Subscribe `user` (who pays) to the price `lookupKey`. `options.owner` is
   * what the subscription entitles when that is not the user: a team, a
   * project (stacksjs/stacks#3561).
   */
  create: (user: UserModel, type: string, lookupKey: string, params: Partial<Stripe.SubscriptionCreateParams>, options?: { owner?: { type: string, id: string | number } }) => Promise<Stripe.Response<Stripe.Subscription>>
  update: (user: UserModel, type: string, lookupKey: string, params: Partial<Stripe.SubscriptionUpdateParams>) => Promise<Stripe.Response<Stripe.Subscription>>
  /**
   * Cancel params, not create params. The interface said
   * `SubscriptionCreateParams` while the implementation below declares
   * `SubscriptionCancelParams` - so `cancelSubscription` had to cast its
   * perfectly valid `{ prorate, invoice_now }` through `as any` to get past
   * the mismatch.
   */
  cancel: (subscriptionId: string, params?: Partial<Stripe.SubscriptionCancelParams>) => Promise<Stripe.Response<Stripe.Subscription>>
  /**
   * Stop renewing: the customer keeps what they paid for until the period
   * ends, then Stripe cancels it. The stored row stays `active` - it still
   * entitles - and records when access ends in `ends_at`.
   */
  cancelAtPeriodEnd: (subscriptionId: string) => Promise<Stripe.Response<Stripe.Subscription>>
  /**
   * Undo `cancelAtPeriodEnd` before the period ends: Stripe renews the
   * subscription again, and the stored row's `ends_at` is cleared.
   */
  resume: (subscriptionId: string) => Promise<Stripe.Response<Stripe.Subscription>>
  retrieve: (user: UserModel, subscriptionId: string) => Promise<Stripe.Response<Stripe.Subscription>>
  isValid: (user: UserModel, type: string) => Promise<boolean>
  isIncomplete: (user: UserModel, type: string) => Promise<boolean>
  incrementQuantity: typeof incrementQuantity
  decrementQuantity: typeof decrementQuantity
  updateQuantity: typeof updateQuantity
  incrementAndInvoice: typeof incrementAndInvoice
  applyCoupon: typeof applyCoupon
  applyPromotionCode: typeof applyPromotionCode
  removeCoupon: typeof removeCoupon
  addPrice: typeof addPrice
  removePrice: typeof removePrice
  swapPrices: typeof swapPrices
  extendTrial: typeof extendTrial
  endTrial: typeof endTrial
}

/**
 * The provider statuses that mean the customer currently has what they paid for.
 *
 * Kept as one list because `isValid` is the question every entitlement check
 * ultimately asks, and the answer has to be the same everywhere it is asked.
 */
export const ENTITLING_STATUSES = ['active', 'trialing'] as const

/**
 * `ENTITLING_STATUSES`, plus `past_due` when `config/saas.ts` sets
 * `pastDueEntitles`: a renewal payment failed and the provider is still
 * retrying it. The provider ends that grace itself, by moving the
 * subscription to `canceled` or `unpaid` once its retries run out.
 */
export function entitlingStatuses(): readonly string[] {
  const saas = (config as { saas?: { pastDueEntitles?: boolean } }).saas
  return saas?.pastDueEntitles ? [...ENTITLING_STATUSES, 'past_due'] : ENTITLING_STATUSES
}

/** Statuses meaning payment was started but never completed. */
export const INCOMPLETE_STATUSES = ['incomplete'] as const

/**
 * What a new subscription is created with expanded: the first invoice's
 * confirmation secret, which the browser confirms an incomplete subscription's
 * first payment with.
 *
 * It expanded `latest_invoice.payment_intent`, which Stripe removed from the
 * Invoice in API 2025-03-31.basil. On the API version the installed SDK pins,
 * Stripe refuses to expand a field that does not exist, so creating any
 * subscription failed.
 */
export const SUBSCRIPTION_CREATE_EXPAND = ['latest_invoice.confirmation_secret'] as const

/**
 * A Stripe timestamp (Unix seconds) as a database timestamp. These columns
 * are timestamps, and were written the raw seconds as text (`"1790000000"`),
 * which nothing reading them as dates could use.
 */
export function stripeTimestamp(seconds: number | null | undefined): string | undefined {
  return typeof seconds === 'number' ? formatDate(new Date(seconds * 1000)) : undefined
}

export const manageSubscription: SubscriptionManager = (() => {
  async function create(
    user: UserModel,
    type: string,
    lookupKey: string,
    params: Partial<Stripe.SubscriptionCreateParams>,
    options: { owner?: { type: string, id: string | number } } = {},
  ): Promise<Stripe.Response<Stripe.Subscription>> {
    const price = await managePrice.retrieveByLookupKey(lookupKey)

    if (!price) {
      throw new Error('Price does not exist in Stripe')
    }

    const subscriptionItems = [
      {
        price: price.id,
        quantity: 1,
      },
    ]

    const customerId = await manageCustomer.createOrGetStripeUser(user, {}).then((customer) => {
      if (!customer || !customer.id) {
        throw new Error('Customer does not exist in Stripe')
      }
      return customer.id
    })

    const defaultParams: Stripe.SubscriptionCreateParams = {
      customer: customerId,
      payment_behavior: 'allow_incomplete', // or omit this line entirely
      expand: [...SUBSCRIPTION_CREATE_EXPAND],
      items: subscriptionItems,
    }

    const mergedParams = { ...defaultParams, ...params }

    // Fresh key per create invocation (unless caller supplies one): a deterministic
    // key per (user, type, lookupKey) prevented cancel-and-resubscribe within 24h
    // because Stripe replayed the canceled subscription.
    const subscription = await stripe.subscriptions.create(mergedParams, {
      idempotencyKey: freshIdempotencyKey('subscription.create', ...billableKeyParts(user), type, lookupKey),
    })

    await storeSubscription(user, type, lookupKey, subscription, options.owner)

    return subscription
  }

  async function update(
    user: UserModel,
    type: string,
    lookupKey: string,
    params: Partial<Stripe.SubscriptionUpdateParams> = {},
  ): Promise<Stripe.Response<Stripe.Subscription>> {
    const newPrice = await managePrice.retrieveByLookupKey(lookupKey)

    const activeSubscription = await (user as unknown as { activeSubscription: () => Promise<{ subscription?: { provider_id?: string, id?: number } } | undefined> })?.activeSubscription()

    if (!newPrice)
      throw new Error('New price does not exist in Stripe')

    if (!activeSubscription)
      throw new Error('No active subscription for user!')

    const subscriptionId = activeSubscription.subscription?.provider_id
    if (!subscriptionId) {
      throw new Error('Active subscription has no provider ID')
    }

    const subscription = await stripe.subscriptions.retrieve(subscriptionId)

    if (!subscription) {
      throw new Error('Subscription does not exist in Stripe')
    }

    const subscriptionItemId = subscription.items.data[0]?.id

    if (!subscriptionItemId) {
      throw new Error('No subscription items found in the subscription')
    }

    // Update via the parent subscription so we can pass proration_behavior.
    // Without create_prorations, switching mid-cycle either (a) charges
    // the full new price immediately while still inside the previous
    // billing period, or (b) bills the new price at the next renewal
    // with no credit for the partial month — both of which surprise
    // customers and trigger chargebacks. create_prorations is the
    // Stripe-recommended default for plan-switch flows.
    const existingQuantity = subscription.items.data[0]?.quantity
    await stripe.subscriptions.update(subscriptionId, {
      proration_behavior: 'create_prorations',
      ...params,
      items: params.items ?? [{
        id: subscriptionItemId,
        price: newPrice.id,
        ...(existingQuantity !== undefined ? { quantity: existingQuantity } : {}),
      }],
    }, {
      // Fresh key per swap attempt so toggling Basic -> Pro -> Basic within 24h
      // is never rejected or replayed as a stale idempotency collision.
      idempotencyKey: freshIdempotencyKey('subscription.update', subscriptionId, newPrice.id),
    })

    const updatedSubscription = await stripe.subscriptions.retrieve(subscriptionId)

    if (!activeSubscription.subscription?.id) {
      throw new Error('Active subscription has no database ID')
    }

    await updateSubscription(activeSubscription.subscription.id, type, lookupKey, updatedSubscription)

    return updatedSubscription
  }

  async function cancel(
    subscriptionId: string,
    params?: Partial<Stripe.SubscriptionCancelParams>,
  ): Promise<Stripe.Response<Stripe.Subscription>> {
    const subscription = await stripe.subscriptions.retrieve(subscriptionId)

    if (!subscription) {
      throw new Error('Subscription does not exist or does not belong to the user')
    }

    const updatedSubscription = await stripe.subscriptions.cancel(subscriptionId, params, {
      // Cancel is naturally idempotent on Stripe's side (a second
      // cancel of an already-canceled sub is a no-op), but the key
      // still pairs the retry to the original response shape for
      // downstream consumers that diff against it.
      idempotencyKey: stacksIdempotencyKey('subscription.cancel', subscriptionId),
    })

    await storeChange(updatedSubscription, () => updateStoredSubscription(subscriptionId))

    return updatedSubscription
  }

  /**
   * Store a change this app made at Stripe the way a webhook stores one:
   * through `syncStripeSubscription`, so the row is written from Stripe's answer
   * and every `onSubscriptionSynced` handler hears it. Written to the row
   * directly instead, the change reached no handler, and Stripe's own webhook
   * for it then found the row already up to date and reported nothing: an app
   * never heard of a cancellation its own user made. `fallback` writes the row
   * as before for a subscription the sync cannot attach to anyone.
   */
  async function storeChange(subscription: Stripe.Subscription, fallback: () => Promise<void>): Promise<void> {
    const synced = await syncStripeSubscription(subscription, { refetch: false })
    if (!synced)
      await fallback()
    invalidateEntitlements()
  }

  async function cancelAtPeriodEnd(subscriptionId: string): Promise<Stripe.Response<Stripe.Subscription>> {
    // A key per attempt, not per subscription. Setting the flag is safe to
    // repeat, but a fixed key made Stripe replay its first answer for 24 hours:
    // cancel, resume, cancel again within a day, and the second cancel never
    // reached Stripe, so the subscription kept renewing.
    const subscription = await stripe.subscriptions.update(subscriptionId, { cancel_at_period_end: true }, {
      idempotencyKey: freshIdempotencyKey('subscription.cancel_at_period_end', subscriptionId),
    })

    await storeChange(subscription, async () => {
      const endsAt = stripeTimestamp(subscriptionPeriodEnd(subscription))
      if (endsAt)
        await db.updateTable('subscriptions').set({ ends_at: endsAt }).where('provider_id', '=', subscriptionId).executeTakeFirst()
    })

    return subscription
  }

  async function resume(subscriptionId: string): Promise<Stripe.Response<Stripe.Subscription>> {
    const subscription = await stripe.subscriptions.update(subscriptionId, { cancel_at_period_end: false }, {
      idempotencyKey: freshIdempotencyKey('subscription.resume', subscriptionId),
    })

    await storeChange(subscription, async () => {
      await db.updateTable('subscriptions').set({ ends_at: null }).where('provider_id', '=', subscriptionId).executeTakeFirst()
    })

    return subscription
  }

  async function retrieve(user: UserModel, subscriptionId: string): Promise<Stripe.Response<Stripe.Subscription>> {
    if (!manageCustomer.hasStripeId(user)) {
      throw new Error('Customer does not exist in Stripe')
    }

    const subscription = await stripe.subscriptions.retrieve(subscriptionId)
    const customerId = typeof subscription.customer === 'string'
      ? subscription.customer
      : subscription.customer?.id

    if (customerId !== user.stripe_id) {
      throw new Error('Subscription does not belong to this customer')
    }

    return subscription
  }

  async function updateStoredSubscription(subscriptionId: string): Promise<void> {
    await db.updateTable('subscriptions').set({ provider_status: 'canceled' }).where('provider_id', '=', subscriptionId).executeTakeFirst()
    invalidateEntitlements()
  }

  function isActive(subscription: SubscriptionsTable): boolean {
    return (subscription as Record<string, unknown>).provider_status === 'active'
  }

  function isTrial(subscription: SubscriptionsTable): boolean {
    return (subscription as Record<string, unknown>).provider_status === 'trialing'
  }

  /**
   * Does this user hold a subscription of `type` in any of `statuses`?
   *
   * Asked of the database rather than answered in memory, because a user can
   * legitimately have several rows for one `type`. The webhook path upserts on
   * `provider_id`, and Stripe issues a new id per subscription, so a cancelled
   * row stays behind with `provider_status: 'canceled'` and resubscribing adds
   * another. Fetching one row with `executeTakeFirst()` and no `ORDER BY` then
   * inspects whichever row the planner happened to return, and told a paying
   * customer they were not paying (stacksjs/stacks#2361).
   *
   * There is no ordering to fall back on either: `Subscription` carries no
   * `useTimestamps`, so there is no `created_at` and `id` is the only proxy for
   * recency. Matching on status avoids needing one, and stays correct however
   * many historical rows accumulate.
   */
  async function hasSubscriptionInStatus(user: UserModel, type: string, statuses: readonly string[]): Promise<boolean> {
    const match = await db
      .selectFrom('subscriptions')
      .where('user_id', '=', user.id)
      .where('type', '=', type)
      .whereIn('provider_status', [...statuses])
      .select(['id'])
      .limit(1)
      .executeTakeFirst()

    return Boolean(match)
  }

  async function isIncomplete(user: UserModel, type: string): Promise<boolean> {
    return await hasSubscriptionInStatus(user, type, INCOMPLETE_STATUSES)
  }

  async function isValid(user: UserModel, type: string): Promise<boolean> {
    return await hasSubscriptionInStatus(user, type, entitlingStatuses())
  }

  async function storeSubscription(user: UserModel, type: string, lookupKey: string, options: Stripe.Subscription, owner?: { type: string, id: string | number }): Promise<SubscriptionsTable | undefined> {
    const firstItem = options.items.data[0]
    if (!firstItem)
      throw new Error('Stripe subscription contains no line items - cannot store subscription')

    const data = removeNullValues({
      user_id: user.id,
      type,
      // The pricing key: what entitlements read the plan from.
      plan: lookupKey,
      owner_type: owner ? owner.type.toLowerCase() : undefined,
      owner_id: owner ? String(owner.id) : undefined,
      unit_price: Number(firstItem.price.unit_amount),
      provider_id: options.id,
      provider_status: options.status,
      provider_price_id: firstItem.price.id,
      quantity: firstItem.quantity,
      trial_ends_at: stripeTimestamp(options.trial_end),
      ends_at: stripeTimestamp(subscriptionPeriodEnd(options)),
      provider_type: 'stripe',
      last_used_at: stripeTimestamp(subscriptionPeriodEnd(options)),
    })

    // A duplicate provider_id (e.g. a retried Stripe webhook delivery) hits
    // the subscriptions.provider_id unique index — surface it as a 409 rather
    // than a raw 500 (#1957). 409 is the conservative mapping; idempotent
    // return-existing semantics are deferred as a product call.
    let insertedRow: Record<string, unknown> | undefined
    try {
      const insertBuilder = db.insertInto('subscriptions').values(data) as unknown as {
        returningAll?: () => { executeTakeFirst: () => Promise<Record<string, unknown> | undefined> }
        executeTakeFirst: () => Promise<{ insertId?: unknown, id?: unknown } | undefined>
      }
      if (typeof insertBuilder.returningAll === 'function') {
        insertedRow = await insertBuilder.returningAll().executeTakeFirst()
      }
      else {
        const res = await insertBuilder.executeTakeFirst()
        if (!res)
          throw new Error('Failed to insert subscription record')
        const insertedId = res.insertId ?? res.id
        if (insertedId !== undefined && insertedId !== null && Number.isFinite(Number(insertedId))) {
          insertedRow = await db.selectFrom('subscriptions').where('id', '=', Number(insertedId)).selectAll().executeTakeFirst() as Record<string, unknown> | undefined
        }
      }
    }
    catch (error) {
      if (isUniqueViolation(error))
        throw new HttpError(409, 'A subscription with this provider ID already exists')
      throw error
    }
    invalidateEntitlements()

    const subscriptionModel = insertedRow
      ?? await db.selectFrom('subscriptions').where('provider_id', '=', options.id).selectAll().executeTakeFirst()

    if (!subscriptionModel)
      throw new Error('Failed to insert subscription record')

    return subscriptionModel as unknown as SubscriptionsTable | undefined
  }

  async function updateSubscription(activeSubId: number, type: string, lookupKey: string, options: Stripe.Subscription): Promise<SubscriptionsTable | undefined> {
    const firstItem = options.items.data[0]
    if (!firstItem)
      throw new Error('Stripe subscription contains no line items - cannot update subscription')

    await db?.updateTable('subscriptions')
      .set({
        type,
        plan: lookupKey,
        provider_price_id: firstItem.price.id,
        unit_price: Number(firstItem.price.unit_amount),
      })
      .where('id', '=', activeSubId)
      .executeTakeFirst()

    invalidateEntitlements()
    const subscription = await db.selectFrom('subscriptions').where('id', '=', activeSubId).selectAll().executeTakeFirst()

    return subscription as unknown as SubscriptionsTable | undefined
  }

  function removeNullValues<T extends Record<string, any>>(obj: T): Partial<T> {
    return Object.fromEntries(
      Object.entries(obj).filter(([_, value]) => value != null), // Filters out both `null` and `undefined`
    ) as Partial<T>
  }

  return {
    create,
    update,
    isValid,
    isIncomplete,
    cancel,
    cancelAtPeriodEnd,
    resume,
    retrieve,
    incrementQuantity,
    decrementQuantity,
    updateQuantity,
    incrementAndInvoice,
    applyCoupon,
    applyPromotionCode,
    removeCoupon,
    addPrice,
    removePrice,
    swapPrices,
    extendTrial,
    endTrial,
  }
})()
