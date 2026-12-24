import type Stripe from 'stripe'
import { describe, expect, it } from 'bun:test'
import { checkoutOutcome, checkoutShippingDetails } from '../src/checkout-outcome'
import { StripeDriver } from '../src/driver/stripe'
import type { StripeOperations } from '../src/driver/stripe'
import { invoiceOutcome, invoicePeriod, invoiceSubscriptionId } from '../src/subscription-state'

function stubStripeDriver() {
  let capturedCheckoutParams: Stripe.Checkout.SessionCreateParams | undefined
  const ops: StripeOperations = {
    customer: async () => ({ id: 'cus_test_1', email: 'grower@example.com', name: 'Grower' }) as Stripe.Customer,
    createIntent: async () => { throw new Error('unused') },
    refund: async () => { throw new Error('unused') },
    createCheckout: async (_payer, params) => {
      capturedCheckoutParams = params
      return {
        id: 'cs_test_1',
        url: 'https://checkout.stripe.com/c/pay/cs_test_1',
        expires_at: 1800000000,
      } as Stripe.Checkout.Session
    },
    listPaymentMethods: async () => [],
    deletePaymentMethod: async () => ({}),
    subscribe: async () => { throw new Error('unused') },
    cancelSubscription: async () => { throw new Error('unused') },
    listSubscriptions: async () => [],
    constructEvent: async () => { throw new Error('unused') },
  }
  return {
    driver: new StripeDriver({ operations: ops }),
    getCheckoutParams: () => capturedCheckoutParams,
  }
}

describe('StripeDriver inline recurring checkout and shipping address collection', () => {
  it('maps inline recurring pricing, description, and shippingAddressCollection', async () => {
    const { driver, getCheckoutParams } = stubStripeDriver()
    const session = await driver.checkout({ id: 7, email: 'adopter@example.com' }, {
      mode: 'subscription',
      currency: 'EUR',
      successUrl: 'https://openfarm.ing/my-trees?ok=1',
      cancelUrl: 'https://openfarm.ing/trees/valencia-orange',
      lines: [
        {
          name: 'Valencia Orange Tree #12',
          description: '2 harvest shipments per year',
          unitAmount: 8900,
          quantity: 2,
          recurring: { interval: 'year', intervalCount: 1 },
        },
      ],
      shippingAddressCollection: {
        allowedCountries: ['de', 'nl', 'ES'],
      },
    })

    expect(session.id).toBe('cs_test_1')
    const params = getCheckoutParams()
    expect(params?.line_items).toEqual([
      {
        quantity: 2,
        price_data: {
          currency: 'eur',
          unit_amount: 8900,
          product_data: {
            name: 'Valencia Orange Tree #12',
            description: '2 harvest shipments per year',
          },
          recurring: {
            interval: 'year',
            interval_count: 1,
          },
        },
      },
    ])
    expect(params?.shipping_address_collection).toEqual({
      allowed_countries: ['DE', 'NL', 'ES'],
    })
  })

  it('rejects recurring inline line in payment mode and invalid shipping countries', async () => {
    const { driver } = stubStripeDriver()
    await expect(driver.checkout({ id: 7 }, {
      mode: 'payment',
      currency: 'eur',
      successUrl: 'https://example.com/ok',
      lines: [{ name: 'Box', unitAmount: 2500, quantity: 1, recurring: { interval: 'year' } }],
    })).rejects.toThrow('recurring pricing only applies to a subscription checkout')

    await expect(driver.checkout({ id: 7 }, {
      mode: 'subscription',
      currency: 'eur',
      successUrl: 'https://example.com/ok',
      lines: [{ name: 'Tree', unitAmount: 8900, quantity: 1, recurring: { interval: 'year', intervalCount: 0 } }],
    })).rejects.toThrow('intervalCount')

    await expect(driver.checkout({ id: 7 }, {
      mode: 'payment',
      currency: 'eur',
      successUrl: 'https://example.com/ok',
      lines: [{ name: 'Box', unitAmount: 2500, quantity: 1 }],
      shippingAddressCollection: { allowedCountries: [] },
    })).rejects.toThrow('non-empty')

    await expect(driver.checkout({ id: 7 }, {
      mode: 'payment',
      currency: 'eur',
      successUrl: 'https://example.com/ok',
      lines: [{ name: 'Box', unitAmount: 2500, quantity: 1 }],
      shippingAddressCollection: { allowedCountries: ['DEU'] },
    })).rejects.toThrow('2-letter ISO code')
  })
})

