import { describe, expect, test } from 'bun:test'
import { allocateDeliveryVariant, assertUsageAvailable, classifyDeliveryFailure, deliveryIdempotencyKey } from '../src/delivery'

describe('channel-neutral delivery primitives', () => {
  test('allocates variants deterministically', () => {
    const variants = [{ id: 'control', allocation: 50 }, { id: 'subject-b', allocation: 50 }]
    expect(allocateDeliveryVariant('contact-42', variants)).toEqual(allocateDeliveryVariant('contact-42', variants))
  })

  test('splits fractional allocations summing to 1 and validates all allocations upfront', () => {
    const fractional = [{ id: 'a', allocation: 0.5 }, { id: 'b', allocation: 0.5 }]
    const picked = new Set(Array.from({ length: 40 }, (_, i) => allocateDeliveryVariant(`user-${i}`, fractional).id))
    expect(picked.size).toBe(2)

    expect(() => allocateDeliveryVariant('user-1', [{ id: 'a', allocation: 10 }, { id: 'b', allocation: -5 }]))
      .toThrow('non-negative')
  })

  test('builds a stable recipient delivery key', () => {
    expect(deliveryIdempotencyKey({ teamId: 2, campaignId: 9, channel: 'sms', recipient: ' +15551234567 ' }))
      .toBe('delivery:2:9:sms:+15551234567:once')
  })

  test('fails closed when quota would be exceeded', () => {
    expect(() => assertUsageAvailable([{ meter: 'email_sends', used: 9999, limit: 10000, requested: 2 }]))
      .toThrow('Usage limit exceeded for email_sends')
    expect(() => assertUsageAvailable([{ meter: 'email_sends', used: 9999, limit: null, requested: 2000 }]))
      .not.toThrow()
  })

  test('classifies retry and suppression boundaries', () => {
    expect(classifyDeliveryFailure(429)).toBe('rate_limited')
    expect(classifyDeliveryFailure(503)).toBe('transient')
    expect(classifyDeliveryFailure(400, 'recipient suppressed')).toBe('suppressed')
    expect(classifyDeliveryFailure(400, 'invalid number')).toBe('permanent')
  })
})
