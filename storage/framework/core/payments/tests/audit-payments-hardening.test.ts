import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { manageCharge } from '../src/billable/charge'
import { manageTransaction } from '../src/billable/transaction'
import { stripe } from '../src/drivers/stripe'

const spies: Array<{ mockRestore: () => void }> = []
const prevStripeKey = process.env.STRIPE_SECRET_KEY

afterEach(() => {
  while (spies.length > 0)
    spies.pop()!.mockRestore()
  if (prevStripeKey === undefined) delete process.env.STRIPE_SECRET_KEY
  else process.env.STRIPE_SECRET_KEY = prevStripeKey
})

describe('payments audit hardening', () => {
  it('manageTransaction.store rejects non-Stripe prefixes and users without stripe_id', async () => {
    const userWithStripe = { id: 1, stripe_id: 'cus_abc' } as any
    await expect(
      manageTransaction.store(userWithStripe, 1, { provider_id: 'fake_123', brand: 'visa' }),
    ).rejects.toThrow(/Unsupported payment provider_id/)

    const userWithoutStripe = { id: 2, stripe_id: null } as any
    await expect(
      manageTransaction.store(userWithoutStripe, 1, { provider_id: 'pi_123', brand: 'visa' }),
    ).rejects.toThrow(/Stripe customer ID/)
  })

  it('manageCharge.refund uses fresh keys for partial refunds, rejects amount_received===0, and rethrows retrieve errors', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_audit_hardening'
    const retrieveSpy = spyOn(stripe.paymentIntents, 'retrieve')
    const createSpy = spyOn(stripe.refunds, 'create')
    spies.push(retrieveSpy, createSpy)

    // 1. Two equal-amount partial refunds get distinct idempotency keys
    retrieveSpy.mockResolvedValue({ id: 'pi_1', amount: 5000, amount_received: 5000 } as any)
    createSpy.mockResolvedValue({ id: 're_1' } as any)

    await manageCharge.refund('pi_1', { amount: 1000 })
    await manageCharge.refund('pi_1', { amount: 1000 })

    const key1 = (createSpy.mock.calls[0]?.[1] as { idempotencyKey?: string })?.idempotencyKey
    const key2 = (createSpy.mock.calls[1]?.[1] as { idempotencyKey?: string })?.idempotencyKey
    expect(key1).toBeTruthy()
    expect(key2).toBeTruthy()
    expect(key1).not.toBe(key2)

    // 2. Full refunds keep deterministic idempotency key
    await manageCharge.refund('pi_1')
    const fullKey = (createSpy.mock.calls[2]?.[1] as { idempotencyKey?: string })?.idempotencyKey
    expect(fullKey).toBe('refund:pi_1:full')

    // 3. amount_received === 0 is rejected explicitly
    retrieveSpy.mockResolvedValueOnce({ id: 'pi_uncaptured', amount: 5000, amount_received: 0 } as any)
    await expect(manageCharge.refund('pi_uncaptured', { amount: 500 })).rejects.toThrow(/amount_received === 0/)

    // 4. Unexpected Stripe retrieve errors propagate instead of being swallowed
    retrieveSpy.mockRejectedValueOnce(new Error('Stripe API 503 unavailable'))
    await expect(manageCharge.refund('pi_outage', { amount: 500 })).rejects.toThrow('Stripe API 503 unavailable')
  })
})