describe('checkoutShippingDetails and checkoutOutcome shipping extraction', () => {
  it('extracts shipping from basil+ collected_information.shipping_details', () => {
    const shipping = checkoutShippingDetails({
      collected_information: {
        shipping_details: {
          name: 'Ada Lovelace',
          address: {
            line1: 'Orchard Lane 4',
            line2: 'Apt 2B',
            postal_code: '10115',
            city: 'Berlin',
            state: 'BE',
            country: 'de',
          },
        },
      },
    })

    expect(shipping).toEqual({
      name: 'Ada Lovelace',
      address: {
        line1: 'Orchard Lane 4',
        line2: 'Apt 2B',
        city: 'Berlin',
        state: 'BE',
        postalCode: '10115',
        country: 'DE',
      },
      formatted: 'Ada Lovelace, Orchard Lane 4, Apt 2B, 10115 Berlin, BE, DE',
    })
  })

  it('falls back to legacy shipping_details and customer_details.address', () => {
    const legacy = checkoutShippingDetails({
      shipping_details: {
        name: 'Pieter Bakker',
        address: { line1: 'Kerkstraat 1', postal_code: '1017', city: 'Amsterdam', country: 'NL' },
      },
    })
    expect(legacy?.formatted).toBe('Pieter Bakker, Kerkstraat 1, 1017 Amsterdam, NL')

    const customerFallback = checkoutShippingDetails({
      customer_details: {
        name: 'Maria Soler',
        address: { line1: 'Calle Mayor 9', postal_code: '46001', city: 'Valencia', country: 'ES' },
      },
    })
    expect(customerFallback?.formatted).toBe('Maria Soler, Calle Mayor 9, 46001 Valencia, ES')
    expect(checkoutShippingDetails({})).toBeNull()
  })

  it('populates shipping on checkoutOutcome', () => {
    const outcome = checkoutOutcome({
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_live_123',
          mode: 'subscription',
          payment_status: 'paid',
          client_reference_id: 'adopt_9',
          subscription: 'sub_99',
          customer: 'cus_99',
          amount_total: 9500,
          currency: 'eur',
          metadata: { adoption_id: '9' },
          collected_information: {
            shipping_details: {
              name: 'Ada Lovelace',
              address: { line1: 'Orchard Lane 4', city: 'Berlin', postal_code: '10115', country: 'DE' },
            },
          },
        },
      },
    })

    expect(outcome?.status).toBe('paid')
    expect(outcome?.subscriptionId).toBe('sub_99')
    expect(outcome?.shipping?.formatted).toBe('Ada Lovelace, Orchard Lane 4, 10115 Berlin, DE')
  })
})

describe('invoiceSubscriptionId, invoicePeriod, and invoiceOutcome', () => {
  it('reads subscription id across basil+, legacy, and line-item payloads', () => {
    expect(invoiceSubscriptionId({
      parent: { subscription_details: { subscription: 'sub_basil_1' } },
    })).toBe('sub_basil_1')

    expect(invoiceSubscriptionId({
      parent: { subscription_details: { subscription: { id: 'sub_basil_obj' } } },
    })).toBe('sub_basil_obj')

    expect(invoiceSubscriptionId({ subscription: 'sub_legacy_1' })).toBe('sub_legacy_1')

    expect(invoiceSubscriptionId({
      lines: { data: [{ parent: { subscription_item_details: { subscription: 'sub_line_1' } } }] },
    })).toBe('sub_line_1')

    expect(invoiceSubscriptionId({})).toBeNull()
  })

  it('reads invoice periods preferring line item period over top-level period', () => {
    expect(invoicePeriod({
      period_start: 1700000000,
      period_end: 1702000000,
      lines: { data: [{ period: { start: 1704067200, end: 1735689600 } }] },
    })).toEqual({
      start: '2024-01-01T00:00:00.000Z',
      end: '2025-01-01T00:00:00.000Z',
    })

    expect(invoicePeriod({
      period_start: 1704067200,
      period_end: 1706745600,
    })).toEqual({
      start: '2024-01-01T00:00:00.000Z',
      end: '2024-02-01T00:00:00.000Z',
    })
  })

  it('normalizes invoice.paid and invoice.payment_failed events', () => {
    const paid = invoiceOutcome({
      type: 'invoice.paid',
      data: {
        object: {
          id: 'in_123',
          customer: 'cus_123',
          billing_reason: 'subscription_cycle',
          amount_paid: 8900,
          amount_due: 8900,
          currency: 'EUR',
          attempt_count: 1,
          hosted_invoice_url: 'https://invoice.stripe.com/i/acct/test',
          invoice_pdf: 'https://invoice.stripe.com/i/acct/test/pdf',
          parent: { subscription_details: { subscription: 'sub_tree_42' } },
          lines: { data: [{ period: { start: 1704067200, end: 1735689600 } }] },
        },
      },
    })

    expect(paid).toMatchObject({
      status: 'paid',
      invoiceId: 'in_123',
      subscriptionId: 'sub_tree_42',
      customerId: 'cus_123',
      billingReason: 'subscription_cycle',
      amountPaid: 8900,
      amountDue: 8900,
      currency: 'eur',
      periodStart: '2024-01-01T00:00:00.000Z',
      periodEnd: '2025-01-01T00:00:00.000Z',
      attemptCount: 1,
    })

    const failed = invoiceOutcome({
      type: 'invoice.payment_failed',
      data: {
        object: {
          id: 'in_456',
          customer: 'cus_123',
          subscription: 'sub_legacy_42',
          billing_reason: 'subscription_cycle',
          amount_paid: 0,
          amount_due: 8900,
          currency: 'eur',
          attempt_count: 2,
        },
      },
    })

    expect(failed?.status).toBe('payment_failed')
    expect(failed?.subscriptionId).toBe('sub_legacy_42')
    expect(failed?.attemptCount).toBe(2)

    expect(invoiceOutcome({ type: 'customer.subscription.updated', data: { object: { id: 'sub_1' } } })).toBeNull()
  })
})

