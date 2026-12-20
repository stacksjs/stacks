import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { LemonSqueezyDriver } from '../src/driver/lemonsqueezy'
import { PaddleDriver } from '../src/driver/paddle'
import { PaymentUnsupportedError } from '../src/driver/types'

interface RecordedUpdate {
  subId: string
  params: Record<string, unknown>
  options?: Record<string, unknown>
}

let mockSubscription = {
  id: 'sub_123',
  status: 'active',
  items: {
    data: [
      { id: 'si_seats', price: { id: 'price_pro', recurring: { usage_type: 'licensed' } }, quantity: 3 },
      { id: 'si_addon', price: { id: 'price_addon', recurring: { usage_type: 'licensed' } }, quantity: 1 },
    ],
  },
}

const recordedUpdates: RecordedUpdate[] = []

const realStripeModule = { ...await import('../src/drivers/stripe') }
mock.module('../src/drivers/stripe', () => ({
  ...realStripeModule,
  stripe: {
    subscriptions: {
      retrieve: async (id: string) => ({ ...mockSubscription, id }),
      update: async (subId: string, params: Record<string, unknown>, options?: Record<string, unknown>) => {
        recordedUpdates.push({ subId, params, options })
        return { ...mockSubscription, id: subId, updatedParams: params }
      },
    },
  },
}))

afterAll(() => {
  mock.module('../src/drivers/stripe', () => realStripeModule)
})

const {
  addPrice,
  applyCoupon,
  applyPromotionCode,
  decrementQuantity,
  downloadInvoice,
  endTrial,
  extendTrial,
  formatInvoiceCurrency,
  hasExpiredGenericTrial,
  incrementAndInvoice,
  incrementQuantity,
  manageSubscription,
  onGenericTrial,
  removeCoupon,
  removePrice,
  renderInvoiceHtml,
  renderInvoicePdfBuffer,
  swapPrices,
  trialEndsAt,
  updateQuantity,
} = await import('../src/billable')

describe('Payments Cashier Parity: Seat / Quantity Management', () => {
  beforeEach(() => {
    recordedUpdates.length = 0
    mockSubscription = {
      id: 'sub_123',
      status: 'active',
      items: {
        data: [
          { id: 'si_seats', price: { id: 'price_pro', recurring: { usage_type: 'licensed' } }, quantity: 3 },
          { id: 'si_addon', price: { id: 'price_addon', recurring: { usage_type: 'licensed' } }, quantity: 1 },
        ],
      },
    }
  })

  it('incrementQuantity, decrementQuantity, updateQuantity, and incrementAndInvoice support proration, noProrate, and priceId', async () => {
    await incrementQuantity('sub_123', 2)
    expect(recordedUpdates[0].params).toEqual({
      items: [{ id: 'si_seats', quantity: 5 }],
      proration_behavior: 'create_prorations',
    })

    await decrementQuantity('sub_123', 1, { noProrate: true })
    expect(recordedUpdates[1].params).toEqual({
      items: [{ id: 'si_seats', quantity: 2 }],
      proration_behavior: 'none',
    })

    await updateQuantity('sub_123', 10, { priceId: 'price_addon', proration: 'create_prorations' })
    expect(recordedUpdates[2].params).toEqual({
      items: [{ id: 'si_addon', quantity: 10 }],
      proration_behavior: 'create_prorations',
    })

    await incrementAndInvoice('sub_123', 4)
    expect(recordedUpdates[3].params).toEqual({
      items: [{ id: 'si_seats', quantity: 7 }],
      proration_behavior: 'always_invoice',
    })

    // Also attached onto manageSubscription
    expect(typeof manageSubscription.incrementQuantity).toBe('function')
    expect(typeof manageSubscription.decrementQuantity).toBe('function')
    expect(typeof manageSubscription.updateQuantity).toBe('function')
    expect(typeof manageSubscription.incrementAndInvoice).toBe('function')
  })

  it('rejects invalid seat quantities or decrementing below 1', async () => {
    await expect(updateQuantity('sub_123', 0)).rejects.toThrow(TypeError)
    await expect(decrementQuantity('sub_123', 3)).rejects.toThrow(/below 1/)
    await expect(incrementQuantity('sub_123', 1, { priceId: 'price_unknown' })).rejects.toThrow(/does not contain price/)
  })
})

