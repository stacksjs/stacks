import { afterEach, describe, expect, it } from 'bun:test'
import { config } from '@stacksjs/config'
import { assertSameOriginUrl } from '../src/billable/checkout'
import { memoryWebhookEventStore } from '../src/billable/webhook-events'
import { manageDestinationSubscription } from '../src/connect/subscription'
import { AdyenDriver, adyenSignature } from '../src/driver/adyen'
import { LemonSqueezyDriver } from '../src/driver/lemonsqueezy'
import { PaddleDriver } from '../src/driver/paddle'
import { StripeDriver } from '../src/driver/stripe'
import { terminalChargeState } from '../src/terminal'

describe('Wave 3 payments hardening', () => {
  const originalAppUrl = config.app.url
  const originalReturnOrigins = config.payment.checkoutReturnOrigins

  afterEach(() => {
    config.app.url = originalAppUrl
    config.payment.checkoutReturnOrigins = originalReturnOrigins
  })

  it('#54: Connect subscription feePercentFor accepts floating-point decimals like 2.3%, 4.1%, 1.15%, 19.99%', () => {
    for (const pct of [2.3, 4.1, 1.15, 19.99, 0.01, 100]) {
      expect(manageDestinationSubscription.feePercentFor({ platformFeePercent: pct })).toBe(pct)
    }
    expect(() => manageDestinationSubscription.feePercentFor({ platformFeePercent: 2.345 })).toThrow(/two decimal places/)
  })

  it('#78: terminalChargeState distinguishes requires_capture hold from settled succeeded', () => {
    expect(terminalChargeState({ id: 'pi_1', status: 'requires_capture' }).state).toBe('requires_capture')
    expect(terminalChargeState({ id: 'pi_1', status: 'succeeded' }).state).toBe('succeeded')
  })

  it('#70: assertSameOriginUrl fails closed when app.url and checkoutReturnOrigins are both unset', () => {
    config.app.url = ''
    config.payment.checkoutReturnOrigins = []
    expect(() => assertSameOriginUrl('https://evil.test/return', 'success_url')).toThrow(/Cannot verify|configure/)
  })

  it('#46: StripeDriver.verifyWebhook populates refundedTotal on charge.refunded', async () => {
    const driver = new StripeDriver({
      webhookSecret: 'whsec_test',
      operations: {
        constructEvent: async () => ({
          id: 'evt_refund_1',
          type: 'charge.refunded',
          data: {
            object: {
              id: 'ch_1',
              payment_intent: 'pi_1',
              amount: 2000,
              amount_refunded: 1500,
              currency: 'usd',
            },
            previous_attributes: {
              amount_refunded: 500,
            },
          },
        } as any),
      } as any,
    })

    const [event] = await driver.verifyWebhook({
      payload: '{}',
      headers: { 'stripe-signature': 't=1,v1=sig' },
    })
    expect(event!.amount).toEqual({ amount: 1000, currency: 'usd' })
    expect(event!.refundedTotal).toEqual({ amount: 1500, currency: 'usd' })
  })

  it('#65: PaddleDriver skips already-refunded line items on a second partial refund', async () => {
    const sent: Array<{ method: string, path: string, body: any }> = []
    const txId = 'txn_01hv8m0mnx3sj85e7gxc6kga03'
    const driver = new PaddleDriver({
      apiKey: 'pdl_test',
      environment: 'sandbox',
      appUrl: 'https://app.test',
    }, {
      fetch: (async (input: URL | string, init?: RequestInit) => {
        const url = new URL(String(input))
        sent.push({
          method: init?.method ?? 'GET',
          path: url.pathname,
          body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
        })
        if (url.pathname === `/transactions/${txId}`) {
          return Response.json({
            data: {
              id: txId,
              status: 'completed',
              currency_code: 'USD',
              details: {
                totals: { grand_total: '1500', currency_code: 'USD' },
                line_items: [
                  { id: 'item_1', totals: { total: '1000' } },
                  { id: 'item_2', totals: { total: '500' } },
                ],
              },
              adjustments: [
                {
                  id: 'adj_prev',
                  action: 'refund',
                  status: 'approved',
                  items: [{ item_id: 'item_1', type: 'full' }],
                },
              ],
            },
          })
        }
        return Response.json({
          data: {
            id: 'adj_new',
            action: 'refund',
            transaction_id: txId,
            status: 'pending_approval',
            totals: { total: '300', currency_code: 'USD' },
          },
        }, { status: 201 })
      }) as typeof globalThis.fetch,
    })

    await driver.refund(txId, { amount: { amount: 300, currency: 'usd' } })
    expect(sent[1]!.body.items).toEqual([
      { item_id: 'item_2', type: 'partial', amount: '300' },
    ])
  })

  it('#66: AdyenDriver verifies merchantAccountCode and uses pspReference for recurring AUTHORISATION', async () => {
    const hmacKey = '00112233445566778899AABBCCDDEEFF00112233445566778899AABBCCDDEEFF'
    const driver = new AdyenDriver({
      apiKey: 'k',
      merchantAccount: 'AcmeMerchant',
      hmacKey,
      environment: 'test',
      appUrl: 'https://app.test',
    })

    const buildPayload = (item: Record<string, any>) => {
      const signed = {
        ...item,
        additionalData: { hmacSignature: adyenSignature(item as any, hmacKey) },
      }
      return JSON.stringify({ notificationItems: [{ NotificationRequestItem: signed }] })
    }

    // Wrong merchantAccountCode must be rejected
    await expect(driver.verifyWebhook({
      payload: buildPayload({
        pspReference: 'psp_new_1',
        originalReference: 'psp_init_1',
        merchantAccountCode: 'OtherMerchant',
        merchantReference: 'order-1',
        amount: { value: 1000, currency: 'USD' },
        eventCode: 'AUTHORISATION',
        success: 'true',
      }),
      headers: {},
    })).rejects.toThrow(/merchantAccountCode/)

    // Recurring AUTHORISATION must reference pspReference (the new payment), not originalReference
    const [authEvent] = await driver.verifyWebhook({
      payload: buildPayload({
        pspReference: 'psp_new_1',
        originalReference: 'psp_init_1',
        merchantAccountCode: 'AcmeMerchant',
        merchantReference: 'order-1',
        amount: { value: 1000, currency: 'USD' },
        eventCode: 'AUTHORISATION',
        success: 'true',
      }),
      headers: {},
    })
    expect(authEvent!.reference).toBe('psp_new_1')
  })

  it('#80: LemonSqueezyDriver rejects fractional unitAmount even when unitAmount * quantity is an integer', async () => {
    const driver = new LemonSqueezyDriver({
      apiKey: 'ls_test',
      storeId: '1',
      customPriceVariantId: 'var_1',
      appUrl: 'https://app.test',
    }, {
      fetch: (async () => Response.json({ data: { id: '1', attributes: { currency: 'USD' } } })) as typeof globalThis.fetch,
    })

    await expect(driver.checkout(
      { id: 1, email: 'a@b.test', name: 'Test' },
      {
        mode: 'payment',
        currency: 'usd',
        lines: [{ name: 'Widget', unitAmount: 0.5, quantity: 2 }],
        successUrl: 'https://app.test/ok',
      },
    )).rejects.toThrow(/unitAmount must be a positive safe integer/)
  })

  it('#80: StripeDriver.checkout validates non-integer or zero line quantities', async () => {
    const driver = new StripeDriver({
      operations: {
        customer: async () => ({ id: 'cus_1' } as any),
      } as any,
    })
    await expect(driver.checkout(
      { id: 1, email: 'a@b.test', name: 'Test' },
      {
        mode: 'payment',
        currency: 'usd',
        lines: [{ price: 'price_1', quantity: 0 }],
        successUrl: 'https://app.test/ok',
      },
    )).rejects.toThrow(/quantity must be a positive safe integer/)
  })

  it('#67: webhook event store claim lease expires so retries reclaim crashed handlers', async () => {
    let clock = 1_000_000
    const store = memoryWebhookEventStore({ leaseMs: 1000, now: () => clock })
    expect(await store.claim!('evt_crash_1')).toBe(true)
    expect(await store.claim!('evt_crash_1')).toBe(false)
    // Simulate worker crash + lease expiry without calling complete()
    clock += 1500
    expect(await store.claim!('evt_crash_1')).toBe(true)
    await store.complete!('evt_crash_1')
    // Once finalized, stays deduplicated past lease window
    clock += 5000
    expect(await store.claim!('evt_crash_1')).toBe(false)
  })
})