describe('StripeDriver billingPortal, listInvoices, updateSubscriptionQuantity and applyCoupon', () => {
  it('supports portal sessions, invoice listing, quantity updates and coupons through the driver contract', async () => {
    let updatedQty: number | undefined
    let appliedCoupon: string | undefined
    const driver = new StripeDriver({
      operations: {
        customer: async () => ({ id: 'cus_portal_1', email: 'grower@example.com', name: 'Grower' }) as Stripe.Customer,
        createIntent: async () => { throw new Error('unused') },
        refund: async () => { throw new Error('unused') },
        createCheckout: async () => { throw new Error('unused') },
        listPaymentMethods: async () => [],
        deletePaymentMethod: async () => ({}),
        subscribe: async () => { throw new Error('unused') },
        cancelSubscription: async () => { throw new Error('unused') },
        listSubscriptions: async () => [],
        constructEvent: async () => { throw new Error('unused') },
        createBillingPortalSession: async (_customerId, opts) => ({
          id: 'bps_test_1',
          url: `https://billing.stripe.com/p/session/bps_test_1?ret=${encodeURIComponent(opts?.returnUrl ?? '')}`,
        }) as Stripe.BillingPortal.Session,
        listInvoices: async () => [{
          id: 'in_inv_1',
          number: 'INV-2026-001',
          status: 'paid',
          created: 1704067200,
          total: 8900,
          currency: 'eur',
          hosted_invoice_url: 'https://invoice.stripe.com/i/test',
          invoice_pdf: 'https://invoice.stripe.com/i/test/pdf',
        } as Stripe.Invoice],
        updateSubscriptionQuantity: async (subId, quantity) => {
          updatedQty = quantity
          return {
            id: subId,
            status: 'active',
            cancel_at_period_end: false,
            items: { data: [{ current_period_end: 1735689600, price: { id: 'price_1', currency: 'eur', unit_amount: 8900, recurring: { interval: 'year' } } }] },
          } as unknown as Stripe.Subscription
        },
        applyCoupon: async (subId, couponId) => {
          appliedCoupon = couponId
          return {
            id: subId,
            status: 'active',
            cancel_at_period_end: false,
            items: { data: [] },
          } as unknown as Stripe.Subscription
        },
      },
    })

    expect(driver.capabilities.has('billingPortal')).toBe(true)
    expect(driver.capabilities.has('invoices')).toBe(true)
    expect(driver.capabilities.has('subscriptionQuantity')).toBe(true)
    expect(driver.capabilities.has('coupons')).toBe(true)

    const portal = await driver.createBillingPortalSession({ id: 1 }, { returnUrl: 'https://openfarm.ing/my-trees' })
    expect(portal.id).toBe('bps_test_1')
    expect(portal.url).toContain('billing.stripe.com')

    const invoices = await driver.listInvoices({ id: 1 }, { limit: 10 })
    expect(invoices).toHaveLength(1)
    expect(invoices[0]).toMatchObject({
      id: 'in_inv_1',
      number: 'INV-2026-001',
      status: 'paid',
      total: { amount: 8900, currency: 'eur' },
    })

    const sub = await driver.updateSubscriptionQuantity('sub_1', 3)
    expect(updatedQty).toBe(3)
    expect(sub.status).toBe('active')

    const discounted = await driver.applyCoupon('sub_1', 'HARVEST20')
    expect(appliedCoupon).toBe('HARVEST20')
    expect(discounted.id).toBe('sub_1')

    await expect(driver.updateSubscriptionQuantity('sub_1', 0)).rejects.toThrow('positive safe integer')
    await expect(driver.applyCoupon('sub_1', '   ')).rejects.toThrow('non-empty')
    await expect(driver.listInvoices({ id: 1 }, { limit: 0 })).rejects.toThrow('positive safe integer')
  })
})
