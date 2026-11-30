import { describe, expect, test } from 'bun:test'
import {
  freshIdempotencyKey,
  stacksIdempotencyKey,
  subscriptionGrantsAccess,
  subscriptionPeriod,
} from '../src'

describe('@stacksjs/payments idempotency & subscription-state edge cases', () => {
  test('stacksIdempotencyKey is deterministic, skips nullish/empty parts, and strictly caps length at 255 chars', () => {
    expect(stacksIdempotencyKey('customer.create', 42, null, undefined, '')).toBe('stacks:customer.create:42:v1')
    expect(stacksIdempotencyKey('customer.create', 42)).toBe(stacksIdempotencyKey('customer.create', 42))

    // Oversized tail collapses to deterministic <= 255-char hash
    const longTail = stacksIdempotencyKey('checkout.create', 'x'.repeat(500))
    expect(longTail.length).toBeLessThanOrEqual(255)
    expect(longTail).toBe(stacksIdempotencyKey('checkout.create', 'x'.repeat(500)))

    // Oversized scope also stays <= 255 chars
    const longScope = stacksIdempotencyKey('s'.repeat(300), 'p'.repeat(300))
    expect(longScope.length).toBeLessThanOrEqual(255)
    expect(longScope).toBe(stacksIdempotencyKey('s'.repeat(300), 'p'.repeat(300)))
  })

  test('freshIdempotencyKey generates unique <= 255-char keys across rapid consecutive calls', () => {
    const keys = new Set(Array.from({ length: 50 }, () => freshIdempotencyKey('payment_intent.create', 'ord_1')))
    expect(keys.size).toBe(50)
    for (const k of keys)
      expect(k.length).toBeLessThanOrEqual(255)
  })

  test('subscriptionGrantsAccess and subscriptionPeriod strictly enforce active/trialing access and positive finite timestamps', () => {
    expect(subscriptionGrantsAccess('active')).toBe(true)
    expect(subscriptionGrantsAccess('trialing')).toBe(true)
    for (const denied of ['incomplete', 'incomplete_expired', 'past_due', 'canceled', 'unpaid', 'paused', '', null, undefined]) {
      expect(subscriptionGrantsAccess(denied)).toBe(false)
    }

    // Newer Stripe APIs carry period on items.data[0]
    expect(subscriptionPeriod({
      items: { data: [{ current_period_start: 1700000000, current_period_end: 1702592000 }] },
    })).toEqual({
      start: new Date(1700000000 * 1000).toISOString(),
      end: new Date(1702592000 * 1000).toISOString(),
    })

    // Non-positive or non-finite timestamps return null rather than Invalid Date
    expect(subscriptionPeriod({ current_period_start: 0, current_period_end: -10 })).toEqual({ start: null, end: null })
    expect(subscriptionPeriod({ current_period_start: Number.NaN, current_period_end: Number.POSITIVE_INFINITY })).toEqual({ start: null, end: null })
  })
})
