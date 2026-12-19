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
  // Invoice items by idempotency key, as Stripe answers a repeated create with the first item.
  items: new Map<string, any>(),
  invoices: new Map<string, any>(),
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
  invoiceItems: {
    async create(params: any, options: { idempotencyKey: string }) {
      if (!account.items.has(options.idempotencyKey))
        account.items.set(options.idempotencyKey, { id: `ii_${account.items.size + 1}`, invoice: null, ...params })
      return account.items.get(options.idempotencyKey)
    },
    list(params: { customer: string, pending?: boolean }) {
      const found = [...account.items.values()].filter(item => item.customer === params.customer && (!params.pending || item.invoice === null))
      return { async* [Symbol.asyncIterator]() { yield* found } }
    },
  },
  invoices: {
    async create(params: any, options: { idempotencyKey: string }) {
      if (!account.invoices.has(options.idempotencyKey)) {
        const invoice = { id: `in_${account.invoices.size + 1}`, ...params }
        for (const item of account.items.values()) {
          if (item.customer === params.customer && item.invoice === null)
            item.invoice = invoice.id
        }
        account.invoices.set(options.idempotencyKey, invoice)
      }
      return account.invoices.get(options.idempotencyKey)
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
  account.items = new Map()
  account.invoices = new Map()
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

describe('invoiceOverageSlice()', () => {
  const perUnit = { id: 'price_sessions', product: 'prod_1', currency: 'usd', billing_scheme: 'per_unit', unit_amount: null, unit_amount_decimal: '0.15', tax_behavior: 'exclusive', transform_quantity: null } as any
  const slice = (usedBefore: number, usedThrough: number, name: string) => ({
    customer: 'cus_1', meter: 'sessions', limit: 100_000, usedBefore, usedThrough, slice: name, sliceEnd: new Date('2026-12-05T23:59:59Z'),
  })

  it('bills the units past the limit as an invoice item at the price, instead of a meter event Stripe would not invoice', async () => {
    const ledger = usage.memoryUsageReportLedger()
    const result = await usage.invoiceOverageSlice(slice(99_000, 101_500, '2026-12-05'), { price: perUnit, sliceStart: new Date('2026-12-05T00:00:00Z'), metadata: { team_id: '7' } }, ledger)
    expect(result).toMatchObject({ reported: 1_500, skipped: false, items: ['ii_1'] })
    const [item] = [...account.items.values()]
    expect(item).toMatchObject({ customer: 'cus_1', currency: 'usd', quantity: 1_500, period: { start: Date.parse('2026-12-05T00:00:00Z') / 1000, end: Date.parse('2026-12-05T23:59:59Z') / 1000 }, metadata: { team_id: '7', stacks_overage: expect.any(String) } })
    expect(item.price_data).toMatchObject({ currency: 'usd', product: 'prod_1', tax_behavior: 'exclusive' })
    expect(String(item.price_data.unit_amount_decimal)).toBe('0.15')
    expect(account.events.size).toBe(0)
  })

  it('shares the slice ledger with reportOverageSlice, so a slice is billed one way only, and is safe to re-run', async () => {
    const ledger = usage.memoryUsageReportLedger()
    await usage.reportOverageSlice(slice(99_000, 101_500, '2026-12-05'), ledger)
    expect(await usage.invoiceOverageSlice(slice(99_000, 101_500, '2026-12-05'), { price: perUnit }, ledger)).toEqual({ reported: 0, skipped: true, items: [] })
    expect(account.items.size).toBe(0)

    // A lost ledger write: the item's idempotency key is the slice, so Stripe answers with the first item.
    await usage.invoiceOverageSlice(slice(101_500, 102_000, '2026-12-06'), { price: perUnit }, usage.memoryUsageReportLedger())
    await usage.invoiceOverageSlice(slice(101_500, 102_000, '2026-12-06'), { price: perUnit }, usage.memoryUsageReportLedger())
    expect(account.items.size).toBe(1)
  })

  it('records a slice within the allowance without billing it, and finds a price by its lookup key', async () => {
    const ledger = usage.memoryUsageReportLedger()
    expect(await usage.invoiceOverageSlice(slice(10, 20, '2026-12-01'), { price: 'pro_sessions_overage' }, ledger)).toEqual({ reported: 0, skipped: false, items: [] })
    expect(ledger.entries()).toHaveLength(1)
    await createStripeProduct()
    expect((await usage.invoiceOverageSlice(slice(99_999, 100_003, '2026-12-02'), { price: 'pro_sessions_overage' }, ledger)).reported).toBe(3)
    await expect(usage.invoiceOverageSlice(slice(99_999, 100_003, '2026-12-03'), { price: 'no_such_price' }, ledger)).rejects.toThrow('lookup key')
  })

  it('splits graduated tiers by the units already billed in the period, with a flat amount once', () => {
    const graduated = { id: 'price_t', billing_scheme: 'tiered', tiers_mode: 'graduated', tiers: [{ up_to: 1_000, unit_amount: 2, flat_amount: null }, { up_to: null, unit_amount: 1, flat_amount: 500 }] } as any
    expect(usage.meteredLines(graduated, 900, 300)).toEqual([{ quantity: 100, unitAmount: '2' }, { quantity: 200, unitAmount: '1' }, { quantity: 1, unitAmount: '500', description: 'flat' }])
    expect(usage.meteredLines(graduated, 1_200, 50)).toEqual([{ quantity: 50, unitAmount: '1' }])
    expect(usage.meteredLines(graduated, 0, 0)).toEqual([])
    expect(() => usage.meteredLines({ ...graduated, tiers_mode: 'volume' }, 0, 1)).toThrow('volume')
    expect(() => usage.meteredLines({ ...perUnit, transform_quantity: { divide_by: 1000, round: 'up' } }, 0, 1)).toThrow('packages')
  })
})

describe('invoicePendingOverage()', () => {
  const perUnit = { id: 'price_sessions', product: 'prod_1', currency: 'usd', billing_scheme: 'per_unit', unit_amount_decimal: '0.15' } as any

  it('puts the pending overage items on one invoice, once, and does nothing without any', async () => {
    expect(await usage.invoicePendingOverage('cus_1')).toBeNull()
    const ledger = usage.memoryUsageReportLedger()
    const day = (name: string) => ({ customer: 'cus_1', meter: 'sessions', limit: 0, usedBefore: 0, usedThrough: 10, slice: name, sliceEnd: new Date('2026-12-05T23:59:59Z') })
    await usage.invoiceOverageSlice(day('a'), { price: perUnit }, ledger)
    await usage.invoiceOverageSlice(day('b'), { price: perUnit }, ledger)
    const invoice = await usage.invoicePendingOverage('cus_1', { automaticTax: true, metadata: { team_id: '7' } })
    expect(invoice).toMatchObject({ customer: 'cus_1', collection_method: 'charge_automatically', auto_advance: true, pending_invoice_items_behavior: 'include', automatic_tax: { enabled: true }, metadata: { team_id: '7' } })
    expect([...account.items.values()].every(item => item.invoice === invoice!.id)).toBe(true)
    expect(await usage.invoicePendingOverage('cus_1')).toBeNull()
    expect(account.invoices.size).toBe(1)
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

it('refuses a mixed pending invoice before it collects unrelated items', async () => {
  account.items.set('other', { id: 'ii_other', customer: 'cus_1', invoice: null, metadata: {} })
  expect(await usage.invoicePendingOverage('cus_1')).toBeNull()
  account.items.set('overage', { id: 'ii_usage', customer: 'cus_1', invoice: null, metadata: { stacks_overage: 'slice' } })
  await expect(usage.invoicePendingOverage('cus_1')).rejects.toThrow('unrelated')
  expect(account.invoices.size).toBe(0)
})

it('racing invoice and meter jobs share one overage slice', async () => {
  const ledger = usage.memoryUsageReportLedger()
  const slice = { customer: 'cus_1', meter: 'sessions', limit: 10, usedBefore: 0, usedThrough: 15, slice: 'a', sliceEnd: new Date() }
  const price = { id: 'price_sessions', product: 'prod_1', currency: 'usd', billing_scheme: 'per_unit', unit_amount: 10 } as any
  const results = await Promise.all([
    usage.invoiceOverageSlice(slice, { price }, ledger),
    usage.reportOverageSlice(slice, ledger),
  ])
  expect(account.items.size + account.events.size).toBe(1)
  expect(results.filter(result => result.skipped)).toHaveLength(1)
})

it('lets a queued reporter retry a failed delivery', async () => {
  const ledger = usage.memoryUsageReportLedger()
  const slice = { customer: 'cus_1', meter: 'sessions', limit: 10, usedBefore: 0, usedThrough: 15, slice: 'b', sliceEnd: new Date() }
  const results = await Promise.allSettled([
    usage.reportOverageSlice(slice, ledger, { report: async () => { throw new Error('offline') } }),
    usage.reportOverageSlice(slice, ledger),
  ])
  expect(results[0].status).toBe('rejected')
  expect(results[1]).toMatchObject({ status: 'fulfilled', value: { reported: 5, skipped: false } })
  expect(account.events.size).toBe(1)
})

it('keeps slices with invalid counters out of the ledger so a corrected job can retry', async () => {
  const ledger = usage.memoryUsageReportLedger()
  const slice = { customer: 'cus_1', meter: 'sessions', limit: 10, usedBefore: 15, usedThrough: 20, slice: 'a', sliceEnd: new Date() }
  for (const usedThrough of [Number.NaN, 14, 15.9, Number.MAX_SAFE_INTEGER + 1])
    await expect(usage.reportOverageSlice({ ...slice, usedThrough }, ledger)).rejects.toThrow(RangeError)
  expect(ledger.entries()).toEqual([])
  expect(account.events.size).toBe(0)
  expect(await usage.reportOverageSlice(slice, ledger)).toEqual({ reported: 5, skipped: false })
})

it('keeps a queued invoice from rebilling a meter event after its ledger write fails', async () => {
  const ledger = usage.memoryUsageReportLedger()
  const slice = { customer: 'cus_1', meter: 'sessions', limit: 10, usedBefore: 0, usedThrough: 15, slice: 'uncertain', sliceEnd: new Date() }
  const price = { id: 'price_sessions', product: 'prod_1', currency: 'usd', billing_scheme: 'per_unit', unit_amount: 10 } as any
  const add = ledger.add
  ledger.add = async () => { throw new Error('ledger offline') }
  const results = await Promise.allSettled([
    usage.reportOverageSlice(slice, ledger),
    usage.invoiceOverageSlice(slice, { price }, ledger),
  ])
  expect(results[0]).toMatchObject({ status: 'rejected', reason: new Error('ledger offline') })
  expect(account.events.size).toBe(1)
  expect(account.items.size).toBe(0)
  expect(results[1].status).toBe('rejected')
  ledger.add = add
  await expect(usage.invoiceOverageSlice(slice, { price }, ledger)).rejects.toThrow('meter')
  expect(await usage.reportOverageSlice(slice, ledger)).toEqual({ reported: 5, skipped: false })
  expect(account.events.size).toBe(1)
  expect((await usage.invoiceOverageSlice(slice, { price }, ledger)).skipped).toBe(true)
})

it('persists the invoice path across ledger instances after a partially billed tiered slice', async () => {
  const { acquireDbConfigLock, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')
  const release = await acquireDbConfigLock()
  const create = stripe.invoiceItems.create
  try {
    await ensureDatabaseConfigLoaded()
    initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: ':memory:', prefix: '' } } } })
    const slice = { customer: 'cus_1', meter: 'sessions', limit: 10, usedBefore: 0, usedThrough: 15, slice: crypto.randomUUID(), sliceEnd: new Date() }
    const price = {
      id: 'price_sessions', product: 'prod_1', currency: 'usd', billing_scheme: 'tiered', tiers_mode: 'graduated',
      tiers: [{ up_to: 2, unit_amount: 10 }, { up_to: null, unit_amount: 5 }],
    } as any
    stripe.invoiceItems.create = async (params, options) => {
      if (account.items.size)
        throw new Error('offline')
      return create(params, options)
    }
    await expect(usage.invoiceOverageSlice(slice, { price })).rejects.toThrow('offline')
    expect(account.items.size).toBe(1)
    await expect(usage.reportOverageSlice(slice)).rejects.toThrow('invoice')
    expect(account.events.size).toBe(0)

    stripe.invoiceItems.create = create
    expect((await usage.invoiceOverageSlice(slice, { price })).reported).toBe(5)
    expect(account.items.size).toBe(2)
    expect((await usage.reportOverageSlice(slice)).skipped).toBe(true)
  }
  finally {
    stripe.invoiceItems.create = create
    initializeDbConfig(actualConfig.config)
    release()
  }
})
