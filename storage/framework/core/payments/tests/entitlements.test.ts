/**
 * stacksjs/stacks#3561: plan limits, features and free plans from
 * config/saas.ts, and entitlements for users and for teams.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const DB_PATH = join(tmpdir(), `stacks-entitlements-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = DB_PATH
process.env.APP_ENV = 'test'

const { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')
const { config } = await import('@stacksjs/config')
const { can, entitlements, invalidateEntitlements, limitFor, SaasConfigError, validateSaasPlans } = await import('../src/entitlements')

const saas = config as unknown as { saas: Record<string, unknown> }
const plansBefore = saas.saas?.plans

const PLANS = [
  { key: 'free', free: true, productName: 'Free', description: '', pricing: [], limits: { requests: 1_000, seats: 1 }, features: [] },
  { key: 'pro', productName: 'Pro', description: '', pricing: [{ key: 'pro_monthly', price: 2_900, interval: 'month' as const, currency: 'usd' }], limits: { requests: 100_000, seats: null }, features: ['webhooks'] },
]

async function subscribe(row: Record<string, unknown>): Promise<void> {
  await db.insertInto('subscriptions').values({ type: 'default', provider_type: 'stripe', provider_id: `sub_${Math.random()}`, unit_price: 2900, quantity: 1, ...row }).execute()
  invalidateEntitlements()
}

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
  saas.saas = { ...saas.saas, plans: PLANS }
  await db.unsafe('CREATE TABLE subscriptions (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, plan TEXT, provider_id TEXT, provider_status TEXT, unit_price REAL, provider_type TEXT, provider_price_id TEXT, quantity REAL, trial_ends_at TEXT, ends_at TEXT, last_used_at TEXT, user_id INTEGER, owner_type TEXT, owner_id TEXT)').execute()
})

beforeEach(async () => {
  await db.unsafe('DELETE FROM subscriptions').execute()
  invalidateEntitlements()
})

afterAll(() => {
  saas.saas = { ...saas.saas, plans: plansBefore }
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

describe('entitlements()', () => {
  test('a team with no subscription is on the free plan', async () => {
    const team = await entitlements({ type: 'team', id: 7 })
    expect(team).toMatchObject({ planKey: 'free', status: 'free', limits: { requests: 1_000, seats: 1 }, features: [], subscriptionId: null })
    expect(await limitFor({ type: 'team', id: 7 }, 'requests')).toBe(1_000)
    expect(await can({ type: 'team', id: 7 }, 'webhooks')).toBe(false)
  })

  test('a team-owned subscription entitles the team, not the user who pays', async () => {
    await subscribe({ user_id: 1, owner_type: 'team', owner_id: '7', plan: 'pro_monthly', provider_status: 'active', ends_at: '2027-01-01 00:00:00' })
    const team = await entitlements({ type: 'team', id: 7 })
    expect(team).toMatchObject({ planKey: 'pro', status: 'active', limits: { requests: 100_000, seats: null } })
    expect(team.periodEnd?.toISOString()).toBe('2027-01-01T00:00:00.000Z')
    expect(await limitFor({ type: 'team', id: 7 }, 'seats')).toBeNull()
    expect(await can({ type: 'team', id: 7 }, 'webhooks')).toBe(true)
    // The payer's own account is still on the free plan.
    expect((await entitlements({ id: 1 })).planKey).toBe('free')
  })

  test('a user-owned subscription, including one stored before owners existed', async () => {
    await subscribe({ user_id: 3, plan: 'pro_monthly', provider_status: 'trialing' })
    expect(await entitlements({ id: 3 })).toMatchObject({ planKey: 'pro', status: 'trialing' })
    await subscribe({ user_id: 9, owner_type: 'user', owner_id: '4', plan: 'pro', provider_status: 'active' })
    expect((await entitlements({ type: 'user', id: 4 })).planKey).toBe('pro')
  })

  test('a canceled subscription entitles nothing', async () => {
    await subscribe({ user_id: 5, plan: 'pro_monthly', provider_status: 'canceled' })
    expect((await entitlements({ id: 5 })).planKey).toBe('free')
  })

  test('a past-due subscription keeps its plan only when config/saas.ts says so', async () => {
    await subscribe({ owner_type: 'team', owner_id: '11', user_id: 1, plan: 'pro_monthly', provider_status: 'past_due' })
    expect((await entitlements({ type: 'team', id: 11 })).planKey).toBe('free')
    saas.saas = { ...saas.saas, pastDueEntitles: true }
    try {
      invalidateEntitlements()
      expect(await entitlements({ type: 'team', id: 11 })).toMatchObject({ planKey: 'pro', status: 'past_due' })
      // Once retries run out the provider marks it unpaid, and the grace is over.
      await db.updateTable('subscriptions').set({ provider_status: 'unpaid' }).where('owner_id', '=', '11').execute()
      invalidateEntitlements()
      expect((await entitlements({ type: 'team', id: 11 })).planKey).toBe('free')
    }
    finally {
      saas.saas = { ...saas.saas, pastDueEntitles: undefined }
      invalidateEntitlements()
    }
  })

  test('is cached, and follows a subscription change once invalidated', async () => {
    expect((await entitlements({ type: 'team', id: 8 })).planKey).toBe('free')
    await db.insertInto('subscriptions').values({ type: 'default', provider_id: 'sub_late', owner_type: 'team', owner_id: '8', plan: 'pro_monthly', provider_status: 'active', user_id: 1 }).execute()
    expect((await entitlements({ type: 'team', id: 8 })).planKey).toBe('free')
    invalidateEntitlements({ type: 'team', id: 8 })
    expect((await entitlements({ type: 'team', id: 8 })).planKey).toBe('pro')
  })

  test('a meter no plan mentions is not allowed', async () => {
    expect(await limitFor({ type: 'team', id: 7 }, 'exports')).toBe(0)
  })
})

describe('validateSaasPlans()', () => {
  const base = PLANS[1]!
  test('refuses duplicate plan keys and duplicate prices', () => {
    expect(() => validateSaasPlans([base, { ...base, pricing: [] }])).toThrow(SaasConfigError)
    expect(() => validateSaasPlans([base, { ...base, key: 'other' }])).toThrow('pro_monthly')
  })

  test('refuses two free plans', () => {
    expect(() => validateSaasPlans([PLANS[0]!, { ...PLANS[0]!, key: 'free2' }])).toThrow('More than one plan is marked free')
  })

  test('refuses overage on a meter the plan does not limit, and a bad limit', () => {
    expect(() => validateSaasPlans([{ ...base, overage: { exports: { meter: 'exports', priceKey: 'exports_metered' } } }])).toThrow('exports')
    expect(() => validateSaasPlans([{ ...base, limits: { requests: -1 } }])).toThrow('whole number')
  })

  test('accepts the plans in use', () => {
    expect(() => validateSaasPlans(PLANS)).not.toThrow()
  })
})

describe('the feature middleware', () => {
  test('lets a plan with the feature through and refuses one without (403)', async () => {
    const { default: Feature } = await import('../../../defaults/app/Middleware/Feature')
    const request = (owner: { type: string, id: string }) => ({ _apiKeyOwner: owner, _middlewareParams: { feature: 'webhooks' } }) as any

    await expect(Feature.handle(request({ type: 'team', id: '11' }))).rejects.toMatchObject({ status: 403 })
    await subscribe({ user_id: 1, owner_type: 'team', owner_id: '11', plan: 'pro_monthly', provider_status: 'active' })
    await expect(Feature.handle(request({ type: 'team', id: '11' }))).resolves.toBeUndefined()
  })

  test('answers 401 without a caller', async () => {
    const { default: Feature } = await import('../../../defaults/app/Middleware/Feature')
    await expect(Feature.handle({ _middlewareParams: { feature: 'webhooks' } } as any)).rejects.toMatchObject({ status: 401 })
  })
})

test('an in-flight read cannot repopulate a cache invalidated by cancellation', async () => {
  const owner = { type: 'team', id: 7 }
  await subscribe({ user_id: 1, owner_type: 'team', owner_id: '7', plan: 'pro', provider_status: 'active' })
  const pending = entitlements(owner)
  await db.updateTable('subscriptions').set({ provider_status: 'canceled' }).where('owner_id', '=', '7').execute()
  invalidateEntitlements(owner)
  await pending
  expect((await entitlements(owner)).planKey).toBe('free')
})

test('an expired trial with a later cancellation does not hide an older paid subscription', async () => {
  await subscribe({ user_id: 3, plan: 'pro', provider_status: 'active' })
  await subscribe({ user_id: 3, plan: 'pro', provider_status: 'trialing', trial_ends_at: '2000-01-01 00:00:00', ends_at: '2099-01-01 00:00:00' })
  expect(await entitlements({ id: 3 })).toMatchObject({ status: 'active', planKey: 'pro' })
})

test('free allowances roll over at midnight UTC even with a warm cache', async () => {
  try {
    setSystemTime(new Date('2031-12-31T23:59:58Z'))
    expect((await entitlements({ id: 1 })).periodStart?.toISOString()).toBe('2031-12-01T00:00:00.000Z')
    setSystemTime(new Date('2032-01-01T00:00:00Z'))
    expect((await entitlements({ id: 1 })).periodStart?.toISOString()).toBe('2032-01-01T00:00:00.000Z')
  }
  finally {
    setSystemTime()
    invalidateEntitlements()
  }
})
