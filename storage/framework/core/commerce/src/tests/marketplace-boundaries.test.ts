import { expect, test } from 'bun:test'
import { parseStoredPins, readDeliveryPins } from '../delivery-pins'
import { estimateHandoff } from '../marketplace-pricing'
import { stepModifierChoice } from '../modifiers'
import { summarizeMerchantCarts } from '../multi-cart'
import { evaluatePromoEligibility } from '../promo'
import { filterUpcomingReservations, priceRangeForTier, reservationSlotsForDay, validateReservationRequest } from '../reservations'
import { evaluateSurplusBag, pickupWindowPassed } from '../surplus'

test('overnight windows preserve service cadence and use occupancy and real local times', () => {
  const input = { date: '2026-03-08', partySize: 2, timeZone: 'America/Los_Angeles', seatsFreeAt: (minute: number) => minute < 30 ? 0 : 4 }
  const hours = [{ dayOfWeek: 6, opensAt: 1410, closesAt: 1650 }]
  expect(reservationSlotsForDay(hours, input).map(slot => slot.time)).toEqual(['00:30', '01:00', '01:30', '03:00'])
  expect(reservationSlotsForDay(hours, { ...input, date: '2026-03-07' }).map(slot => slot.time)).toEqual(['23:30'])
  expect(reservationSlotsForDay([{ dayOfWeek: 6, opensAt: 1425, closesAt: 1500 }], input).map(slot => slot.time)).toEqual([])
})

test('guest fields, local day and status are independent', () => {
  const guest = { guestName: 'Jo', date: '2026-03-07', time: '23:30', partySize: 3 }
  expect(validateReservationRequest({ ...guest, guestPhone: '......' })).toMatchObject({ ok: false, field: 'phone' })
  expect(validateReservationRequest({ ...guest, guestPhone: '+49 (30) 123-456' }).ok).toBe(true)
  const table = { reservedDate: guest.date, timeZone: 'America/Los_Angeles', status: 'confirmed' }
  expect(filterUpcomingReservations([table, { ...table, status: 'seated' }], undefined, { now: new Date('2026-03-08T02:00Z') })).toEqual([table])
  expect(priceRangeForTier(2, 'GBP')).toContain('£')
})

test('retain pending attempts independently of expired, missing and damaged lines', () => {
  const cart = { slug: 'test', savedAt: 0, lines: [{ productId: 1, quantity: Number.NaN, unitCents: 100 }] }
  expect(summarizeMerchantCarts([cart])).toEqual([])
  expect(summarizeMerchantCarts([{ ...cart, attemptPending: true, fulfilment: 'pickup' }])).toMatchObject([{ itemCount: 0, subtotalCents: 0, attemptPending: true, fulfilment: 'pickup' }])
  expect(summarizeMerchantCarts([{ ...cart, savedAt: 1000, lines: [{ productId: 1, quantity: 1, unitCents: 100 }] }], { nowMs: 1000 })[0]?.itemCount).toBe(1)
})

test('rescue threshold is exact and closing minute is exclusive', () => {
  const draft = { originalPriceCents: 1000, rescuePriceCents: 700, quantityTotal: 1 }
  expect(evaluateSurplusBag(draft).ok).toBe(true)
  for (const change of [{ rescuePriceCents: 701 }, { quantityTotal: 0 }, { pickupStart: '27:00', pickupEnd: '28:00' }])
    expect(evaluateSurplusBag({ ...draft, ...change }).ok).toBe(false)
  expect(evaluateSurplusBag({ ...draft, rescuePriceCents: 51 }, { minRescuePriceCents: 50, minDiscountPercent: 95 })).toMatchObject({ ok: false, code: 'discount' })
  expect(pickupWindowPassed('2026-03-08', '19:00', 'America/Los_Angeles', new Date('2026-03-09T02:00Z'))).toBe(true)
})

test('promos use whole merchant days and reject rollover', () => {
  const offer = { id: 1, code: 'OFF', is_active: true, discount_type: 'fixed_amount', discount_value: 200, end_date: '2026-03-08' }
  const at = new Date('2026-03-09T06:59Z')
  expect(evaluatePromoEligibility(offer, 500, at, 'America/Los_Angeles').ok).toBe(true)
  expect(evaluatePromoEligibility(offer, 500, at).ok).toBe(false)
  expect(evaluatePromoEligibility({ ...offer, end_date: '2026-02-31' }, 500, new Date('2026-02-01')).ok).toBe(false)
})

test('explicit quantity steps remove only one portion', () => {
  const group = { min: 0, max: 2, allowsQuantity: true }
  expect(stepModifierChoice(group, [5], 5)).toEqual([5, 5])
  expect(stepModifierChoice(group, [5, 5], 5, -1)).toEqual([5])
  expect(stepModifierChoice(group, [5, 5], 5)).toBeNull()
})

test('unknown quote, pickup and the real origin remain distinct', () => {
  const anchor = { latitude: 0, longitude: 0 }
  expect(readDeliveryPins({ dropoff: { latitude: '', longitude: ' ' } }, anchor).dropoff).toBeNull()
  expect(readDeliveryPins({ dropoff: anchor }, anchor).dropoff).toEqual(anchor)
  expect(parseStoredPins('{"entrance":[91,181]}').entrance).toBeNull()
  expect(estimateHandoff(15, 'pickup', null)).toMatchObject({ minutes: 15, feeCents: 0 })
  expect(estimateHandoff(15, 'delivery', null).feeCents).toBeNull()
  expect(estimateHandoff(15, 'delivery', 0)).toMatchObject({ minutes: 21, feeCents: 299 })
})
