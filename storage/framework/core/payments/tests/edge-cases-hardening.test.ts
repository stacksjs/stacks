import { describe, expect, test } from 'bun:test'
import { formatInvoiceCurrency } from '../src/billable/invoice-pdf'
import { hasExpiredGenericTrial, onGenericTrial, trialEndsAt } from '../src/billable/trials'
import { checkoutOutcome } from '../src/checkout-outcome'
import { checkoutLineItemsTotal, destinationFeeCents, destinationFeePercent, splitFee } from '../src/connect/destination'
import { connectRefundParams } from '../src/connect/refund'
import { invoiceTaxAmounts } from '../src/connect/tax'
import { AdyenDriver, adyenSignature, adyenSigningPayload } from '../src/driver/adyen'
import { LemonSqueezyDriver, lemonSqueezySignature } from '../src/driver/lemonsqueezy'
import { PaddleDriver, paddleSignature, parsePaddleSignature } from '../src/driver/paddle'
import { fromStripeAmount, refundedThisTime, toStripeAmount } from '../src/driver/stripe'
import { assertMoney, WebhookSignatureError } from '../src/driver/types'
import { idempotencyFingerprint, stacksIdempotencyKey } from '../src/idempotency'
import { subscriptionGrantsAccess, subscriptionPeriod } from '../src/subscription-state'

describe('@stacksjs/payments hardening — currency precision & IEEE 754', () => {
  test('formats 0-decimal, 2-decimal, 3-decimal currencies and guards non-finite amounts', () => {
    // 0-decimal currencies, by Stripe's table
    expect(formatInvoiceCurrency(1500, 'jpy')).toBe('¥1,500')
    expect(formatInvoiceCurrency(2500, 'krw', true)).toBe('KRW 2,500')
    expect(formatInvoiceCurrency(500, 'mga', true)).toBe('MGA 500')
    // Stripe writes ISK and UGX with two decimals (kr 750 is 75000), shown whole
    expect(formatInvoiceCurrency(75000, 'isk', true)).toBe('ISK 750')
    expect(formatInvoiceCurrency(500, 'ugx', true)).toBe('UGX 5')

    // 3-decimal currencies (BHD, KWD, OMR, JOD, TND) must divide by 1000, not 100
    expect(formatInvoiceCurrency(1500, 'bhd')).toBe('BHD 1.500')
    expect(formatInvoiceCurrency(12345, 'kwd', true)).toBe('KWD 12.345')
    expect(formatInvoiceCurrency(-500, 'omr')).toBe('-OMR 0.500')
    expect(formatInvoiceCurrency(1, 'jod')).toBe('JOD 0.001')

    // Non-finite amounts degrade safely to 0 instead of NaN / Infinity
    expect(formatInvoiceCurrency(Number.NaN, 'usd')).toBe('$0.00')
    expect(formatInvoiceCurrency(Number.POSITIVE_INFINITY, 'usd')).toBe('$0.00')
    expect(formatInvoiceCurrency(Number.NEGATIVE_INFINITY, 'jpy')).toBe('¥0')
  })

  test('assertMoney and toStripeAmount reject negative, float, NaN, Infinity, unsafe integer, and invalid currencies', () => {
    for (const badAmount of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, 1e20]) {
      expect(() => assertMoney({ amount: badAmount, currency: 'usd' })).toThrow(TypeError)
      expect(() => toStripeAmount({ amount: badAmount, currency: 'usd' })).toThrow(TypeError)
    }
    for (const badCurrency of ['', 'us', 'usdt', '123', 'US$']) {
      expect(() => assertMoney({ amount: 100, currency: badCurrency })).toThrow(TypeError)
    }

    // Stripe ISK/UGX scaling overflow check and MGA fractional refusal
    expect(toStripeAmount({ amount: 5, currency: 'isk' })).toBe(500)
    expect(fromStripeAmount(500, 'isk')).toEqual({ amount: 5, currency: 'isk' })
    expect(() => toStripeAmount({ amount: Number.MAX_SAFE_INTEGER, currency: 'isk' })).toThrow(RangeError)
    expect(() => toStripeAmount({ amount: 150, currency: 'mga' })).toThrow(TypeError)
    expect(toStripeAmount({ amount: 200, currency: 'mga' })).toBe(2)
  })

  test('destinationFeePercent, destinationFeeCents, and splitFee handle IEEE 754 drift and overflow safely', () => {
    // IEEE 754 `0.1 + 0.2 === 0.30000000000000004` snaps cleanly to 0.3%
    expect(destinationFeePercent({ feePercent: 0.1 + 0.2 })).toBe(0.3)
    expect(() => destinationFeePercent({ feePercent: 0.125 })).toThrow('two decimal places')

    // 18.4% of 375 = 68.99999999999999 -> snaps to 69 under floor
    expect(destinationFeeCents(375, { feePercent: 18.4, rounding: 'floor' })).toBe(69)
    expect(() => destinationFeeCents(100, { feeCents: 101 })).toThrow('exceeds')
    expect(() => destinationFeeCents(100, { feePercent: 100.1 })).toThrow('between 0 and 100')

    // splitFee exact sum conservation (positive, negative, all-zero fallback, overflow weights rejected)
    const pos = splitFee(100, { a: 1, b: 1, c: 1 })
    expect(pos.a + pos.b + pos.c).toBe(100)
    expect(pos).toEqual({ a: 34, b: 33, c: 33 })

    const neg = splitFee(-100, { a: 1, b: 1, c: 1 })
    expect(neg.a + neg.b + neg.c).toBe(-100)
    expect(neg).toEqual({ a: -34, b: -33, c: -33 })

    expect(splitFee(50, { a: 0, b: 0 }, 'b')).toEqual({ a: 0, b: 50 })
    expect(() => splitFee(100, { a: 1e308, b: 1e308 })).toThrow('overflows')
  })
})