describe('Payments Cashier Parity: Generic User-Level & Subscription Trials', () => {
  beforeEach(() => {
    recordedUpdates.length = 0
  })

  it('evaluates onGenericTrial, hasExpiredGenericTrial, and trialEndsAt across Date, ISO string, Unix seconds, and null', () => {
    const now = new Date('2026-06-15T12:00:00Z')
    const future = new Date('2026-06-30T00:00:00Z')
    const past = new Date('2026-06-01T00:00:00Z')

    expect(onGenericTrial({ trial_ends_at: future }, now)).toBe(true)
    expect(hasExpiredGenericTrial({ trial_ends_at: future }, now)).toBe(false)
    expect(trialEndsAt({ trial_ends_at: future })?.toISOString()).toBe(future.toISOString())

    expect(onGenericTrial({ trial_ends_at: past.toISOString() }, now)).toBe(false)
    expect(hasExpiredGenericTrial({ trial_ends_at: past.toISOString() }, now)).toBe(true)

    const futureSeconds = Math.floor(future.getTime() / 1000)
    expect(onGenericTrial({ trialEndsAt: futureSeconds }, now)).toBe(true)

    expect(onGenericTrial({ trial_ends_at: null }, now)).toBe(false)
    expect(hasExpiredGenericTrial({ trial_ends_at: null }, now)).toBe(false)
    expect(trialEndsAt({})).toBeNull()
  })

  it('extendTrial and endTrial update Stripe subscriptions cleanly', async () => {
    const futureDate = new Date(Date.now() + 7 * 86_400_000)
    await extendTrial('sub_trial', futureDate)
    expect(recordedUpdates[0].params).toEqual({
      trial_end: Math.floor(futureDate.getTime() / 1000),
      proration_behavior: 'none',
    })

    await endTrial('sub_trial')
    expect(recordedUpdates[1].params).toEqual({ trial_end: 'now' })

    const pastDate = new Date(Date.now() - 86_400_000)
    await expect(extendTrial('sub_trial', pastDate)).rejects.toThrow(/in the future/)
  })
})

describe('Payments Cashier Parity: Active Subscription Coupons & Multi-Price Helpers', () => {
  beforeEach(() => {
    recordedUpdates.length = 0
    mockSubscription = {
      id: 'sub_multi',
      status: 'active',
      items: {
        data: [
          { id: 'si_base', price: { id: 'price_base', recurring: { usage_type: 'licensed' } }, quantity: 2 },
          { id: 'si_extra', price: { id: 'price_extra', recurring: { usage_type: 'licensed' } }, quantity: 1 },
        ],
      },
    }
  })

  it('applyCoupon, applyPromotionCode, and removeCoupon update subscription discounts', async () => {
    await applyCoupon('sub_multi', 'LAUNCH20')
    expect(recordedUpdates[0].params).toEqual({ discounts: [{ coupon: 'LAUNCH20' }] })

    await applyPromotionCode('sub_multi', 'promo_abc')
    expect(recordedUpdates[1].params).toEqual({ discounts: [{ promotion_code: 'promo_abc' }] })

    await removeCoupon('sub_multi')
    expect(recordedUpdates[2].params).toEqual({ discounts: [] })
  })

  it('addPrice, removePrice, and swapPrices manage multi-price subscriptions', async () => {
    // Adding a new price appends it
    await addPrice('sub_multi', 'price_support', 2, { noProrate: true })
    expect(recordedUpdates[0].params).toEqual({
      items: [{ price: 'price_support', quantity: 2 }],
      proration_behavior: 'none',
    })

    // Adding an already-present price increments its quantity
    await addPrice('sub_multi', 'price_base', 3)
    expect(recordedUpdates[1].params).toEqual({
      items: [{ id: 'si_base', quantity: 5 }],
      proration_behavior: 'create_prorations',
    })

    // Removing one of multiple prices marks it deleted
    await removePrice('sub_multi', 'price_extra')
    expect(recordedUpdates[2].params).toEqual({
      items: [{ id: 'si_extra', deleted: true }],
      proration_behavior: 'create_prorations',
    })

    // Swapping preserves matching item IDs, deletes removed items, and adds new prices
    await swapPrices('sub_multi', [{ price: 'price_base', quantity: 4 }, 'price_enterprise'], { proration: 'always_invoice' })
    expect(recordedUpdates[3].params).toEqual({
      items: [
        { id: 'si_base', price: 'price_base', quantity: 4 },
        { id: 'si_extra', deleted: true },
        { price: 'price_enterprise' },
      ],
      proration_behavior: 'always_invoice',
    })

    // A price named without a quantity keeps its item's quantity, and a
    // metered item is sent no quantity, which Stripe refuses on one.
    mockSubscription.items.data = [
      { id: 'si_base', price: { id: 'price_base', recurring: { usage_type: 'licensed' } }, quantity: 12 },
      { id: 'si_api', price: { id: 'price_api', recurring: { usage_type: 'metered' } } },
    ]
    await swapPrices('sub_multi', ['price_base', 'price_api'])
    expect(recordedUpdates[4].params.items).toEqual([
      { id: 'si_base', price: 'price_base', quantity: 12 },
      { id: 'si_api', price: 'price_api' },
    ])

    // Refuses to remove the last remaining price
    mockSubscription.items.data = [mockSubscription.items.data[0]]
    await expect(removePrice('sub_multi', 'price_base')).rejects.toThrow(/last remaining price/)
  })
})

