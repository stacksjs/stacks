import { describe, expect, test } from 'bun:test'
import {
  applyModifierPreset,
  classifyModifierGroupLayout,
  configuredSelectionCents,
  evaluateMenuPhotoReward,
  modifierGroupProgress,
  rankPopularModifierPresets,
  selectCrossSellGroups,
} from '../modifiers'
import { formatStoreNextAvailable, summarizeCartLines, summarizeMerchantCarts, totalCartItemCount } from '../multi-cart'
import {
  buildReservationQuery,
  evaluateReservationCashback,
  filterUpcomingReservations,
  generateReservationSlots,
  parseReservationQuery,
  resolveDiningMetadata,
  validateReservationRequest,
} from '../reservations'

describe('commerce reservations, multi-cart, and enhanced dish modifiers', () => {
  test('generateReservationSlots filters past times and respects party capacity', () => {
    const slots = generateReservationSlots({
      date: '2026-12-05',
      partySize: 4,
      openMinute: 17 * 60,
      closeMinute: 20 * 60,
      stepMinutes: 30,
      nowMinute: 17 * 60 + 10,
      cashbackPercent: 20,
      slotCapacity: 8,
      bookedByTime: { '18:00': 6 },
    })
    expect(slots.map(s => s.time)).toEqual(['18:30', '19:00', '19:30'])
    expect(slots[0]?.label).toBe('6:30 PM')
    expect(slots[0]?.cashbackPercent).toBe(20)
  })

  test('evaluateReservationCashback applies percentage and honors cap', () => {
    const uncapped = evaluateReservationCashback(8000, { percent: 20, capCents: 2500 })
    expect(uncapped.creditCents).toBe(1600)
    expect(uncapped.capped).toBe(false)

    const capped = evaluateReservationCashback(20000, { percent: 20, capCents: 2500 })
    expect(capped.creditCents).toBe(2500)
    expect(capped.capped).toBe(true)
  })

  test('validateReservationRequest and resolveDiningMetadata normalize valid inputs', () => {
    expect(validateReservationRequest({ guestName: 'A', partySize: 2, date: '2026-12-05', time: '19:00' }).ok).toBe(false)
    const ok = validateReservationRequest({ guestName: 'Maya Lin', partySize: 2, date: '2026-12-05', time: '19:00', guestPhone: '+13106488231' })
    expect(ok.ok).toBe(true)

    const meta = resolveDiningMetadata({ priceTier: 3, cuisine: 'Mexican', phone: '+13106488231' })
    expect(meta.priceRange).toBe('$31 to $50')
    expect(meta.dressCode).toBe('Business Casual')
    expect(meta.paymentOptions.length).toBeGreaterThan(0)
  })

  test('summarizeMerchantCarts prunes expired/empty carts and sums total items', () => {
    const now = Date.now()
    const summaries = summarizeMerchantCarts([
      { slug: 'millet-crepe', businessName: 'Millet Crepe', savedAt: now - 1000, lines: [{ productId: 1, quantity: 2, unitCents: 1395 }] },
      { slug: 'expired-place', savedAt: now - 48 * 3600 * 1000, lines: [{ productId: 2, quantity: 1, unitCents: 900 }] },
      { slug: 'taste-of-india', businessName: 'Taste of India', savedAt: now - 5000, lines: [{ productId: 3, quantity: 3, unitCents: 2199 }] },
    ], { nowMs: now })

    expect(summaries.map(c => c.slug)).toEqual(['millet-crepe', 'taste-of-india'])
    expect(summaries[0]?.subtotalCents).toBe(2790)
    expect(totalCartItemCount(summaries)).toBe(5)
    expect(formatStoreNextAvailable({ openState: 'closed', opensInMinutes: 30 })).toBe('Closed · Available in 30 min')
    expect(formatStoreNextAvailable({ openState: 'closed', nextOpenLabel: '12:30PM' })).toBe('Closed · Available at 12:30PM')
  })

  test('an explicit empty optional choice clears a paid default while omitted choices keep defaults', () => {
    const groups = [
      { id: 1, min: 1, max: 1, options: [{ id: 10, name: 'Regular', isDefault: true, priceDeltaCents: 0 }] },
      { id: 2, min: 0, max: 1, options: [{ id: 20, name: 'Dip', isDefault: true, priceDeltaCents: 150 }] },
    ]
    expect(applyModifierPreset({ groups }, { choices: { 2: [] } })).toEqual({ 1: [10], 2: [] })
    expect(applyModifierPreset({ groups }, { choices: { 1: [] } })).toEqual({ 1: [10], 2: [20] })
  })

  test('ranks only orderable combinations and keeps per-dish counts through pricing', () => {
    const groups = [
      { id: 1, min: 1, max: 1, options: [{ id: 10, name: 'Regular', priceDeltaCents: 0 }] },
      { id: 2, min: 0, max: 3, allowsQuantity: true, options: [{ id: 20, name: 'Olives', priceDeltaCents: 150 }] },
    ]
    const item = { id: 1, name: 'Pizza', priceCents: 1000, groups }
    const history = [
      { modifierIds: [10, 20, 20], count: 3 },
      { modifierIds: [20, 10, 20], count: 2 },
      { modifierIds: [10, 20], count: 4 },
      { modifierIds: [20], count: 8 },
      { modifierIds: [10, 99], count: 9 },
      { modifierIds: [10, 20, 20, 20, 20], count: 10 },
    ]
    const presets = rankPopularModifierPresets(item, history, 3, count => `${count} Personen`)
    expect(presets.map(row => [row.summary, row.countLabel])).toEqual([
      ['Regular, 2× Olives', '5 Personen'],
      ['Regular, Olives', '4 Personen'],
    ])
    const choices = applyModifierPreset(item, presets[0]!)
    expect(choices[2]).toEqual([20, 20])
    expect(configuredSelectionCents({ item, choices, quantity: 2 })).toBe(2600)
    groups[1]!.allowsQuantity = false
    expect(rankPopularModifierPresets(item, history).map(row => row.orderCount)).toEqual([4])
  })

  test('classifyModifierGroupLayout, rankPopularModifierPresets, selectCrossSellGroups, and evaluateMenuPhotoReward', () => {
    const item = {
      id: 10,
      name: 'Chicken Caesar Wrap',
      priceCents: 2529,
      groups: [
        { id: 1, name: 'Salsa Macha Option', min: 1, max: 1, options: [{ id: 11, name: 'No Salsa Macha', priceDeltaCents: 0 }, { id: 12, name: 'Salsa Macha on Side', priceDeltaCents: 0 }] },
        { id: 2, name: 'Add-ons', min: 0, max: 3, options: [{ id: 21, name: 'Half Avocado', priceDeltaCents: 300, photo: '/a.jpg' }, { id: 22, name: 'Bacon', priceDeltaCents: 595, photo: '/b.jpg' }, { id: 23, name: 'Cheddar', priceDeltaCents: 200, photo: '/c.jpg' }] },
        { id: 3, name: 'Removals', min: 0, max: 4, options: [{ id: 31, name: 'No Kale', priceDeltaCents: 0 }, { id: 32, name: 'No Parmigiano', priceDeltaCents: 0 }] },
      ],
    }

    expect(classifyModifierGroupLayout(item.groups[0]!)).toBe('radio-list')
    expect(classifyModifierGroupLayout(item.groups[1]!)).toBe('visual-grid')
    expect(classifyModifierGroupLayout(item.groups[2]!)).toBe('checkbox-list')

    const presets = rankPopularModifierPresets(item, [
      { modifierIds: [11], count: 64 },
      { modifierIds: [12, 21], count: 28 },
    ])
    expect(presets[0]?.rank).toBe(1)
    expect(presets[0]?.countLabel).toBe('50+ people')
    expect(presets[0]?.summary).toBe('No Salsa Macha')
    expect(applyModifierPreset(item, presets[1]!)[2]).toEqual([21])

    const cross = selectCrossSellGroups([
      { name: 'Wraps', items: [item, { id: 11, name: 'Wagyu Beef Patty', priceCents: 1323, popular: true }] },
      { name: 'Sides', items: [{ id: 12, name: 'Roasted Potatoes', priceCents: 750, popular: true }] },
      { name: 'Desserts', items: [{ id: 13, name: 'Croissant- Plain', priceCents: 791, popular: true }] },
    ], 10)
    expect(cross.sides.map(i => i.id)).toEqual([12])
    expect(cross.desserts.map(i => i.id)).toEqual([13])
    expect(cross.moreToExplore.map(i => i.id)).toEqual([11])

    expect(evaluateMenuPhotoReward({ enabled: true, rewardCents: 300, orderDelivered: true, alreadySubmitted: false })).toEqual({ eligible: true, rewardCents: 300 })
  })

  test('modifierGroupProgress, summarizeCartLines, reservation query handoff, and upcoming reservation filtering', () => {
    const reqEmpty = modifierGroupProgress({ min: 1, max: 1 }, [])
    expect(reqEmpty.required).toBe(true)
    expect(reqEmpty.satisfied).toBe(false)
    expect(reqEmpty.remainingToMin).toBe(1)

    const multiFull = modifierGroupProgress({ min: 0, max: 3 }, [10, 11, 12])
    expect(multiFull.satisfied).toBe(true)
    expect(multiFull.atMax).toBe(true)
    expect(multiFull.selectedCount).toBe(3)

    expect(summarizeCartLines([
      { productId: 1, name: 'Chicken Caesar Wrap', quantity: 2, unitCents: 2529 },
      { productId: 2, name: 'Roasted Potatoes', quantity: 1, unitCents: 750 },
      { productId: 3, name: 'Matcha Latte', quantity: 1, unitCents: 650 },
    ])).toBe('2 × Chicken Caesar Wrap, Roasted Potatoes + 1 more')

    expect(buildReservationQuery({ partySize: 4, dayOffset: 1 })).toBe('mode=dineout&party=4&day=1')
    expect(parseReservationQuery({ party: '6', day: '2' })).toEqual({ partySize: 6, dayOffset: 2 })
    expect(parseReservationQuery({ party: 'bad', day: '-3' })).toEqual({ partySize: 2, dayOffset: 0 })

    const upcoming = filterUpcomingReservations([
      { id: 1, status: 'confirmed', reservedDate: '2026-12-06' },
      { id: 2, status: 'cancelled', reservedDate: '2026-12-07' },
      { id: 3, status: 'confirmed', reservedDate: '2026-12-01' },
    ], '2026-12-04')
    expect(upcoming.map(r => r.id)).toEqual([1])
  })

  test('large parties cannot create more available seats than configured', () => {
    const slot = { date: '2028-02-29', openMinute: 690, closeMinute: 720, partySize: 5 }
    expect(generateReservationSlots({ ...slot, slotCapacity: 4 })).toEqual([])
    expect(generateReservationSlots({ ...slot, slotCapacity: 0 })).toEqual([])
    expect(generateReservationSlots({ ...slot, slotCapacity: 5 })[0]?.seatsAvailable).toBe(5)
  })

  test('only real calendar dates can offer slots or appear in upcoming bookings', () => {
    const input = { guestName: 'Maya', partySize: 2, time: '18:00' }
    for (const date of ['2027-02-29', '2028-04-31', '2028-13-01']) {
      expect(validateReservationRequest({ ...input, date }).ok).toBe(false)
      expect(generateReservationSlots({ ...input, date })).toEqual([])
    }
    const date = '2028-02-29'
    expect(validateReservationRequest({ ...input, date }).ok).toBe(true)
    expect(generateReservationSlots({ ...input, date }).length).toBeGreaterThan(0)
    const valid = { reservedDate: date }
    expect(filterUpcomingReservations([{}, { reservedDate: '2028-02-31' }, valid], date)).toEqual([valid])
  })

  test('a reservation needs a whole party of one to twenty for both search and booking', () => {
    const input = { guestName: 'Maya', date: '2028-02-29', time: '18:00', slotCapacity: 25 }
    for (const partySize of [0, 1.5, 20.1, 21, Number.NaN]) {
      expect(generateReservationSlots({ ...input, partySize })).toEqual([])
      expect(validateReservationRequest({ ...input, partySize }).ok).toBe(false)
    }
    expect(generateReservationSlots({ ...input, partySize: 20 }).length).toBeGreaterThan(0)
  })

  test('late and short shifts cannot offer seats outside their opening hours', () => {
    const input = { date: '2028-02-29', partySize: 2, openMinute: 23 * 60 + 30 }
    expect(generateReservationSlots({ ...input, closeMinute: 1440 }).map(slot => slot.time)).toEqual(['23:30'])
    expect(generateReservationSlots({ ...input, closeMinute: 1439 })).toEqual([])
    expect(generateReservationSlots({ ...input, closeMinute: 1410 })).toEqual([])
    expect(generateReservationSlots({ ...input, closeMinute: 1200 })).toEqual([])
  })

  test('an invalid or epoch timestamp cannot make an old cart last forever', () => {
    const cart = { slug: 'bistro', lines: [{ productId: 1, quantity: 1, unitCents: 100 }] }
    const options = { nowMs: 2000, maxAgeMs: 1000 }
    const snapshots = [0, Number.NaN, Number.POSITIVE_INFINITY, 1500].map(savedAt => ({ ...cart, savedAt }))
    expect(summarizeMerchantCarts(snapshots, options).map(summary => summary.savedAt)).toEqual([1500])
    expect(summarizeMerchantCarts([{ ...cart, savedAt: 0 }], { ...options, maxAgeMs: 0 })).toHaveLength(1)
  })

  test('cart preview and item count use the same whole quantities', () => {
    const lines = [
      { productId: 1, quantity: 0.1, name: 'Soup', unitCents: 600 },
      { productId: 2, quantity: 1.8, name: 'Salad', unitCents: 500 },
    ]
    const summaries = summarizeMerchantCarts([{ slug: 'bistro', savedAt: 1, lines }], { nowMs: 1 })
    expect(summaries[0]).toMatchObject({ itemCount: 2, subtotalCents: 1000, lineSummary: '2 × Salad' })
    expect(summarizeCartLines(lines, 1)).toBe('2 × Salad')
  })
})
