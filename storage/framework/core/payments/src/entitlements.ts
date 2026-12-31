import type { SaasOption } from '@stacksjs/types'
import { config } from '@stacksjs/config'
import { db } from '@stacksjs/database/runtime'
import { entitlingStatuses } from './billable/subscription'

/**
 * Plans, limits and features from `config/saas.ts`, and what an account is
 * entitled to (stacksjs/stacks#3561).
 *
 * ```ts
 * const { plan, limits, features } = await entitlements({ type: 'team', id: team.id })
 * if (!await can(team, 'webhooks')) ...
 * const max = await limitFor({ type: 'team', id: team.id }, 'requests') // number, or null for unlimited
 * ```
 *
 * The account is a user or anything a subscription names as its owner (a
 * team, a project). With no entitling subscription it is on the plan marked
 * `free`, if there is one.
 */

export type SaasPlan = SaasOption['plans'][number]

// eslint-disable-next-line ts/no-empty-object-type
export type BillableOwnerType = 'team' | 'user' | 'project' | 'organization' | (string & {})

/** Who a subscription entitles: `{ type: 'team', id: 7 }`, or a user (anything with an `id`). */
export type BillableOwner = { type: BillableOwnerType, id: string | number } | { id: string | number, type?: undefined }

export type EntitlementStatus = 'active' | 'trialing' | 'past_due' | 'free' | 'none'

export interface Entitlements {
  /** The plan in force, or null when there is neither a subscription nor a free plan. */
  plan: SaasPlan | null
  planKey: string | null
  /** Meter name to allowance; `null` is unlimited. */
  limits: Record<string, number | null>
  features: string[]
  /**
   * `free` is the free plan with no subscription; `none` is no plan at all.
   * `past_due` is a paid plan whose renewal failed and is being retried,
   * entitling only when `config/saas.ts` sets `pastDueEntitles`.
   */
  status: EntitlementStatus
  periodStart: Date | null
  periodEnd: Date | null
  subscriptionId: number | null
}

/** A `config/saas.ts` mistake, found before anything is billed by it. */
export class SaasConfigError extends Error {
  override readonly name = 'SaasConfigError'
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')
}

/** A plan's key: its own `key`, else its product name in snake case. */
export function planKeyOf(plan: Pick<SaasPlan, 'key' | 'productName'>): string {
  return plan.key ?? slug(plan.productName)
}

/**
 * Check `config/saas.ts` plans: unique plan keys and pricing keys, at most one
 * free plan, limits that are whole numbers or null, and overage meters that
 * name a limit. Throws a {@link SaasConfigError} saying which plan is wrong.
 */
export function validateSaasPlans(plans: readonly SaasPlan[]): void {
  const keys = new Map<string, string>()
  const prices = new Map<string, string>()
  const free: string[] = []

  for (const plan of plans) {
    const key = planKeyOf(plan)
    if (!key)
      throw new SaasConfigError(`[saas] A plan needs a key or a product name.`)
    if (keys.has(key))
      throw new SaasConfigError(`[saas] Two plans have the key "${key}" ("${keys.get(key)}" and "${plan.productName}"). Give each plan its own key.`)

    keys.set(key, plan.productName)
    if (plan.free)
      free.push(key)

    for (const pricing of plan.pricing ?? []) {
      if (prices.has(pricing.key))
        throw new SaasConfigError(`[saas] The price "${pricing.key}" is in two plans ("${prices.get(pricing.key)}" and "${key}").`)

      prices.set(pricing.key, key)
    }

    for (const [meter, limit] of Object.entries(plan.limits ?? {})) {
      if (limit !== null && (!Number.isInteger(limit) || limit < 0))
        throw new SaasConfigError(`[saas] Plan "${key}" limits "${meter}" to ${String(limit)}; a limit is a whole number of units, or null for unlimited.`)
    }

    for (const [meter, overage] of Object.entries(plan.overage ?? {})) {
      if (!plan.limits || !(meter in plan.limits))
        throw new SaasConfigError(`[saas] Plan "${key}" bills overage on "${meter}", which it sets no limit for. Add "${meter}" to its limits.`)
      if (!overage?.priceKey)
        throw new SaasConfigError(`[saas] Plan "${key}" bills overage on "${meter}" without a priceKey.`)
    }

    if (plan.trialDays !== undefined && (!Number.isInteger(plan.trialDays) || plan.trialDays < 0))
      throw new SaasConfigError(`[saas] Plan "${key}" has trialDays ${String(plan.trialDays)}; it is a whole number of days.`)
  }

  if (free.length > 1)
    throw new SaasConfigError(`[saas] More than one plan is marked free (${free.join(', ')}). An account with no subscription needs exactly one.`)
}