describe('Payments Cashier Parity: Local HTML & Pure-TS PDF 1.4 Invoice Renderer', () => {
  const sampleInvoice = {
    id: 'inv_001',
    number: 'INV-2026-0042',
    date: new Date('2026-06-01T00:00:00Z'),
    dueDate: new Date('2026-06-15T00:00:00Z'),
    status: 'paid',
    currency: 'usd',
    customer: {
      name: 'Ada Lovelace',
      email: 'ada@analytical.io',
      address: '123 Engine Way, London',
      taxId: 'GB123456789',
    },
    items: [
      { description: 'Pro Plan (Monthly)', quantity: 3, unitAmount: 2900, amount: 8700 },
      { description: 'Priority Support Add-on', quantity: 1, unitAmount: 4900, amount: 4900 },
    ],
    discount: 1000,
    tax: 1260,
    notes: 'Thank you for upgrading!',
  }

  const vendor = {
    vendor: 'Stacks Cloud Inc.',
    product: 'Stacks SaaS',
    street: '500 Market St',
    location: 'San Francisco, CA 94105',
    email: 'billing@stacksjs.com',
    url: 'https://stacksjs.com',
    vat: 'US-99-1234567',
  }

  it('formats zero-decimal and two-decimal currencies accurately', () => {
    expect(formatInvoiceCurrency(13860, 'usd')).toBe('$138.60')
    expect(formatInvoiceCurrency(2500, 'jpy')).toBe('¥2,500')
    expect(formatInvoiceCurrency(2500, 'jpy', true)).toBe('JPY 2,500')
  })

  it('renderInvoiceHtml produces a complete, escaped HTML invoice document', () => {
    const html = renderInvoiceHtml(sampleInvoice, vendor)
    expect(html).toContain('<!DOCTYPE html>')
    expect(html).toContain('Stacks Cloud Inc.')
    expect(html).toContain('INV-2026-0042')
    expect(html).toContain('Ada Lovelace')
    expect(html).toContain('Pro Plan (Monthly)')
    expect(html).toContain('$136.00') // subtotal
    expect(html).toContain('-$10.00') // discount
    expect(html).toContain('$12.60') // tax
    expect(html).toContain('$138.60') // total
  })

  it('renderInvoicePdfBuffer and downloadInvoice produce a valid PDF 1.4 binary with accurate xref offsets', async () => {
    const pdfBytes = renderInvoicePdfBuffer(sampleInvoice, vendor)
    expect(pdfBytes).toBeInstanceOf(Uint8Array)
    const text = new TextDecoder('latin1').decode(pdfBytes)

    // Structural PDF 1.4 verification
    expect(text.startsWith('%PDF-1.4\n')).toBe(true)
    expect(text).toContain('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>')
    expect(text).toContain('/BaseFont /Helvetica-Bold')
    expect(text).toContain('Stacks Cloud Inc.')
    expect(text).toContain('INV-2026-0042')
    expect(text).toContain('Ada Lovelace')
    expect(text).toContain('Pro Plan \\(Monthly\\)')
    expect(text).toContain('$138.60')
    expect(text).toContain('trailer\n<< /Size 7 /Root 1 0 R >>')
    expect(text.endsWith('%%EOF\n')).toBe(true)

    // Verify startxref offset points directly to "xref"
    const startXrefMatch = text.match(/startxref\n(\d+)\n%%EOF/)
    expect(startXrefMatch).not.toBeNull()
    const xrefOffset = Number(startXrefMatch![1])
    expect(text.slice(xrefOffset, xrefOffset + 4)).toBe('xref')

    // Verify downloadInvoice HTTP Response headers & body
    const res = downloadInvoice(sampleInvoice, vendor)
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('application/pdf')
    expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="invoice-INV-2026-0042.pdf"')
    const body = new Uint8Array(await res.arrayBuffer())
    expect(body.byteLength).toBe(pdfBytes.byteLength)
  })
})

