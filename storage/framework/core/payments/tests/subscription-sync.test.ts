/**
 * Keeping `subscriptions` in step with Stripe from webhooks, repairing what a
 * missed delivery left stale, and moving a subscription between plans now or
 * at the end of its period.
 */

import type Stripe from 'stripe'
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const DB_PATH = join(tmpdir(), `stacks-subscription-sync-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = DB_PATH
process.env.APP_ENV = 'test'

/* A Stripe account in memory: subscriptions, schedules and prices. */
const account = {
  subscriptions: new Map<string, any>(),
  schedules: new Map<string, any>(),
  prices: new Map<string, any>(),
  calls: [] as Array<[string, ...unknown[]]>,
}
const price = (id: string, lookup: string, metered = false, meter?: string) => {
  const p = { id, lookup_key: lookup, unit_amount: metered ? null : 2900, recurring: { interval: 'month', usage_type: metered ? 'metered' : 'licensed', meter: meter ?? null } }
  account.prices.set(lookup, p)
  return p
}
const PRO = price('price_pro', 'pro_monthly')
const PRO_OVER = price('price_pro_over', 'pro_overage', true, 'mtr_requests')
const BIZ = price('price_biz', 'biz_monthly')
BIZ.unit_amount = 9900
const BIZ_OVER = price('price_biz_over', 'biz_overage', true, 'mtr_requests')

function stripeSubscription(id: string, fields: Record<string, unknown> = {}): any {
  return {
    id,
    customer: 'cus_payer',
    status: 'active',
    metadata: { owner_type: 'team', owner_id: '7' },
    cancel_at_period_end: false,
    cancel_at: null,
    ended_at: null,
    trial_end: null,
    schedule: null,
    items: { data: [
      { id: `${id}_li`, price: PRO, quantity: 1, current_period_end: 1_800_000_000 },
      { id: `${id}_mi`, price: PRO_OVER, current_period_end: 1_800_000_000 },
    ] },
    ...fields,
  }
}

const fakeStripe = {
  subscriptions: {
    retrieve: async (id: string) => {
      const sub = account.subscriptions.get(id)
      if (!sub)
        throw new Error(`No such subscription: ${id}`)
      return structuredClone(sub)
    },
    update: async (id: string, params: any, options: any) => {
      account.calls.push(['subscriptions.update', id, params, options])
      const sub = account.subscriptions.get(id)
      const byLookup = (priceId: string) => [...account.prices.values()].find(p => p.id === priceId)
      if ('cancel_at_period_end' in params)
        sub.cancel_at_period_end = params.cancel_at_period_end

      if (params.items) {
        const items: any[] = []

        for (const item of params.items) {
          if (item.deleted)
            continue
          const existing = sub.items.data.find((i: any) => i.id === item.id)
          items.push({ ...(existing ?? { id: `si_${items.length}_${Date.now()}` }), price: byLookup(item.price), quantity: item.quantity, current_period_end: 1_800_000_000 })
        }

        sub.items.data = items
      }

      return structuredClone(sub)
    },
    list: (_params: unknown) => ({ async* [Symbol.asyncIterator]() { yield* [...account.subscriptions.values()].map(s => structuredClone(s)) } }),
  },
  subscriptionSchedules: {
    create: async (params: any) => {
      account.calls.push(['schedules.create', params])
      const sub = account.subscriptions.get(params.from_subscription)
      const schedule = { id: `sub_sched_${account.schedules.size + 1}`, phases: [{ start_date: Math.floor(Date.now() / 1000) - 86_400, end_date: 1_800_000_000, items: sub.items.data.map((i: any) => ({ price: i.price.id, quantity: i.quantity })) }] }
      account.schedules.set(schedule.id, schedule)
      sub.schedule = schedule.id
      return structuredClone(schedule)
    },
    retrieve: async (id: string, params?: any) => {
      const schedule = structuredClone(account.schedules.get(id))
      if (params?.expand)
        schedule.phases.forEach((phase: any) => phase.items.forEach((item: any) => { item.price = [...account.prices.values()].find(p => p.id === item.price) }))
      return schedule
    },
    update: async (id: string, params: any) => {
      account.calls.push(['schedules.update', id, params])
      const schedule = account.schedules.get(id)
      schedule.phases = params.phases.map((phase: any) => ({ ...phase, end_date: phase.end_date ?? 1_900_000_000 }))
      return structuredClone(schedule)
    },
    release: async (id: string) => {
      account.calls.push(['schedules.release', id])
      account.schedules.delete(id)
      for (const sub of account.subscriptions.values()) {
        if (sub.schedule === id)
          sub.schedule = null
      }
      return {}
    },
  },
  prices: {
    list: async (params: { lookup_keys: string[] }) => ({ data: params.lookup_keys.map(key => account.prices.get(key)).filter(Boolean) }),
  },
  invoices: {
    // Credit for the old licensed price's unused time and a charge for the new one's, when prorating; then the next period.
    createPreview: async (params: any) => {
      account.calls.push(['invoices.createPreview', params])
      const sub = account.subscriptions.get(params.subscription)
      const byId = (priceId: string) => [...account.prices.values()].find(p => p.id === priceId)
      const licensed = params.subscription_details.items.find((i: any) => !i.deleted && byId(i.price)?.recurring.usage_type === 'licensed')
      const next = byId(licensed.price).unit_amount
      const old = sub.items.data.find((i: any) => i.price.recurring.usage_type === 'licensed').price.unit_amount
      const lines: any[] = params.subscription_details.proration_behavior === 'none'
        ? []
        : [
            { description: 'Unused time', amount: -Math.round(old / 2), parent: { subscription_item_details: { proration: true } } },
            { description: 'Remaining time', amount: Math.round(next / 2), parent: { subscription_item_details: { proration: true } } },
          ]
      lines.push({ description: '1 × plan', amount: next, parent: { subscription_item_details: { proration: false } } })
      const total = lines.reduce((sum, line) => sum + line.amount, 0)
      return { currency: 'usd', total, amount_due: total, lines: { data: lines } }
    },
  },
}

const realStripeModule = { ...await import('../src/drivers/stripe') }
mock.module('../src/drivers/stripe', () => ({ ...realStripeModule, stripe: fakeStripe }))
afterAll(() => {
  mock.module('../src/drivers/stripe', () => realStripeModule)
})

const { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')
const { config } = await import('@stacksjs/config')
const { entitlements, invalidateEntitlements } = await import('../src/entitlements')
const { onSubscriptionSynced, reconcileStripeSubscriptions, subscriptionIdOfEvent, syncStripeSubscription } = await import('../src/billable/subscription-sync')
const { handleWebhookEvent } = await import('../src/billable/webhook')
const { memoryWebhookEventStore } = await import('../src/billable/webhook-events')
const { cancelPendingPlanChange, changePlan, itemsForPlan, pendingPlanChange, planPrices, previewPlanChange } = await import('../src/billable/plan-change')

const saas = config as unknown as { saas: Record<string, unknown> }
const saasBefore = saas.saas
const PLANS = [
  { key: 'free', free: true, productName: 'Free', description: '', pricing: [], limits: { requests: 10 } },
  { key: 'pro', productName: 'Pro', description: '', limits: { requests: 100 }, pricing: [
    { key: 'pro_monthly', price: 2900, interval: 'month', currency: 'usd' },
    { key: 'pro_yearly', price: 29000, interval: 'year', currency: 'usd' },
    { key: 'pro_overage', price: 0.1, interval: 'month', currency: 'usd', meter: 'requests' },
  ] },
  { key: 'biz', productName: 'Business', description: '', limits: { requests: 1000 }, pricing: [
    { key: 'biz_monthly', price: 19900, interval: 'month', currency: 'usd' },
    { key: 'biz_overage', price: 0.05, interval: 'month', currency: 'usd', meter: 'requests' },
  ] },
]

beforeAll(async () => {
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(`${DB_PATH}${suffix}`))
      unlinkSync(`${DB_PATH}${suffix}`)
  }
  const release = await acquireDbConfigLock()
  try {
    await ensureDatabaseConfigLoaded()
    initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: DB_PATH, prefix: '' } } } })
  }
  finally {
    release()
  }
  saas.saas = { ...saasBefore, plans: PLANS, pastDueEntitles: false }
  await db.unsafe('CREATE TABLE subscriptions (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, plan TEXT, provider_id TEXT UNIQUE, provider_status TEXT, unit_price REAL, provider_type TEXT, provider_price_id TEXT, quantity REAL, trial_ends_at TEXT, ends_at TEXT, last_used_at TEXT, user_id INTEGER, owner_type TEXT, owner_id TEXT)').execute()
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT, stripe_id TEXT)').execute()
  await db.unsafe('CREATE TABLE payment_webhook_events (id TEXT PRIMARY KEY)').execute()
  await db.unsafe(`INSERT INTO users (id, email, stripe_id) VALUES (3, 'payer@example.test', 'cus_payer')`).execute()
})

beforeEach(async () => {
  await db.unsafe('DELETE FROM subscriptions').execute()
  account.subscriptions.clear()
  account.schedules.clear()
  account.calls.length = 0
  invalidateEntitlements()
})

afterAll(() => {
  saas.saas = saasBefore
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

const row = async (providerId: string) => await db.selectFrom('subscriptions').where('provider_id', '=', providerId).selectAll().executeTakeFirst() as Record<string, any> | undefined
const event = (type: string, object: Record<string, unknown>, id = `evt_${Math.random()}`) => ({ id, type, created: Math.floor(Date.now() / 1000), data: { object } }) as unknown as Stripe.Event

describe('syncStripeSubscription', () => {
  test('creates the row for a checkout\'s subscription: the payer, the team it entitles, the licensed plan', async () => {
    account.subscriptions.set('sub_1', stripeSubscription('sub_1'))
    const synced = await syncStripeSubscription('sub_1')
    expect(synced).toMatchObject({ providerId: 'sub_1', status: 'active', plan: 'pro_monthly', owner: { type: 'team', id: '7' }, userId: 3, created: true, changed: true, previous: null })
    expect(await row('sub_1')).toMatchObject({ user_id: 3, owner_type: 'team', owner_id: '7', plan: 'pro_monthly', provider_price_id: 'price_pro', provider_status: 'active', provider_type: 'stripe', type: 'default', ends_at: null })
    expect((await entitlements({ type: 'team', id: 7 })).planKey).toBe('pro')
  })

  test('writes the state Stripe holds now, however late or out of order the event', async () => {
    account.subscriptions.set('sub_2', stripeSubscription('sub_2'))
    await syncStripeSubscription('sub_2')
    // Stripe has since moved on to past_due; a stale "active" event arriving now still writes past_due.
    account.subscriptions.get('sub_2').status = 'past_due'
    const stale = event('customer.subscription.updated', { ...stripeSubscription('sub_2'), status: 'active' })
    expect(await handleWebhookEvent(stale, { store: memoryWebhookEventStore() })).toMatchObject({ handled: true })
    expect((await row('sub_2'))!.provider_status).toBe('past_due')
    expect((await entitlements({ type: 'team', id: 7 })).planKey).toBe('free')
  })

  test('records a cancellation at period end, then the end itself', async () => {
    account.subscriptions.set('sub_3', stripeSubscription('sub_3'))
    await syncStripeSubscription('sub_3')
    account.subscriptions.get('sub_3').cancel_at_period_end = true
    const cancelling = await syncStripeSubscription('sub_3')
    expect(cancelling).toMatchObject({ changed: true, previous: { status: 'active', endsAt: null } })
    expect(cancelling!.endsAt?.toISOString()).toBe(new Date(1_800_000_000_000).toISOString())
    Object.assign(account.subscriptions.get('sub_3'), { status: 'canceled', ended_at: 1_800_000_000 })
    expect(await syncStripeSubscription('sub_3')).toMatchObject({ status: 'canceled', changed: true })
    expect((await entitlements({ type: 'team', id: 7 })).planKey).toBe('free')
  })

  test('tells the app about rows it created or changed, and only those', async () => {
    const seen: string[] = []
    const off = onSubscriptionSynced(synced => { seen.push(`${synced.providerId}:${synced.status}`) })
    try {
      account.subscriptions.set('sub_4', stripeSubscription('sub_4'))
      await syncStripeSubscription('sub_4')
      await syncStripeSubscription('sub_4')
      account.subscriptions.get('sub_4').status = 'past_due'
      await syncStripeSubscription('sub_4')
      expect(seen).toEqual(['sub_4:active', 'sub_4:past_due'])
    }
    finally {
      off()
    }
  })

  test('stores nothing for a subscription nobody here pays for and no owner was named for', async () => {
    account.subscriptions.set('sub_5', stripeSubscription('sub_5', { customer: 'cus_stranger', metadata: {} }))
    expect(await syncStripeSubscription('sub_5')).toBeNull()
    expect(await row('sub_5')).toBeUndefined()
  })
})

describe('a cancellation made through manageSubscription', () => {
  test('reaches onSubscriptionSynced as a webhook\'s would, and the webhook after it reports nothing new', async () => {
    const { manageSubscription } = await import('../src/billable/subscription')
    account.subscriptions.set('sub_own', stripeSubscription('sub_own'))
    await syncStripeSubscription('sub_own')
    const seen: Array<{ endsAt: Date | null, previous: unknown }> = []
    const off = onSubscriptionSynced(synced => { seen.push({ endsAt: synced.endsAt, previous: synced.previous?.endsAt ?? null }) })

    try {
      await manageSubscription.cancelAtPeriodEnd('sub_own')
      expect(seen).toHaveLength(1)
      expect(seen[0]!.endsAt).toEqual(new Date(1_800_000_000 * 1000))
      expect(seen[0]!.previous).toBeNull()
      expect((await row('sub_own'))!.ends_at).toBeTruthy()

      // Stripe's webhook for the same change: the row is current, so no handler runs again.
      await syncStripeSubscription('sub_own')
      expect(seen).toHaveLength(1)

      await manageSubscription.resume('sub_own')
      expect(seen).toHaveLength(2)
      expect(seen[1]!.endsAt).toBeNull()
      expect((await row('sub_own'))!.ends_at).toBeNull()
    }
    finally {
      off()
    }
  })
})

describe('webhooks', () => {
  test('find the subscription of subscription, checkout and invoice events, in either invoice shape', () => {
    expect(subscriptionIdOfEvent(event('customer.subscription.deleted', { id: 'sub_a' }))).toBe('sub_a')
    expect(subscriptionIdOfEvent(event('checkout.session.completed', { mode: 'subscription', subscription: 'sub_b' }))).toBe('sub_b')
    expect(subscriptionIdOfEvent(event('checkout.session.completed', { mode: 'payment', payment_intent: 'pi_1' }))).toBeNull()
    expect(subscriptionIdOfEvent(event('invoice.payment_failed', { subscription: 'sub_c' }))).toBe('sub_c')
    expect(subscriptionIdOfEvent(event('invoice.paid', { parent: { subscription_details: { subscription: 'sub_d' } } }))).toBe('sub_d')
    expect(subscriptionIdOfEvent(event('invoice.paid', { parent: null }))).toBeNull()
  })

  test('a completed checkout creates the row once, however often it is delivered', async () => {
    account.subscriptions.set('sub_6', stripeSubscription('sub_6'))
    const store = memoryWebhookEventStore()
    const completed = event('checkout.session.completed', { mode: 'subscription', subscription: 'sub_6' }, 'evt_checkout')
    expect(await handleWebhookEvent(completed, { store })).toMatchObject({ handled: true })
    expect(await handleWebhookEvent(completed, { store })).toMatchObject({ duplicate: true })
    expect(await db.selectFrom('subscriptions').where('provider_id', '=', 'sub_6').selectAll().execute()).toHaveLength(1)
  })

  test('a failed payment moves the row to past_due, and a sync failure fails the delivery', async () => {
    account.subscriptions.set('sub_7', stripeSubscription('sub_7'))
    await syncStripeSubscription('sub_7')
    account.subscriptions.get('sub_7').status = 'past_due'
    await handleWebhookEvent(event('invoice.payment_failed', { subscription: 'sub_7' }), { store: memoryWebhookEventStore() })
    expect((await row('sub_7'))!.provider_status).toBe('past_due')

    const missing = await handleWebhookEvent(event('customer.subscription.updated', { id: 'sub_gone' }), { store: memoryWebhookEventStore() })
    expect(missing.errors?.[0]).toContain('subscription sync')
  })

  test('are left to the app when config.saas.syncSubscriptions is false', async () => {
    saas.saas = { ...saas.saas, syncSubscriptions: false }
    try {
      account.subscriptions.set('sub_8', stripeSubscription('sub_8'))
      expect(await handleWebhookEvent(event('customer.subscription.created', { id: 'sub_8' }), { store: memoryWebhookEventStore() })).toMatchObject({ handled: false })
      expect(await row('sub_8')).toBeUndefined()
    }
    finally {
      saas.saas = { ...saas.saas, syncSubscriptions: true }
    }
  })
})

describe('reconcileStripeSubscriptions', () => {
  test('repairs a row whose webhook never arrived, and adopts a subscription with no row', async () => {
    account.subscriptions.set('sub_9', stripeSubscription('sub_9'))
    await syncStripeSubscription('sub_9')
    account.subscriptions.get('sub_9').status = 'unpaid'
    account.subscriptions.set('sub_10', stripeSubscription('sub_10', { metadata: { owner_type: 'team', owner_id: '8' } }))
    const result = await reconcileStripeSubscriptions()
    expect(result.failed).toEqual([])
    expect(result.repaired.map(r => [r.providerId, r.status, r.created]).sort()).toEqual([['sub_10', 'active', true], ['sub_9', 'unpaid', false]])
    expect((await reconcileStripeSubscriptions()).repaired).toEqual([])
  })
})

describe('plans', () => {
  test('a plan is its licensed price and its metered prices of the same interval', async () => {
    const monthly = await planPrices('pro_monthly')
    expect([monthly.licensed.id, monthly.metered.map(p => p.id)]).toEqual(['price_pro', ['price_pro_over']])
    await expect(planPrices('pro_overage')).rejects.toThrow('metered price')
    await expect(planPrices('nope')).rejects.toThrow('not a pricing key')
  })

  test('a swap keeps item ids: the licensed item and the same meter at the new rate', async () => {
    const sub = stripeSubscription('sub_x')
    expect(itemsForPlan(sub.items.data, await planPrices('biz_monthly'))).toEqual([
      { id: 'sub_x_li', price: 'price_biz', quantity: 1 },
      { id: 'sub_x_mi', price: 'price_biz_over' },
    ])
  })

  test('an upgrade applies now, prorated, and writes the row', async () => {
    account.subscriptions.set('sub_11', stripeSubscription('sub_11'))
    await syncStripeSubscription('sub_11')
    const change = await changePlan('sub_11', 'biz_monthly', { idempotencyKey: 'idem-1' })
    expect(change.at).toBe('now')
    const update = account.calls.find(c => c[0] === 'subscriptions.update')!
    expect(update[2]).toMatchObject({ proration_behavior: 'create_prorations' })
    expect(update[3]).toEqual({ idempotencyKey: 'idem-1' })
    expect((await row('sub_11'))!.plan).toBe('biz_monthly')
    expect((await entitlements({ type: 'team', id: 7 })).planKey).toBe('biz')
  })

  test('a downgrade waits for the period to end, and can be taken back', async () => {
    account.subscriptions.set('sub_12', stripeSubscription('sub_12', { items: { data: [{ id: 'li', price: BIZ, quantity: 1, current_period_end: 1_800_000_000 }, { id: 'mi', price: BIZ_OVER, current_period_end: 1_800_000_000 }] } }))
    await syncStripeSubscription('sub_12')
    const change = await changePlan('sub_12', 'pro_monthly', { at: 'period_end' })
    expect(change.effectiveAt.toISOString()).toBe(new Date(1_800_000_000_000).toISOString())
    const phases = (account.calls.find(c => c[0] === 'schedules.update')![2] as any).phases
    expect(phases[0]).toMatchObject({ end_date: 1_800_000_000, items: [{ price: 'price_biz', quantity: 1 }, { price: 'price_biz_over' }] })
    expect(phases[1]).toMatchObject({ start_date: 1_800_000_000, proration_behavior: 'none', items: [{ price: 'price_pro', quantity: 1 }, { price: 'price_pro_over' }] })
    // Nothing changes until Stripe applies it.
    expect((await row('sub_12'))!.plan).toBe('biz_monthly')
    expect(await pendingPlanChange('sub_12')).toEqual({ pricingKey: 'pro_monthly', at: new Date(1_800_000_000_000) })

    // Upgrading again replaces the scheduled downgrade.
    expect(await cancelPendingPlanChange('sub_12')).toBe(true)
    expect(await pendingPlanChange('sub_12')).toBeNull()
    expect(await cancelPendingPlanChange('sub_12')).toBe(false)
  })

  test('a change is previewed with the items and timing it would use, changing nothing', async () => {
    account.subscriptions.set('sub_14', stripeSubscription('sub_14'))
    account.calls.length = 0
    const now = new Date(1_799_000_000_000)
    const upgrade = await previewPlanChange('sub_14', 'biz_monthly', { now })
    const params = account.calls.find(c => c[0] === 'invoices.createPreview')![1] as any
    expect(params).toMatchObject({ customer: 'cus_payer', subscription: 'sub_14', subscription_details: { proration_behavior: 'create_prorations', proration_date: 1_799_000_000 } })
    expect(params.subscription_details.items).toEqual([{ id: 'sub_14_li', price: 'price_biz', quantity: 1 }, { id: 'sub_14_mi', price: 'price_biz_over' }])
    expect(upgrade).toMatchObject({ at: 'now', effectiveAt: now, invoiceAt: new Date(1_800_000_000_000), currency: 'usd', prorated: 4950 - 1450, total: 4950 - 1450 + 9900, amountDue: 4950 - 1450 + 9900 })
    expect(upgrade.lines.map(line => line.proration)).toEqual([true, true, false])

    const later = await previewPlanChange('sub_14', 'biz_monthly', { at: 'period_end' })
    expect(later).toMatchObject({ at: 'period_end', effectiveAt: new Date(1_800_000_000_000), prorated: 0, total: 9900 })
    expect((account.calls.filter(c => c[0] === 'invoices.createPreview')[1]![1] as any).subscription_details).not.toHaveProperty('proration_date')
    // A preview writes nothing to Stripe.
    expect(account.calls.map(c => c[0])).toEqual(['invoices.createPreview', 'invoices.createPreview'])
  })

  test('an upgrade releases a scheduled downgrade first', async () => {
    account.subscriptions.set('sub_13', stripeSubscription('sub_13'))
    await changePlan('sub_13', 'pro_monthly', { at: 'period_end' })
    await changePlan('sub_13', 'biz_monthly')
    expect(account.calls.map(c => c[0])).toEqual(['schedules.create', 'schedules.update', 'schedules.release', 'subscriptions.update'])
  })
})

test('a paid subscription with trial history keeps its active plan', async () => {
  const sub = stripeSubscription('sub_converted', { trial_end: 1_600_000_000 })
  await syncStripeSubscription(sub, { refetch: false })
  expect(await entitlements({ type: 'team', id: 7 })).toMatchObject({ status: 'active', planKey: 'pro', periodEnd: null })
})

test('changing owners removes the old team plan immediately', async () => {
  const sub = stripeSubscription('sub_moved')
  await syncStripeSubscription(sub, { refetch: false })
  expect((await entitlements({ type: 'team', id: 7 })).planKey).toBe('pro')
  sub.metadata.owner_id = '8'
  await syncStripeSubscription(sub, { refetch: false })
  expect((await entitlements({ type: 'team', id: 7 })).planKey).toBe('free')
  expect((await entitlements({ type: 'team', id: 8 })).planKey).toBe('pro')
})

test('simultaneous deliveries announce a subscription creation just once', async () => {
  account.subscriptions.set('sub_twice', stripeSubscription('sub_twice'))
  const seen: string[] = []
  const off = onSubscriptionSynced(synced => { seen.push(synced.providerId) })
  try {
    const results = await Promise.all([syncStripeSubscription('sub_twice'), syncStripeSubscription('sub_twice')])
    expect(seen).toEqual(['sub_twice'])
    expect(results.filter(result => result?.changed)).toHaveLength(1)
  }
  finally {
    off()
  }
})
