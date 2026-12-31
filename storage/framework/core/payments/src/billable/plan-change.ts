import type Stripe from 'stripe'
import type { CheckoutRequest, CheckoutSession, Payer } from '../driver/types'
import { paymentDriver } from '../driver'
import { stripe } from '../drivers/stripe'
import { findPlan } from '../entitlements'
import { freshIdempotencyKey } from '../idempotency'
import { managePrice } from './price'
import { syncStripeSubscription } from './subscription-sync'

/**
 * Subscribing to, and moving between, `config/saas.ts` plans on Stripe.
 *
 * A plan is its licensed price (the pricing key a customer picks: monthly,
 * yearly) plus the plan's metered prices of the same interval (usage past the
 * allowance, `pricing` entries with `meter`). A subscription carries all of
 * them, so usage reported to the plan's meters is billed at that plan's rates.
 *
 * - `planCheckout` starts a subscription to a plan through hosted Checkout.
 * - `changePlan` moves a subscription to another plan: `now` (an upgrade,
 *   prorated) or at `period_end` (a downgrade: the customer keeps what they
 *   paid for until the period ends, through a subscription schedule).
 * - `pendingPlanChange` and `cancelPendingPlanChange` read and undo a change
 *   scheduled for the period's end.
 */

export interface PlanPrices {
  pricingKey: string
  licensed: Stripe.Price
  metered: Stripe.Price[]
}

/** The Stripe prices of the plan a pricing key belongs to (run `buddy stripe:setup` first). */
export async function planPrices(pricingKey: string): Promise<PlanPrices> {
  const plan = findPlan(pricingKey)
  const entry = plan?.pricing?.find(pricing => pricing.key === pricingKey)
  if (!plan || !entry)
    throw new Error(`[payments] "${pricingKey}" is not a pricing key of any plan in config/saas.ts.`)
  if (entry.meter)
    throw new Error(`[payments] "${pricingKey}" is a metered price; subscribe to the plan's licensed price instead.`)

  const interval = entry.interval ?? 'month'
  const lookup = async (key: string): Promise<Stripe.Price> => {
    const price = await managePrice.retrieveByLookupKey(key)
    if (!price)
      throw new Error(`[payments] Stripe has no price with lookup key "${key}"; run \`buddy stripe:setup\`.`)

    return price
  }
  // Stripe bills every price on a subscription on one interval, so only the
  // metered prices of the licensed price's interval go with it.
  const meteredKeys = (plan.pricing ?? []).filter(pricing => pricing.meter && (pricing.interval ?? 'month') === interval).map(pricing => pricing.key)
  const [licensed, ...metered] = await Promise.all([lookup(pricingKey), ...meteredKeys.map(lookup)])
  return { pricingKey, licensed: licensed!, metered }
}

/** A hosted checkout that subscribes `payer` to the plan of `pricingKey`, metered prices included. */
export async function planCheckout(payer: Payer, pricingKey: string, options: Omit<CheckoutRequest, 'mode' | 'lines'>): Promise<CheckoutSession> {
  const prices = await planPrices(pricingKey)
  return paymentDriver().checkout(payer, {
    ...options,
    mode: 'subscription',
    lines: [{ price: prices.licensed.id, quantity: 1 }, ...prices.metered.map(price => ({ price: price.id }))],
  })
}

const isMetered = (price: Stripe.Price | null | undefined): boolean => price?.recurring?.usage_type === 'metered'
const meterOf = (price: Stripe.Price | null | undefined): string | null => {
  const meter = (price?.recurring as { meter?: string | null } | null | undefined)?.meter
  return typeof meter === 'string' ? meter : null
}

/** The items update that turns a subscription's items into a plan's prices, keeping item ids where it can. */
export function itemsForPlan(current: readonly Stripe.SubscriptionItem[], prices: PlanPrices): Stripe.SubscriptionUpdateParams.Item[] {
  const items: Stripe.SubscriptionUpdateParams.Item[] = []
  const licensedItems = current.filter(item => !isMetered(item.price))
  const licensed = licensedItems[0]
  items.push(licensed ? { id: licensed.id, price: prices.licensed.id, quantity: licensed.quantity ?? 1 } : { price: prices.licensed.id, quantity: 1 })
  // Mark any superseded extra licensed items as deleted so plan changes never leave orphaned seats behind.
  for (const extra of licensedItems.slice(1)) {
    items.push({ id: extra.id, deleted: true })
  }

  const unmatched = prices.metered.slice()

  for (const item of current) {
    if (!isMetered(item.price))
      continue
    // The same meter at the new plan's rate keeps its item; a meter the new plan does not bill is dropped.
    const at = unmatched.findIndex(price => price.id === item.price.id || (meterOf(price) !== null && meterOf(price) === meterOf(item.price)))

    if (at >= 0) {
      items.push({ id: item.id, price: unmatched[at]!.id })
      unmatched.splice(at, 1)
    }
    else {
      items.push({ id: item.id, deleted: true })
    }
  }

  for (const price of unmatched)
    items.push({ price: price.id })
  return items
}