let validatedPlans: readonly SaasPlan[] | undefined

/** The plans in `config/saas.ts`, validated (once per config object). */
export function saasPlans(): readonly SaasPlan[] {
  const plans = ((config as { saas?: { plans?: SaasPlan[] } }).saas?.plans) ?? []

  if (validatedPlans !== plans) {
    validateSaasPlans(plans)
    validatedPlans = plans
  }

  return plans
}

/** The plan with this key, or the one a pricing key belongs to. */
export function findPlan(key: string | null | undefined): SaasPlan | undefined {
  if (!key)
    return undefined

  const plans = saasPlans()
  return plans.find(plan => planKeyOf(plan) === key) ?? plans.find(plan => plan.pricing?.some(pricing => pricing.key === key))
}

/** The plan an account without a subscription is on, if any. */
export function freePlan(): SaasPlan | undefined {
  return saasPlans().find(plan => plan.free)
}

function normalizeOwner(owner: BillableOwner): { type: string, id: string } {
  return { type: (owner.type ?? 'user').toLowerCase(), id: String(owner.id) }
}

interface SubscriptionRow {
  id: unknown
  plan?: unknown
  type?: unknown
  provider_status?: unknown
  ends_at?: unknown
  trial_ends_at?: unknown
}

interface SubscriptionQueryLike {
  orderBy: (column: string, direction: 'asc' | 'desc') => {
    select: (columns: readonly string[]) => {
      execute: () => Promise<SubscriptionRow[]>
    }
  }
}

async function entitlingSubscription(owner: { type: string, id: string }, nowMs: number): Promise<SubscriptionRow | undefined> {
  const base = () => (db as unknown as {
    selectFrom: (table: string) => {
      whereIn: (column: string, values: string[]) => SubscriptionQueryLike & {
        where: (col: string, op: string, val: unknown) => SubscriptionQueryLike & {
          where: (col2: string, op2: string, val2: unknown) => SubscriptionQueryLike
        }
        whereNull: (col: string) => {
          where: (col2: string, op2: string, val2: unknown) => SubscriptionQueryLike
        }
      }
    }
  }).selectFrom('subscriptions').whereIn('provider_status', [...entitlingStatuses()])
  const newest = async (query: SubscriptionQueryLike): Promise<SubscriptionRow | undefined> => {
    const rows: SubscriptionRow[] = await query.orderBy('id', 'desc')
      .select(['id', 'plan', 'type', 'provider_status', 'ends_at', 'trial_ends_at']).execute()
    return rows.find(row => (subscriptionExpiry(row)?.getTime() ?? Infinity) > nowMs)
  }
  if (owner.type !== 'user')
    return await newest(base().where('owner_type', '=', owner.type).where('owner_id', '=', owner.id))
  // A user's own subscriptions: naming the user as owner, or written before
  // owners existed (no owner_type, the payer in user_id).
  const [named, legacy] = await Promise.all([
    newest(base().where('owner_type', '=', 'user').where('owner_id', '=', owner.id)),
    newest(base().whereNull('owner_type').where('user_id', '=', Number(owner.id))),
  ])
  if (!named || !legacy)
    return named ?? legacy

  return Number(named.id) > Number(legacy.id) ? named : legacy
}

function toDate(value: unknown): Date | null {
  if (value === null || value === undefined || value === '')
    return null

  const text = String(value)
  const date = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(text) ? `${text.replace(' ', 'T')}Z` : text)
  return Number.isNaN(date.getTime()) ? null : date
}

function subscriptionExpiry(row: SubscriptionRow): Date | null {
  const end = toDate(row.ends_at)
  // Stripe retains trial_end on subscriptions that converted to paid.
  const trial = row.provider_status === 'trialing' ? toDate(row.trial_ends_at) : null
  return trial && (!end || trial < end) ? trial : end
}