describe('@stacksjs/payments hardening — webhook verification across providers', () => {
  test('Paddle verifyWebhook enforces timestamp tolerance, NaN tolerance fail-closed, key rotation, and malformed headers', async () => {
    const secret = 'pdl_ntfset_test_secret'
    const nowSec = 1_700_000_000
    const payload = JSON.stringify({
      event_id: 'evt_1',
      event_type: 'transaction.completed',
      data: { id: 'txn_1', details: { totals: { grand_total: '1999', currency_code: 'USD' } } },
    })

    const driver = new PaddleDriver({
      apiKey: 'pdl_sdbx_apikey_test',
      environment: 'sandbox',
      webhookSecret: secret,
      webhookTolerance: 5,
    }, { now: () => nowSec * 1000 })

    // Multiple h1 signatures (secret rotation): second matches
    const validSig = paddleSignature(nowSec - 5, payload, secret)
    const events = await driver.verifyWebhook({
      payload,
      headers: { 'Paddle-Signature': `ts=${nowSec - 5};h1=0000;h1=${validSig}` },
    })
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'payment.succeeded', amount: { amount: 1999, currency: 'usd' } })

    // Replay outside tolerance (+6s) rejected
    const staleSig = paddleSignature(nowSec - 6, payload, secret)
    await expect(driver.verifyWebhook({
      payload,
      headers: { 'Paddle-Signature': `ts=${nowSec - 6};h1=${staleSig}` },
    })).rejects.toThrow(WebhookSignatureError)

    // NaN or negative tolerance MUST fail closed (never silently disable replay protection)
    const nanDriver = new PaddleDriver({
      apiKey: 'pdl_sdbx_apikey_test',
      environment: 'sandbox',
      webhookSecret: secret,
      webhookTolerance: Number.NaN,
    }, { now: () => nowSec * 1000 })
    await expect(nanDriver.verifyWebhook({
      payload,
      headers: { 'Paddle-Signature': `ts=${nowSec};h1=${paddleSignature(nowSec, payload, secret)}` },
    })).rejects.toThrow(WebhookSignatureError)

    // Missing header, malformed header, and unsafe-integer timestamp rejected
    await expect(driver.verifyWebhook({ payload, headers: {} })).rejects.toThrow(WebhookSignatureError)
    expect(parsePaddleSignature('ts=999999999999999999999999;h1=abcd')).toBeNull()
    expect(parsePaddleSignature('ts=abc;h1=abcd')).toBeNull()
  })

  test('Adyen rejects non-hex HMAC keys, escapes colons/backslashes, and rejects any forged item in a batch', async () => {
    const item = {
      pspReference: 'PSP:1\\2',
      originalReference: '',
      merchantAccountCode: 'MyMerchant',
      merchantReference: 'order:42',
      amount: { value: 2500, currency: 'EUR' },
      eventCode: 'AUTHORISATION',
      success: 'true',
    }

    // Non-hex / odd-length HMAC key must throw instead of silently becoming a 0-byte key
    expect(() => adyenSignature(item, 'not-valid-hex!')).toThrow('hexadecimal')
    expect(() => adyenSignature(item, 'abc')).toThrow('hexadecimal')
    expect(() => adyenSignature(item, '')).toThrow('hexadecimal')

    // Fields joined raw, as Adyen's own HmacValidator does for notifications
    expect(adyenSigningPayload(item)).toBe('PSP:1\\2::MyMerchant:order:42:2500:EUR:AUTHORISATION:true')

    const hexKey = '00112233445566778899aabbccddeeff'
    const validSig = adyenSignature(item, hexKey)
    const driver = new AdyenDriver({
      apiKey: 'test-key',
      merchantAccount: 'MyMerchant',
      environment: 'test',
      hmacKey: hexKey,
    })

    // Batch with 1 valid + 1 forged item rejects the entire delivery
    const mixedBatch = JSON.stringify({
      notificationItems: [
        { NotificationRequestItem: { ...item, additionalData: { hmacSignature: validSig } } },
        { NotificationRequestItem: { ...item, pspReference: 'FORGED', additionalData: { hmacSignature: validSig } } },
      ],
    })
    await expect(driver.verifyWebhook({ payload: mixedBatch, headers: {} })).rejects.toThrow(WebhookSignatureError)
  })

  test('Lemon Squeezy verifies X-Signature timing-safely and maps order_refunded running total', async () => {
    const secret = 'ls_webhook_secret'
    const driver = new LemonSqueezyDriver({ apiKey: 'ls_key', storeId: '1', webhookSecret: secret })

    const payload = JSON.stringify({
      meta: { event_name: 'order_refunded', custom_data: { reference: 'ord_9' } },
      data: { id: '55', type: 'orders', attributes: { currency: 'USD', total: 5000, refunded_amount: 1500 } },
    })
    const sig = lemonSqueezySignature(payload, secret)

    const [event] = await driver.verifyWebhook({ payload, headers: { 'x-signature': sig } })
    expect(event).toMatchObject({
      type: 'refund.succeeded',
      amount: null,
      refundedTotal: { amount: 1500, currency: 'usd' },
      merchantReference: 'ord_9',
    })

    await expect(driver.verifyWebhook({ payload, headers: { 'x-signature': 'deadbeef' } })).rejects.toThrow(WebhookSignatureError)
    await expect(driver.verifyWebhook({ payload: '{bad', headers: { 'x-signature': lemonSqueezySignature('{bad', secret) } })).rejects.toThrow(WebhookSignatureError)
  })
})

