import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test'

/*
 * stacksjs/stacks#3560: usage-based billing on Stripe. A fake account stands
 * in for Stripe, as in stripe-setup-idempotency.test.ts: meters, meter events
 * (deduplicated by identifier, as Stripe does) and metered prices.
 */

const account = {
  meters: [] as Array<{ id: string, event_name: string, status: string }>,
  events: new Map<string, { event_name: string, payload: { stripe_customer_id: string, value: string }, timestamp: number }>(),
  prices: [] as any[],
  products: [] as any[],
}

const stripe = {
  billing: {
    meters: {
      list() {
        return { async* [Symbol.asyncIterator]() { yield* account.meters } }
      },
      async create(params: any) {
        const meter = { id: `mtr_${account.meters.length + 1}`, event_name: params.event_name, status: 'active' }
        account.meters.push(meter)
        return meter
      },
    },
    meterEvents: {
      async create(params: any) {
        // Stripe keeps one event per identifier.
        if (!account.events.has(params.identifier))
          account.events.set(params.identifier, params)
        return { identifier: params.identifier }
      },
    },
  },
  products: {
    list() { return { async* [Symbol.asyncIterator]() { yield* account.products } } },
    async create(params: any) {
      const product = { id: `prod_${account.products.length + 1}`, name: params.name, active: true }
      account.products.push(product)
      return product
    },
  },
  prices: {
    async list(params: { lookup_keys?: string[] }) {
      return { data: account.prices.filter(p => p.lookup_key === params.lookup_keys?.[0]) }
    },
    async create(params: any) {
      const price = { id: `price_${account.prices.length + 1}`, ...params, active: true }
      account.prices.push(price)
      return price
    },
  },
}

const plans = [{
  key: 'pro',
  productName: 'Usage Pro',
  description: 'A metered plan',
  pricing: [
    { key: 'pro_monthly', price: 2900, interval: 'month' as const, currency: 'usd' },
    { key: 'pro_requests', price: 1, interval: 'month' as const, currency: 'usd', meter: 'api_requests' },
    { key: 'pro_requests_tiered', price: 0, interval: 'month' as const, currency: 'usd', meter: 'api_requests', tiers: [{ upTo: 100_000, unitAmount: 2 }, { upTo: null, unitAmount: 1 }] },
    // $1.50 per 1,000 sessions: 0.15 cents a session.
    { key: 'pro_sessions_overage', price: 0.15, interval: 'month' as const, currency: 'usd', meter: 'sessions' },
  ],
  limits: { requests: 100_000 },
  overage: { requests: { meter: 'api_requests', priceKey: 'pro_requests' } },
}]

const actualConfig = { ...await import('@stacksjs/config') }
const actualPayments = { ...await import('@stacksjs/payments') }
mock.module('@stacksjs/config', () => ({ ...actualConfig, saas: { plans } }))
mock.module('@stacksjs/payments', () => ({ ...actualPayments, stripe }))
afterAll(() => {
  mock.module('@stacksjs/config', () => actualConfig)
  mock.module('@stacksjs/payments', () => actualPayments)
})

const usage = await import('../src/billable/usage')
const { createStripeProduct } = await import('../src/billable/setup-products')
const { PaymentUnsupportedError } = await import('../src/driver/types')

beforeEach(() => {
  account.meters = []
  account.events = new Map()
  account.prices = []
  account.products = []
})

describe('metered prices from config', () => {
  it('creates the billing meter and the metered prices, per unit and tiered', async () => {
    const result = await createStripeProduct()
    expect(result.isErr).toBeFalsy()
    expect(account.meters.map(m => m.event_name)).toEqual(['api_requests', 'sessions'])
    const metered = account.prices.find(p => p.lookup_key === 'pro_requests')
    expect(metered.recurring).toEqual({ interval: 'month', usage_type: 'metered', meter: 'mtr_1' })
    expect(metered.unit_amount).toBe(1)
    const tiered = account.prices.find(p => p.lookup_key === 'pro_requests_tiered')
    expect(tiered).toMatchObject({ billing_scheme: 'tiered', tiers_mode: 'graduated', tiers: [{ up_to: 100_000, unit_amount: 2 }, { up_to: 'inf', unit_amount: 1 }] })
    expect(tiered.unit_amount).toBeUndefined()

    // Re-running reuses the meter and every price, tiered ones included.
    await createStripeProduct()
    expect(account.meters).toHaveLength(2)
    expect(account.prices).toHaveLength(4)
  })

  it('sends a price below a cent per unit as a decimal amount, and reuses it on a re-run', async () => {
    const result = await createStripeProduct()
    expect(result.isErr).toBeFalsy()
    const overage = account.prices.find(p => p.lookup_key === 'pro_sessions_overage')
    // The SDK takes decimals as Stripe.Decimal and sends their exact string form.
    expect(String(overage.unit_amount_decimal)).toBe('0.15')
    expect(overage.unit_amount).toBeUndefined()
    const tiered = account.prices.find(p => p.lookup_key === 'pro_requests_tiered')
    expect(tiered.unit_amount_decimal).toBeUndefined()
    await createStripeProduct()
    expect(account.prices.filter(p => p.lookup_key === 'pro_sessions_overage')).toHaveLength(1)
  })

  it('replaces a tiered price whose tiers changed', async () => {
    await createStripeProduct()
    const before = account.prices.find(p => p.lookup_key === 'pro_requests_tiered')
    before.tiers = [{ up_to: 50_000, unit_amount: 2 }, { up_to: 'inf', unit_amount: 1 }]
    await createStripeProduct()
    expect(account.prices.filter(p => p.lookup_key === 'pro_requests_tiered' || p.transfer_lookup_key)).toHaveLength(2)
  })

  it('takes whole and fractional amounts, and refuses negative or over-precise ones', async () => {
    const { stripeUnitAmount } = await import('../src/billable/setup-products')
    expect(stripeUnitAmount(2900)).toEqual({ unit_amount: 2900 })
    expect(stripeUnitAmount(0.075)).toEqual({ unit_amount_decimal: '0.075' })
    expect(() => stripeUnitAmount(-1)).toThrow(RangeError)
    expect(() => stripeUnitAmount(Number.NaN)).toThrow(RangeError)
    expect(() => stripeUnitAmount(0.1234567890123)).toThrow('12 decimal places')
  })
})