function fromPlan(plan: SaasPlan | undefined, rest: Omit<Entitlements, 'plan' | 'planKey' | 'limits' | 'features'>): Entitlements {
  return {
    plan: plan ?? null,
    planKey: plan ? planKeyOf(plan) : null,
    limits: { ...(plan?.limits ?? {}) },
    features: [...(plan?.features ?? [])],
    ...rest,
  }
}

// A read that overlapped a write must not undo its invalidation.
let cacheGeneration = 0
const cache = new Map<string, { value: Entitlements, until: number }>()
/** How long an owner's entitlements are reused. Subscription changes made here invalidate at once. */
export const ENTITLEMENTS_TTL_MS = 60_000
/** Maximum number of owners cached in memory at once to prevent unbounded heap growth. */
const MAX_ENTITLEMENTS_CACHE_SIZE = 10_000

function setCachedEntitlements(cacheKey: string, value: Entitlements, until: number): void {
  const now = Date.now()
  cache.delete(cacheKey)
  cache.set(cacheKey, { value, until })
  if (cache.size <= MAX_ENTITLEMENTS_CACHE_SIZE)
    return
  // First sweep expired entries, then evict oldest entries (insertion order).
  for (const [key, entry] of cache) {
    if (entry.until <= now)
      cache.delete(key)
  }

  while (cache.size > MAX_ENTITLEMENTS_CACHE_SIZE) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break

    cache.delete(oldest)
  }
}

/**
 * Forget cached entitlements: one owner's, or everyone's. Called by every
 * subscription write in this package and by subscription webhooks; call it
 * after changing a subscription any other way.
 */
export function invalidateEntitlements(owner?: BillableOwner): void {
  cacheGeneration++

  if (!owner) {
    cache.clear()
    return
  }

  const { type, id } = normalizeOwner(owner)
  cache.delete(`${type}:${id}`)
}

/** What an account may do and how much, from its subscription or the free plan. */
export async function entitlements(owner: BillableOwner): Promise<Entitlements> {
  const normalized = normalizeOwner(owner)
  const cacheKey = `${normalized.type}:${normalized.id}`
  const nowMs = Date.now()
  const cached = cache.get(cacheKey)
  if (cached && cached.until > nowMs)
    return cached.value

  if (cached)
    cache.delete(cacheKey)

  saasPlans()
  const generation = cacheGeneration
  const subscription = await entitlingSubscription(normalized, nowMs)
  const periodEnd = subscription ? subscriptionExpiry(subscription) : null

  let value: Entitlements
  let cacheUntil = nowMs + ENTITLEMENTS_TTL_MS

  if (subscription) {
    // `plan` holds the pricing key a subscription was created with; older
    // rows may only carry a `type` that names the plan.
    const plan = findPlan(subscription.plan as string | undefined) ?? findPlan(subscription.type as string | undefined)
    value = fromPlan(plan, {
      status: subscription.provider_status === 'trialing' ? 'trialing' : subscription.provider_status === 'past_due' ? 'past_due' : 'active',
      periodStart: null,
      periodEnd,
      subscriptionId: Number(subscription.id),
    })
  }
  else {
    const free = freePlan()
    const now = new Date(nowMs)
    value = fromPlan(free, {
      status: free ? 'free' : 'none',
      periodStart: free ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)) : null,
      periodEnd: free ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)) : null,
      subscriptionId: null,
    })
  }
  // Neither a paid entitlement nor a free monthly allowance outlives its period.
  if (value.periodEnd)
    cacheUntil = Math.min(cacheUntil, value.periodEnd.getTime())
  if (generation === cacheGeneration)
    setCachedEntitlements(cacheKey, value, cacheUntil)
  return value
}

/** Whether the account's plan includes `feature`. */
export async function can(owner: BillableOwner, feature: string): Promise<boolean> {
  return (await entitlements(owner)).features.includes(feature)
}

/**
 * The account's allowance for `meter`: a number, or `null` for unlimited. A
 * meter its plan does not mention is `0`: nothing is allowed that no plan
 * grants.
 */
export async function limitFor(owner: BillableOwner, meter: string): Promise<number | null> {
  const { limits } = await entitlements(owner)
  return meter in limits ? limits[meter]! : 0
}