export interface PlanChange {
  at: 'now' | 'period_end'
  /** When the new plan applies. */
  effectiveAt: Date
  subscription: Stripe.Subscription
}

function periodEndOf(subscription: Stripe.Subscription): number {
  const item = subscription.items?.data?.[0] as (Stripe.SubscriptionItem & { current_period_end?: number }) | undefined
  const end = item?.current_period_end ?? (subscription as unknown as { current_period_end?: number }).current_period_end
  if (typeof end !== 'number')
    throw new Error(`[payments] Subscription ${subscription.id} has no current period end.`)

  return end
}

const scheduleIdOf = (subscription: Stripe.Subscription): string | null =>
  typeof subscription.schedule === 'string' ? subscription.schedule : subscription.schedule?.id ?? null

/**
 * Move a subscription to the plan of `pricingKey`. `now` swaps the prices at
 * once with prorations (`proration` overrides Stripe's behaviour) and writes the
 * row; `period_end` schedules the swap for the end of the current period and
 * leaves the row as it is until Stripe applies it (a webhook syncs it then).
 * Either replaces a change already scheduled.
 */
export async function changePlan(
  providerId: string,
  pricingKey: string,
  options: { at?: 'now' | 'period_end', idempotencyKey?: string, proration?: Stripe.SubscriptionUpdateParams.ProrationBehavior } = {},
): Promise<PlanChange> {
  const at = options.at ?? 'now'
  const prices = await planPrices(pricingKey)
  const idempotencyKey = options.idempotencyKey ?? freshIdempotencyKey('subscription.change_plan', providerId, pricingKey, at)
  let subscription = await stripe.subscriptions.retrieve(providerId)
  const scheduleId = scheduleIdOf(subscription)

  if (at === 'now') {
    if (scheduleId)
      await stripe.subscriptionSchedules.release(scheduleId, {}, { idempotencyKey: `${idempotencyKey}:release` })
    subscription = await stripe.subscriptions.update(providerId, {
      items: itemsForPlan(subscription.items.data, prices),
      proration_behavior: options.proration ?? 'create_prorations',
    }, { idempotencyKey })
    await syncStripeSubscription(subscription, { refetch: false })
    return { at, effectiveAt: new Date(), subscription }
  }

  const end = periodEndOf(subscription)
  const schedule = scheduleId
    ? await stripe.subscriptionSchedules.retrieve(scheduleId)
    : await stripe.subscriptionSchedules.create({ from_subscription: providerId }, { idempotencyKey: `${idempotencyKey}:schedule` })
  const phase = schedule.phases.find(p => p.start_date <= Math.floor(Date.now() / 1000) && p.end_date > Math.floor(Date.now() / 1000)) ?? schedule.phases[0]
  if (!phase)
    throw new Error(`[payments] Subscription schedule ${schedule.id} has no current phase.`)

  const phaseItem = (item: Stripe.SubscriptionSchedule.Phase.Item): Stripe.SubscriptionScheduleUpdateParams.Phase.Item => {
    const price = typeof item.price === 'string' ? item.price : item.price.id
    return item.quantity === undefined || item.quantity === null ? { price } : { price, quantity: item.quantity }
  }

  const currentLicensed = subscription.items.data.find(item => !isMetered(item.price))
  const seatQuantity = currentLicensed?.quantity ?? 1
  await stripe.subscriptionSchedules.update(schedule.id, {
    end_behavior: 'release',
    phases: [
      { items: phase.items.map(phaseItem), start_date: phase.start_date, end_date: end },
      { items: [{ price: prices.licensed.id, quantity: seatQuantity }, ...prices.metered.map(price => ({ price: price.id }))], start_date: end, proration_behavior: 'none' },
    ],
  }, { idempotencyKey: `${idempotencyKey}:phases` })
  return { at, effectiveAt: new Date(end * 1000), subscription }
}