describe('reportUsage()', () => {
  it('sends a meter event for the customer, and the same report twice is billed once', async () => {
    const at = new Date('2026-12-01T12:00:00Z')
    await usage.reportUsage({ stripe_id: 'cus_1' }, 'api_requests', 250, { timestamp: at })
    await usage.reportUsage({ stripe_id: 'cus_1' }, 'api_requests', 250, { timestamp: at })
    expect([...account.events.values()]).toEqual([expect.objectContaining({ event_name: 'api_requests', payload: { stripe_customer_id: 'cus_1', value: '250' }, timestamp: Math.floor(at.getTime() / 1000) })])
  })

  it('refuses a customer without a Stripe id, and a negative quantity', async () => {
    await expect(usage.reportUsage({ stripe_id: null }, 'api_requests', 1)).rejects.toThrow('stripe_id')
    await expect(usage.reportUsage('cus_1', 'api_requests', -1)).rejects.toThrow(RangeError)
  })
})

describe('reportOverageSlice()', () => {
  const slice = (usedBefore: number, usedThrough: number, name: string) => ({
    customer: 'cus_1', meter: 'api_requests', limit: 100_000, usedBefore, usedThrough, slice: name, sliceEnd: new Date('2026-12-02T00:00:00Z'),
  })

  it('reports only the units past the limit that accrued in the slice', () => {
    expect(usage.overageWithin(100, 50, 90)).toBe(0)
    expect(usage.overageWithin(100, 90, 130)).toBe(30)
    expect(usage.overageWithin(100, 130, 150)).toBe(20)
    expect(usage.overageWithin(null, 0, 1_000_000)).toBe(0)
  })

  it('is safe to re-run: a reported slice is skipped', async () => {
    const ledger = usage.memoryUsageReportLedger()
    expect(await usage.reportOverageSlice(slice(99_000, 101_500, '2026-12-01'), ledger)).toEqual({ reported: 1_500, skipped: false })
    expect(await usage.reportOverageSlice(slice(99_000, 101_500, '2026-12-01'), ledger)).toEqual({ reported: 0, skipped: true })
    expect(await usage.reportOverageSlice(slice(101_500, 102_000, '2026-12-02'), ledger)).toEqual({ reported: 500, skipped: false })
    expect([...account.events.values()].map(event => event.payload.value)).toEqual(['1500', '500'])
  })

  it('does not double-bill when the ledger write was lost: the event identifier is the slice', async () => {
    await usage.reportOverageSlice(slice(99_000, 101_500, '2026-12-01'), usage.memoryUsageReportLedger())
    await usage.reportOverageSlice(slice(99_000, 101_500, '2026-12-01'), usage.memoryUsageReportLedger())
    expect(account.events.size).toBe(1)
  })
})

describe('reportOverageSlice() with its own reporter', () => {
  it('sends the slice through the reporter it is given', async () => {
    const sent: Array<{ customer: unknown, meter: string, quantity: number, identifier?: string }> = []
    const report = async (customer: unknown, meter: string, quantity: number, options: { idempotencyKey?: string }) => {
      sent.push({ customer, meter, quantity, identifier: options.idempotencyKey })
    }
    const slice = { customer: 'cus_2', meter: 'api_requests', limit: 10, usedBefore: 5, usedThrough: 25, slice: '2026-12-03', sliceEnd: new Date('2026-12-04T00:00:00Z') }
    expect(await usage.reportOverageSlice(slice, usage.memoryUsageReportLedger(), { report })).toEqual({ reported: 15, skipped: false })
    expect(sent).toEqual([{ customer: 'cus_2', meter: 'api_requests', quantity: 15, identifier: expect.any(String) }])
    expect([...account.events.values()].some(event => event.payload.stripe_customer_id === 'cus_2')).toBe(false)
  })
})

describe('other drivers', () => {
  it('refuse usage billing with a typed error naming the driver', async () => {
    const live = actualConfig.config as unknown as { payment?: { driver?: string } }
    const before = live.payment
    live.payment = { ...before, driver: 'paddle' }
    try {
      await expect(usage.reportUsage('cus_1', 'api_requests', 1)).rejects.toBeInstanceOf(PaymentUnsupportedError)
      await expect(usage.reportUsage('cus_1', 'api_requests', 1)).rejects.toThrow('paddle')
    }
    finally {
      live.payment = before
    }
  })
})
