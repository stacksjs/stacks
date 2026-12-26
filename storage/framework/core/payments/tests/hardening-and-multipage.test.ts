import { describe, expect, test } from 'bun:test'
import { renderInvoicePdfBuffer } from '../src/billable/invoice-pdf'
import { itemsForPlan } from '../src/billable/plan-change'
import { handleWebhookEvent, onWebhookEvent } from '../src/billable/webhook'
import { memoryWebhookEventStore } from '../src/billable/webhook-events'
import { AdyenDriver } from '../src/driver/adyen'
import { PaddleDriver } from '../src/driver/paddle'

describe('payments hardening: atomic webhook claim/release, line validation, seat preservation, multi-page PDF', () => {
  test('webhook claim() runs before handlers and release() unlocks retries on handler failure', async () => {
    const store = memoryWebhookEventStore()
    let invocations = 0
    let shouldFail = true

    const eventType = `custom.atomic_test_${Date.now()}`
    onWebhookEvent(eventType, async () => {
      invocations++
      if (shouldFail)
        throw new Error('transient downstream outage')
    })

    const makeEvent = (id: string) => ({ id, type: eventType, data: { object: {} } }) as any

    // First delivery fails -> claim must be released so retry succeeds
    const first = await handleWebhookEvent(makeEvent('evt_retry_1'), { store })
    expect(first.errors).toEqual(['transient downstream outage'])
    expect(invocations).toBe(1)
    expect(await store.has('evt_retry_1')).toBe(false)

    // Second delivery (retry) succeeds and stays claimed
    shouldFail = false
    const second = await handleWebhookEvent(makeEvent('evt_retry_1'), { store })
    expect(second.errors).toBeUndefined()
    expect(second.duplicate).toBeUndefined()
    expect(invocations).toBe(2)

    // Third delivery is deduplicated
    const third = await handleWebhookEvent(makeEvent('evt_retry_1'), { store })
    expect(third.duplicate).toBe(true)
    expect(invocations).toBe(2)

    // Direct store.claim() atomicity across simulated parallel workers
    const claims = await Promise.all(
      Array.from({ length: 10 }, () => store.claim!('evt_race_1')),
    )
    expect(claims.filter(Boolean)).toHaveLength(1)
  })

  test('an event another process is still handling is asked for again, not acknowledged', async () => {
    const store = memoryWebhookEventStore()
    let invocations = 0
    const eventType = `custom.in_flight_${Date.now()}`
    onWebhookEvent(eventType, () => { invocations++ })
    const event = { id: 'evt_elsewhere', type: eventType, data: { object: {} } } as any

    // The other process claims it, and has not finished.
    expect(await store.claim!(event.id)).toBe(true)
    const early = await handleWebhookEvent(event, { store })
    expect(early).toMatchObject({ handled: false, inProgress: true })
    expect(early.errors).toHaveLength(1)
    expect(early.duplicate).toBeUndefined()

    // It fails: the retry the error bought runs the handlers.
    await store.release!(event.id)
    expect((await handleWebhookEvent(event, { store })).errors).toBeUndefined()
    expect(invocations).toBe(1)
    expect((await handleWebhookEvent(event, { store })).duplicate).toBe(true)
  })

  test('Adyen & Paddle reject negative/zero/fractional quantities and negative/non-integer unitAmounts', async () => {
    const adyen = new AdyenDriver({
      apiKey: 'test-key',
      merchantAccount: 'TestMerchant',
      environment: 'test',
      appUrl: 'https://app.example.com',
    })
    const payer = { id: 1, email: 'buyer@example.com', name: 'Buyer' }

    await expect(adyen.checkout(payer, {
      mode: 'payment',
      currency: 'usd',
      successUrl: 'https://app.example.com/ok',
      lines: [{ name: 'Widget', unitAmount: 1000, quantity: 0 }],
    })).rejects.toThrow(/quantity/i)

    await expect(adyen.checkout(payer, {
      mode: 'payment',
      currency: 'usd',
      successUrl: 'https://app.example.com/ok',
      lines: [{ name: 'Widget', unitAmount: 1000, quantity: -2 }],
    })).rejects.toThrow(/quantity/i)

    await expect(adyen.checkout(payer, {
      mode: 'payment',
      currency: 'usd',
      successUrl: 'https://app.example.com/ok',
      lines: [{ name: 'Widget', unitAmount: -500, quantity: 1 }],
    })).rejects.toThrow(/unitAmount/i)

    await expect(adyen.checkout(payer, {
      mode: 'payment',
      currency: 'usd',
      successUrl: 'https://app.example.com/ok',
      lines: [{ name: 'Widget', unitAmount: 10.5, quantity: 1 }],
    })).rejects.toThrow(/unitAmount/i)

    const paddle = new PaddleDriver({
      apiKey: 'pdl_sdbx_apikey_test',
      environment: 'sandbox',
      appUrl: 'https://app.example.com',
    })

    await expect(paddle.checkout(payer, {
      mode: 'payment',
      currency: 'usd',
      successUrl: 'https://app.example.com/ok',
      lines: [{ price: 'pri_123', quantity: 0 }],
    })).rejects.toThrow(/quantity/i)

    await expect(paddle.checkout(payer, {
      mode: 'payment',
      currency: 'usd',
      successUrl: 'https://app.example.com/ok',
      lines: [{ name: 'Addon', unitAmount: -100, quantity: 1 }],
    })).rejects.toThrow(/unitAmount/i)

    await expect(paddle.checkout(payer, {
      mode: 'payment',
      currency: 'usd',
      successUrl: 'https://app.example.com/ok',
      lines: [{ name: 'Addon', unitAmount: 500, quantity: 1.5 }],
    })).rejects.toThrow(/quantity/i)
  })

  test('itemsForPlan preserves licensed seat quantity and marks superseded extra licensed items as deleted', () => {
    const current = [
      { id: 'si_primary', quantity: 7, price: { id: 'price_old_1', recurring: { usage_type: 'licensed' } } },
      { id: 'si_extra_licensed', quantity: 3, price: { id: 'price_old_2', recurring: { usage_type: 'licensed' } } },
      { id: 'si_metered_old', price: { id: 'price_meter_old', recurring: { usage_type: 'metered', meter: 'mtr_api' } } },
    ] as any[]

    const targetPrices = {
      pricingKey: 'starter-monthly',
      licensed: { id: 'price_new_licensed', recurring: { usage_type: 'licensed' } },
      metered: [],
    } as any

    const items = itemsForPlan(current, targetPrices)
    expect(items).toEqual([
      { id: 'si_primary', price: 'price_new_licensed', quantity: 7 },
      { id: 'si_extra_licensed', deleted: true },
      { id: 'si_metered_old', deleted: true },
    ])
  })

  test('renderInvoicePdfBuffer paginates 60 line items across multiple PDF pages without dropping any item', () => {
    const items = Array.from({ length: 60 }, (_, idx) => ({
      description: `Line Item #${idx + 1} - Consulting Service`,
      quantity: 1,
      unitAmount: 1000,
      amount: 1000,
    }))

    const pdfBytes = renderInvoicePdfBuffer(
      {
        id: 'inv_multi_001',
        number: 'INV-2026-0099',
        date: '2026-12-01',
        currency: 'usd',
        status: 'paid',
        items,
        subtotal: 60_000,
        tax: 0,
        total: 60_000,
        notes: 'Thank you for your large multi-page order.',
      },
      {
        vendor: 'Acme Corp',
        email: 'billing@acme.test',
      },
    )

    const pdfText = new TextDecoder().decode(pdfBytes)
    expect(pdfText.startsWith('%PDF-1.4\n')).toBe(true)
    expect(pdfText.trimEnd().endsWith('%%EOF')).toBe(true)

    // Must create multiple /Page objects and list them in /Pages /Count N (N >= 3)
    const countMatch = pdfText.match(/\/Type \/Pages \/Kids \[([^\]]+)\] \/Count (\d+)/)
    expect(countMatch).not.toBeNull()
    const pageCount = Number(countMatch![2])
    expect(pageCount).toBeGreaterThanOrEqual(3)

    // Every single line item from #1 to #60 must be present (nothing silently dropped!)
    for (let i = 1; i <= 60; i++) {
      expect(pdfText).toContain(`Line Item #${i} - Consulting Service`)
    }
    expect(pdfText).toContain(`Page 1 of ${pageCount}`)
    expect(pdfText).toContain(`Page ${pageCount} of ${pageCount}`)
    expect(pdfText).toContain('Thank you for your large multi-page order.')
  })
})