describe('Payments Cashier Parity: Paddle & Lemon Squeezy Drivers', () => {
  it('PaddleDriver supports createBillingPortalSession, listInvoices, updateSubscriptionQuantity, applyCoupon, and accurate capabilities', async () => {
    const calls: Array<{ method: string, path: string, body?: unknown }> = []
    const mockFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method || 'GET').toUpperCase()
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ method, path: url.pathname + url.search, body })

      if (method === 'GET' && url.pathname === '/customers') {
        return new Response(JSON.stringify({ data: [{ id: 'ctm_01aaaaaaaaaaaaaaaaaaaaaaaa', email: 'ada@example.com', name: 'Ada' }] }), { status: 200 })
      }
      if (method === 'POST' && url.pathname.endsWith('/portal-sessions')) {
        return new Response(JSON.stringify({
          data: {
            id: 'cpls_1',
            customer_id: 'ctm_01aaaaaaaaaaaaaaaaaaaaaaaa',
            urls: { general: { overview: 'https://customer-portal.paddle.com/cpl_123' } },
          },
        }), { status: 201 })
      }
      if (method === 'GET' && url.pathname === '/transactions') {
        return new Response(JSON.stringify({
          data: [
            {
              id: 'txn_01aaaaaaaaaaaaaaaaaaaaaaaa',
              status: 'completed',
              invoice_number: 'PAD-1001',
              created_at: '2026-05-01T10:00:00Z',
              currency_code: 'USD',
              details: { totals: { grand_total: '4900', currency_code: 'USD' } },
            },
          ],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname === '/subscriptions/sub_pad_1') {
        return new Response(JSON.stringify({
          data: {
            id: 'sub_pad_1',
            status: 'active',
            items: [{ price: { id: 'pri_pro', unit_price: { amount: '1500', currency_code: 'USD' } }, quantity: 2 }],
          },
        }), { status: 200 })
      }
      if (method === 'PATCH' && url.pathname === '/subscriptions/sub_pad_1') {
        return new Response(JSON.stringify({
          data: {
            id: 'sub_pad_1',
            status: 'active',
            items: [{ price: { id: 'pri_pro', unit_price: { amount: '1500', currency_code: 'USD' } }, quantity: 5 }],
          },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ error: { detail: `Unexpected ${method} ${url.pathname}` } }), { status: 404 })
    }) as typeof fetch

    const paddle = new PaddleDriver({ apiKey: 'pdl_sdbx_apikey_test', environment: 'sandbox' }, { fetch: mockFetch })
    expect(paddle.capabilities.has('billingPortal')).toBe(true)
    expect(paddle.capabilities.has('invoices')).toBe(true)
    expect(paddle.capabilities.has('subscriptionQuantity')).toBe(true)
    expect(paddle.capabilities.has('coupons')).toBe(true)

    const payer = { id: 1, email: 'ada@example.com', name: 'Ada' }
    const portal = await paddle.createBillingPortalSession(payer)
    expect(portal.url).toBe('https://customer-portal.paddle.com/cpl_123')

    const invoices = await paddle.listInvoices(payer)
    expect(invoices).toHaveLength(1)
    expect(invoices[0]).toMatchObject({ id: 'txn_01aaaaaaaaaaaaaaaaaaaaaaaa', number: 'PAD-1001', total: { amount: 4900, currency: 'usd' } })

    const updatedQty = await paddle.updateSubscriptionQuantity('sub_pad_1', 5, { proration: 'none' })
    expect(updatedQty.id).toBe('sub_pad_1')
    const patchQty = calls.find(c => c.method === 'PATCH' && (c.body as Record<string, unknown>)?.items)
    expect(patchQty?.body).toEqual({
      items: [{ price_id: 'pri_pro', quantity: 5 }],
      proration_billing_mode: 'do_not_bill',
    })

    await paddle.applyCoupon('sub_pad_1', 'dsc_01promo', { effectiveFrom: 'immediately' })
    const patchCoupon = calls.find(c => c.method === 'PATCH' && (c.body as Record<string, unknown>)?.discount)
    expect(patchCoupon?.body).toEqual({
      discount: { id: 'dsc_01promo', effective_from: 'immediately' },
    })
  })

  it('LemonSqueezyDriver supports createBillingPortalSession, listInvoices, updateSubscriptionQuantity, checkout discountCode, and accurate capabilities', async () => {
    const calls: Array<{ method: string, path: string, body?: unknown }> = []
    const mockFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method || 'GET').toUpperCase()
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ method, path: url.pathname + url.search, body })

      if (method === 'GET' && url.pathname === '/v1/customers') {
        return new Response(JSON.stringify({
          data: [{
            type: 'customers',
            id: 'cust_ls_1',
            attributes: {
              email: 'ada@example.com',
              name: 'Ada',
              urls: { customer_portal: 'https://store.lemonsqueezy.com/billing?expires=999' },
            },
          }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname === '/v1/subscription-invoices') {
        return new Response(JSON.stringify({
          data: [{
            type: 'subscription-invoices',
            id: 'sinv_77',
            attributes: {
              status: 'paid',
              currency: 'USD',
              total: 2900,
              created_at: '2026-05-10T00:00:00Z',
              urls: { invoice_url: 'https://store.lemonsqueezy.com/invoices/sinv_77' },
            },
          }],
          meta: { page: { lastPage: 1 } },
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname === '/v1/subscriptions/sub_ls_1') {
        return new Response(JSON.stringify({
          data: {
            type: 'subscriptions',
            id: 'sub_ls_1',
            attributes: {
              status: 'active',
              variant_id: 99,
              variant_name: 'Team',
              first_subscription_item: { id: 555, quantity: 2 },
            },
          },
        }), { status: 200 })
      }
      if (method === 'PATCH' && url.pathname === '/v1/subscription-items/555') {
        return new Response(JSON.stringify({
          data: { type: 'subscription-items', id: '555', attributes: { quantity: 6 } },
        }), { status: 200 })
      }
      if (method === 'POST' && url.pathname === '/v1/checkouts') {
        return new Response(JSON.stringify({
          data: { type: 'checkouts', id: 'chk_1', attributes: { url: 'https://store.lemonsqueezy.com/checkout/chk_1', expires_at: null } },
        }), { status: 201 })
      }
      return new Response(JSON.stringify({ errors: [{ detail: `Unexpected ${method} ${url.pathname}` }] }), { status: 404 })
    }) as typeof fetch

    const ls = new LemonSqueezyDriver({ apiKey: 'ls_test_key', storeId: '42', appUrl: 'https://app.test' }, { fetch: mockFetch })
    expect(ls.capabilities.has('billingPortal')).toBe(true)
    expect(ls.capabilities.has('invoices')).toBe(true)
    expect(ls.capabilities.has('subscriptionQuantity')).toBe(true)
    expect(ls.capabilities.has('coupons')).toBe(false)

    const payer = { id: 1, email: 'ada@example.com', name: 'Ada' }
    const portal = await ls.createBillingPortalSession(payer)
    expect(portal.url).toBe('https://store.lemonsqueezy.com/billing?expires=999')

    const invoices = await ls.listInvoices(payer)
    expect(invoices).toHaveLength(1)
    expect(invoices[0]).toMatchObject({
      id: 'sinv_77',
      status: 'paid',
      total: { amount: 2900, currency: 'usd' },
      invoiceUrl: 'https://store.lemonsqueezy.com/invoices/sinv_77',
    })

    await ls.updateSubscriptionQuantity('sub_ls_1', 6, { proration: 'always_invoice' })
    const patchCall = calls.find(c => c.method === 'PATCH' && c.path === '/v1/subscription-items/555')
    expect(patchCall?.body).toEqual({
      data: {
        type: 'subscription-items',
        id: '555',
        attributes: { quantity: 6, invoice_immediately: true },
      },
    })

    // Discount code passed at checkout
    await ls.checkout(payer, {
      mode: 'subscription',
      lines: [{ price: '99', quantity: 1 }],
      successUrl: 'https://app.test/done',
      discountCode: 'SAVE25',
    })
    const checkoutCall = calls.find(c => c.method === 'POST' && c.path === '/v1/checkouts')
    const checkoutAttrs = (checkoutCall?.body as { data: { attributes: { checkout_data: Record<string, unknown> } } }).data.attributes
    expect(checkoutAttrs.checkout_data.discount_code).toBe('SAVE25')

    // Post-checkout applyCoupon explicitly reports unsupported
    await expect(ls.applyCoupon('sub_ls_1', 'SAVE25')).rejects.toBeInstanceOf(PaymentUnsupportedError)
  })
})