describe('@stacksjs/payments hardening — idempotency, refunds, trials & subscriptions', () => {
  test('idempotencyFingerprint distinguishes Date timestamps, ignores key order & undefined, and caps long keys', () => {
    const d1 = idempotencyFingerprint({ at: new Date('2026-01-01T00:00:00Z'), a: 1, b: undefined })
    const d2 = idempotencyFingerprint({ at: new Date('2026-12-31T23:59:59Z'), a: 1 })
    const d1Reordered = idempotencyFingerprint({ a: 1, at: new Date('2026-01-01T00:00:00Z') })
    expect(d1).toBe(d1Reordered)
    expect(d1).not.toBe(d2)

    // Invalid Date does not throw
    expect(idempotencyFingerprint({ at: new Date('invalid') })).toBe(idempotencyFingerprint({ at: null }))

    // Overlong scope itself collapses cleanly under 255 chars
    const longScopeKey = stacksIdempotencyKey('s'.repeat(300), 'part-1')
    expect(longScopeKey.length).toBeLessThanOrEqual(255)
  })

  test('refundedThisTime, connectRefundParams, invoiceTaxAmounts, and checkoutLineItemsTotal reject invalid states', () => {
    expect(refundedThisTime({ amount_refunded: 500 }, { amount_refunded: 200 })).toBe(300)
    expect(refundedThisTime({ amount_refunded: 200 }, { amount_refunded: 500 })).toBe(0) // out-of-order clamped, never negative
    expect(refundedThisTime({ amount_refunded: Number.NaN }, { amount_refunded: 0 })).toBeUndefined()

    expect(() => connectRefundParams({ id: 'pi_1' }, { amount: 0 })).toThrow('positive whole number')
    expect(() => connectRefundParams({ id: 'pi_1' }, { amount: -100 })).toThrow('positive whole number')
    expect(() => connectRefundParams({ id: 'pi_1' }, { amount: 12.5 })).toThrow('positive whole number')
    expect(() => connectRefundParams({ id: 'pi_1' }, { amount: Number.NaN })).toThrow('positive whole number')

    expect(() => invoiceTaxAmounts({ total: 1100, total_excluding_tax: 1000, total_taxes: [{ amount: 50 }] })).toThrow('do not balance')
    expect(() => invoiceTaxAmounts({
      total: 1100,
      total_excluding_tax: 1000,
      total_taxes: [{ amount: 100 }],
      automatic_tax: { enabled: true, status: 'requires_location_inputs' },
    })).toThrow('not complete')

    expect(() => checkoutLineItemsTotal([{ price_data: { currency: 'usd', unit_amount: Number.MAX_SAFE_INTEGER, product_data: { name: 'A' } }, quantity: 2 }])).toThrow('safe integer')
  })

  test('subscription state, generic trial boundaries, and checkout outcomes handle every edge case', () => {
    expect(subscriptionGrantsAccess('active')).toBe(true)
    expect(subscriptionGrantsAccess('trialing')).toBe(true)
    for (const denied of ['past_due', 'canceled', 'incomplete', 'unpaid', 'paused', 'incomplete_expired', null, undefined, '']) {
      expect(subscriptionGrantsAccess(denied)).toBe(false)
    }

    expect(subscriptionPeriod({ current_period_start: 0, current_period_end: -5 })).toEqual({ start: null, end: null })
    expect(subscriptionPeriod({ items: { data: [{ current_period_start: 1_700_000_000, current_period_end: 1_702_592_000 }] } }))
      .toEqual({ start: '2023-11-14T22:13:20.000Z', end: '2023-12-14T22:13:20.000Z' })

    // Generic trial exact boundary: trialEndsAt === now is expired (not active)
    const now = new Date('2026-06-01T12:00:00Z')
    expect(onGenericTrial({ trial_ends_at: now }, now)).toBe(false)
    expect(hasExpiredGenericTrial({ trial_ends_at: now }, now)).toBe(true)
    expect(onGenericTrial({ trial_ends_at: Math.floor(now.getTime() / 1000) + 60 }, now)).toBe(true)
    expect(trialEndsAt({ trial_ends_at: Number.NaN })).toBeNull()

    // Checkout outcome: setup mode returns null even when payment_status is no_payment_required
    expect(checkoutOutcome({
      type: 'checkout.session.completed',
      data: { object: { id: 'cs_1', mode: 'setup', payment_status: 'no_payment_required' } },
    })).toBeNull()
    expect(checkoutOutcome({
      type: 'checkout.session.completed',
      data: { object: { id: 'cs_2', mode: 'payment', payment_status: 'unpaid', amount_total: 1000, currency: 'EUR' } },
    })?.status).toBe('processing')
  })
})