/** What a plan change would come to, before it is made: Stripe's own preview of the next invoice. */
export interface PlanChangePreview {
  at: 'now' | 'period_end'
  /** When the new plan would apply. */
  effectiveAt: Date
  /** When the next invoice, the one the preview is of, is drawn: the end of the current period. */
  invoiceAt: Date
  currency: string
  /** The prorations the change adds to that invoice, in minor units: credit for the unused time on the old price, the charge for the rest on the new one. 0 at the period's end. */
  prorated: number
  /** That invoice's total with the change, in minor units: the prorations plus the next period at the new price. */
  total: number
  /** What is due on it after credit and balance, in minor units. */
  amountDue: number
  lines: Array<{ description: string | null, amount: number, proration: boolean }>
}

/**
 * Preview moving a subscription to the plan of `pricingKey`, with the same
 * items and the same `at` as {@link changePlan} would use, changing nothing.
 * `now` previews the swap with prorations as of `options.now` (default: now);
 * `period_end` previews the first invoice at the new price, which has none.
 * Every amount is Stripe's, from `invoices.createPreview`.
 */
export async function previewPlanChange(
  providerId: string,
  pricingKey: string,
  options: { at?: 'now' | 'period_end', proration?: Stripe.SubscriptionUpdateParams.ProrationBehavior, now?: Date } = {},
): Promise<PlanChangePreview> {
  const at = options.at ?? 'now'
  const prices = await planPrices(pricingKey)
  const subscription = await stripe.subscriptions.retrieve(providerId)
  const end = periodEndOf(subscription)
  const customer = typeof subscription.customer === 'string' ? subscription.customer : subscription.customer.id
  const invoice = await stripe.invoices.createPreview({
    customer,
    subscription: providerId,
    subscription_details: {
      items: itemsForPlan(subscription.items.data, prices),
      proration_behavior: at === 'now' ? (options.proration ?? 'create_prorations') : 'none',
      ...(at === 'now' ? { proration_date: Math.floor((options.now ?? new Date()).getTime() / 1000) } : {}),
    },
  })
  const lines = (invoice.lines?.data ?? []).map((line) => {
    // A line says it is a proration in its parent's details (API 2025-03-31), or on itself (earlier).
    const shaped = line as unknown as { proration?: boolean, parent?: { subscription_item_details?: { proration?: boolean } | null } | null }
    const proration = Boolean(shaped.parent?.subscription_item_details?.proration ?? shaped.proration)
    return { description: line.description ?? null, amount: Number(line.amount ?? 0), proration }
  })
  return {
    at,
    effectiveAt: at === 'now' ? (options.now ?? new Date()) : new Date(end * 1000),
    invoiceAt: new Date(end * 1000),
    currency: invoice.currency,
    prorated: lines.filter(line => line.proration).reduce((sum, line) => sum + line.amount, 0),
    total: Number(invoice.total ?? 0),
    amountDue: Number(invoice.amount_due ?? invoice.total ?? 0),
    lines,
  }
}

/** The plan change scheduled for the end of the period, if any: the new pricing key and when it applies. */
export async function pendingPlanChange(providerId: string): Promise<{ pricingKey: string | null, at: Date } | null> {
  const subscription = await stripe.subscriptions.retrieve(providerId)
  const scheduleId = scheduleIdOf(subscription)
  if (!scheduleId)
    return null

  const schedule = await stripe.subscriptionSchedules.retrieve(scheduleId, { expand: ['phases.items.price'] })
  const now = Math.floor(Date.now() / 1000)
  const next = schedule.phases.find(phase => phase.start_date > now)
  if (!next)
    return null

  const licensed = next.items.map(item => item.price).find(price => typeof price === 'object' && !isMetered(price as Stripe.Price)) as Stripe.Price | undefined
  return { pricingKey: licensed?.lookup_key ?? null, at: new Date(next.start_date * 1000) }
}

/** Undo a plan change scheduled for the end of the period: the subscription renews on its current plan. */
export async function cancelPendingPlanChange(providerId: string, options: { idempotencyKey?: string } = {}): Promise<boolean> {
  const subscription = await stripe.subscriptions.retrieve(providerId)
  const scheduleId = scheduleIdOf(subscription)
  if (!scheduleId)
    return false

  await stripe.subscriptionSchedules.release(scheduleId, {}, { idempotencyKey: options.idempotencyKey ?? freshIdempotencyKey('subscription.release_schedule', providerId) })
  return true
}
