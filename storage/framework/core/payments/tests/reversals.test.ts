import { describe, expect, test } from 'bun:test'
import {
  DISPUTE_SOON_WINDOW_SECONDS,
  DISPUTE_URGENT_WINDOW_SECONDS,
  disputeHoldsFunds,
  disputeUrgency,
  reversalUrgency,
  sortReversalsByUrgency,
  summarizeReversals,
} from '../src/reversals'

describe('payment reversal triage helpers', () => {
  const now = 1_800_000_000

  test('identifies which Stripe dispute statuses hold funds', () => {
    expect(disputeHoldsFunds('needs_response')).toBe(true)
    expect(disputeHoldsFunds('under_review')).toBe(true)
    expect(disputeHoldsFunds('lost')).toBe(true)
    expect(disputeHoldsFunds('warning_needs_response')).toBe(false)
    expect(disputeHoldsFunds('warning_under_review')).toBe(false)
    expect(disputeHoldsFunds('won')).toBe(false)
    expect(disputeHoldsFunds(null)).toBe(false)
  })

  test('classifies dispute evidence deadlines into overdue, urgent, soon, open, and none', () => {
    expect(disputeUrgency(null, now)).toBe('none')
    expect(disputeUrgency(0, now)).toBe('none')
    expect(disputeUrgency(now - 60, now)).toBe('overdue')
    expect(disputeUrgency(now, now)).toBe('overdue')
    expect(disputeUrgency(now + 3600, now)).toBe('urgent')
    expect(disputeUrgency(now + DISPUTE_URGENT_WINDOW_SECONDS, now)).toBe('urgent')
    expect(disputeUrgency(now + DISPUTE_URGENT_WINDOW_SECONDS + 60, now)).toBe('soon')
    expect(disputeUrgency(now + DISPUTE_SOON_WINDOW_SECONDS, now)).toBe('soon')
    expect(disputeUrgency(now + DISPUTE_SOON_WINDOW_SECONDS + 60, now)).toBe('open')
  })

  test('keeps old deadlines off the action queue without erasing held funds', () => {
    const rows = [
      ...['won', 'lost', 'warning_closed', 'under_review', 'warning_under_review', 'prevented', 'appeal_under_review'].map((status, id) => ({
        id, status, kind: 'dispute', evidenceDueAt: now - 60, withdrawnCents: status === 'lost' ? 2500 : 0, currency: 'usd',
      })),
      { id: 8, status: 'warning_needs_response', kind: 'dispute', evidenceDueAt: now + 600 },
      { id: 9, status: 'needs_response', kind: 'dispute', evidenceDueAt: now - 1 },
    ]
    expect(summarizeReversals(rows, now)).toMatchObject({
      urgentCount: 2, overdueCount: 1, heldByCurrency: [{ currency: 'USD', amountCents: 2500 }],
    })
    expect(sortReversalsByUrgency(rows, now).map(row => row.id)).toEqual([9, 8, 0, 1, 2, 3, 4, 5, 6])
  })

  test('uses the deadline for unrecognized dispute states only and ignores invalid dates', () => {
    expect(reversalUrgency({ kind: 'refund', evidenceDueAt: now }, now)).toBe('none')
    expect(reversalUrgency({ kind: 'dispute', evidenceDueAt: now, status: 'new_status' }, now)).toBe('overdue')
    expect(reversalUrgency({ kind: 'dispute', evidenceDueAt: Infinity }, now)).toBe('none')
  })

  test('sorts overdue and urgent disputes ahead of later disputes and external refunds', () => {
    const rows = [
      { id: 1, kind: 'refund', evidenceDueAt: null, withdrawnCents: 1200, currency: 'usd' },
      { id: 2, kind: 'dispute', evidenceDueAt: now + 10 * 86_400, withdrawnCents: 2500, currency: 'usd' },
      { id: 3, kind: 'dispute', evidenceDueAt: now + 6 * 3600, withdrawnCents: 4000, currency: 'eur' },
      { id: 4, kind: 'dispute', evidenceDueAt: now - 120, withdrawnCents: 1500, currency: 'usd' },
      { id: 5, kind: 'dispute', evidenceDueAt: null, withdrawnCents: 0, currency: 'usd' },
    ]

    const sorted = sortReversalsByUrgency(rows, now)
    expect(sorted.map(row => row.id)).toEqual([4, 3, 2, 5, 1])

    const summary = summarizeReversals(rows, now)
    expect(summary).toEqual({
      total: 5,
      disputes: 4,
      refunds: 1,
      urgentCount: 2,
      overdueCount: 1,
      heldByCurrency: [
        { currency: 'EUR', amountCents: 4000 },
        { currency: 'USD', amountCents: 5200 },
      ],
    })
  })
})
