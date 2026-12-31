/**
 * Dine-out table reservations, cashback perks, and structured dining metadata.
 *
 * Pure and runtime-agnostic: shared across server APIs, web storefronts,
 * and native Craft apps so slot generation, party-size validation, and
 * reservation cashback math stay identical everywhere.
 */

import { isCalendarDate, todayIn } from '@stacksjs/datetime/calendar'
import { possibleInstants } from '@stacksjs/datetime/zone'
import { MINUTES_PER_DAY, overnightClose } from './hours'

export interface ReservationCashbackOffer {
  /** Percentage back in platform cash (e.g. 20 for "20% back"). */
  percent: number
  /** Maximum cashback credit in integer cents (e.g. 2500 for "$25"). */
  capCents: number
  /** Optional schedule label (e.g. "Everyday"). */
  cadenceLabel?: string
}

export interface ReservationSlot {
  /** 24-hour HH:MM string (e.g. "18:30"). */
  time: string
  /** Human-readable 12h or 24h label (e.g. "6:30 PM"). */
  label: string
  /** Remaining seats/tables in this slot. */
  seatsAvailable: number
  /** Optional cashback percentage attached to this slot. */
  cashbackPercent: number
}

export interface ReservationSlotInput {
  /** Local ISO date YYYY-MM-DD. */
  date: string
  /** Party size requested (1..20). */
  partySize: number
  /** Opening hour in minutes since midnight (default 11:30 = 690). */
  openMinute?: number
  /** Closing hour in minutes since midnight (default 21:30 = 1290). */
  closeMinute?: number
  /** Interval between slots in minutes (default 30). */
  stepMinutes?: number
  /** Current minute of day if `date` is today, used to filter past slots. */
  nowMinute?: number | null
  /** Default cashback percent for slots (default 0). */
  cashbackPercent?: number
  /** Seats available per slot before bookings (default 18). */
  slotCapacity?: number
  /** Alternative to the per-slot count for venues tracking overlapping stays. */
  seatsFreeAt?: (minute: number, endMinute: number) => number
  sittingMinutes?: number
  timeZone?: string
  /** Existing bookings keyed by HH:MM -> total seats booked. */
  bookedByTime?: Record<string, number>
  /** Use 24-hour clock labels instead of 12-hour AM/PM. */
  use24Hour?: boolean
}

export interface ReservationRequestInput {
  guestName: string
  partySize: number
  date: string
  time: string
  guestPhone?: string
  notes?: string
}

export type ReservationValidationResult =
  | {
    ok: true
    guestName: string
    partySize: number
    date: string
    time: string
    guestPhone: string
    notes: string
  }
  | {
    ok: false
    field: 'name' | 'party' | 'date' | 'time' | 'phone'
    reason: string
  }

export interface DiningMetadataInput {
  includeAssumedAmenities?: boolean
  priceTier?: number | null
  currency?: string
  priceRangeLabel?: string | null
  paymentOptions?: string[] | null
  cuisine?: string | null
  dressCode?: string | null
  diningStyle?: string | null
  parking?: string | null
  phone?: string | null
}

export interface DiningMetadata {
  priceRange: string
  paymentOptions: string[]
  cuisine: string
  dressCode: string
  diningStyle: string
  parking: string
  phone: string
}

/** Format a minute-of-day (0..1439) into HH:MM and a display label. */
export function formatReservationTime(minuteOfDay: number, use24Hour = false): { time: string, label: string } {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.round(minuteOfDay)))
  const hours = Math.floor(clamped / 60)
  const minutes = clamped % 60
  const time = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`
  if (use24Hour)
    return { time, label: time }

  const period = hours >= 12 ? 'PM' : 'AM'
  const hour12 = hours % 12 === 0 ? 12 : hours % 12
  return { time, label: `${hour12}:${String(minutes).padStart(2, '0')} ${period}` }
}

function isPartySize(size: number): boolean {
  return Number.isInteger(size) && size >= 1 && size <= 20
}

/** Select a calendar day from a weekly schedule, preserving the step across midnight. */
export function reservationSlotsForDay(
  hours: readonly { dayOfWeek: number, opensAt: number, closesAt: number, isClosed?: boolean }[],
  input: ReservationSlotInput,
): ReservationSlot[] {
  if (!isCalendarDate(input.date))
    return []
  if (!hours.length)
    return generateReservationSlots(input)

  const weekday = new Date(input.date).getUTCDay()
  const step = Math.max(15, Math.min(60, Math.round(input.stepMinutes ?? 30)))
  const slots = new Map<string, ReservationSlot>()

  for (const service of hours) {
    const daysAgo = (weekday - service.dayOfWeek + 7) % 7
    if (service.isClosed || daysAgo > 1)
      continue

    const closeMinute = overnightClose(service.opensAt, service.closesAt) - daysAgo * MINUTES_PER_DAY
    if (closeMinute < 30)
      continue

    const first = service.opensAt - daysAgo * MINUTES_PER_DAY
    const openMinute = first < 0 ? first + Math.ceil(-first / step) * step : first
    for (const slot of generateReservationSlots({ ...input, openMinute, closeMinute }))
      slots.set(slot.time, slot)
  }

  return [...slots.values()].sort((a, b) => a.time.localeCompare(b.time))
}

/** Generate bookable dine-out reservation time slots for a given date and party size. */
export function generateReservationSlots(input: ReservationSlotInput): ReservationSlot[] {
  const partySize = Number(input.partySize)
  if (!isPartySize(partySize) || !isCalendarDate(input.date))
    return []

  const openMinute = Math.max(0, Math.ceil(input.openMinute ?? 11 * 60 + 30))
  const closeMinute = Math.floor(input.closeMinute ?? 21 * 60 + 30)
  const step = Math.max(15, Math.min(60, Math.round(input.stepMinutes ?? 30)))
  const capacity = input.slotCapacity ?? 18
  if (!input.seatsFreeAt && (!Number.isSafeInteger(capacity) || capacity < partySize))
    return []

  const cashbackPercent = Math.max(0, Math.min(50, Math.round(Number(input.cashbackPercent ?? 0))))
  const booked = input.bookedByTime ?? {}
  const minAllowedMinute = typeof input.nowMinute === 'number' && Number.isFinite(input.nowMinute)
    ? input.nowMinute + 30
    : -1

  const slots: ReservationSlot[] = []
  // Stop 30 minutes before close so diners can actually finish a meal.
  const lastSeating = Math.min(MINUTES_PER_DAY - 1, closeMinute - 30)

  for (let m = openMinute; m <= lastSeating; m += step) {
    if (minAllowedMinute >= 0 && m < minAllowedMinute)
      continue

    const { time, label } = formatReservationTime(m, input.use24Hour)
    const used = Math.max(0, Number(booked[time] ?? 0))
    if (input.timeZone && possibleInstants(`${input.date}T${time}`, input.timeZone).length === 0)
      continue

    const remaining = input.seatsFreeAt
      ? input.seatsFreeAt(m, m + (input.sittingMinutes ?? 30))
      : Math.max(0, capacity - used)

    if (Number.isSafeInteger(remaining) && remaining >= partySize) {
      slots.push({
        time,
        label,
        seatsAvailable: remaining,
        cashbackPercent,
      })
    }
  }

  return slots
}

/** Compute the reservation cashback credit in cents for an estimated dining bill. */
export function evaluateReservationCashback(
  billSubtotalCents: number,
  offer: ReservationCashbackOffer,
): { creditCents: number, appliedPercent: number, capped: boolean } {
  const subtotal = Math.max(0, Math.round(Number(billSubtotalCents) || 0))
  const percent = Math.max(0, Math.min(50, Math.round(Number(offer.percent) || 0)))
  const cap = Math.max(0, Math.round(Number(offer.capCents) || 0))
  if (subtotal <= 0 || percent <= 0)
    return { creditCents: 0, appliedPercent: 0, capped: false }

  const raw = Math.round((subtotal * percent) / 100)
  if (cap > 0 && raw > cap)
    return { creditCents: cap, appliedPercent: percent, capped: true }
  return { creditCents: raw, appliedPercent: percent, capped: false }
}

/** Validate and normalize an incoming dine-out reservation request. */
export function validateReservationRequest(input: ReservationRequestInput): ReservationValidationResult {
  const guestName = String(input.guestName ?? '').trim().slice(0, 80)
  if (guestName.length < 2)
    return { ok: false, field: 'name', reason: 'Enter a guest name for the reservation.' }

  const partySize = Number(input.partySize)
  if (!isPartySize(partySize))
    return { ok: false, field: 'party', reason: 'Party size must be between 1 and 20 guests.' }

  const date = String(input.date ?? '').trim()
  if (!isCalendarDate(date))
    return { ok: false, field: 'date', reason: 'Choose a valid reservation date.' }

  const time = String(input.time ?? '').trim()
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time))
    return { ok: false, field: 'time', reason: 'Choose a valid reservation time.' }

  const guestPhone = String(input.guestPhone ?? '').trim()
  if (guestPhone && (!/^\+?[\d\s().-]{6,31}$/.test(guestPhone) || guestPhone.replace(/\D/g, '').length < 6))
    return { ok: false, field: 'phone', reason: 'Enter a valid phone number.' }

  const notes = String(input.notes ?? '').trim().slice(0, 300)

  return { ok: true, guestName, partySize, date, time, guestPhone, notes }
}

/** Derive clean price-range text from a 1..4 price tier and currency symbol. */
export function priceRangeForTier(priceTier: number | null | undefined, currency = 'usd'): string {
  const tier = Math.max(1, Math.min(4, Math.round(Number(priceTier) || 2)))
  const format = new Intl.NumberFormat('en-US', { style: 'currency', currency: currency.toUpperCase(), maximumFractionDigits: 0 })
  const { low, high } = diningPriceBounds(tier)
  if (low === null)
    return `${format.format(high!)} and under`
  if (high === null)
    return `${format.format(low)} and over`

  return `${format.format(low)} to ${format.format(high)}`
}

/** Tier boundaries in major units for translated price labels. */
export function diningPriceBounds(tier: number): { low: number | null, high: number | null } {
  return [{ low: null, high: 15 }, { low: 16, high: 30 }, { low: 31, high: 50 }, { low: 51, high: null }][tier - 1] ?? { low: 16, high: 30 }
}

/** Resolve structured About/Dining metadata with sensible defaults when fields are unset. */
export function resolveDiningMetadata(input: DiningMetadataInput): DiningMetadata {
  const currency = String(input.currency ?? 'usd')
  const tier = Math.max(1, Math.min(4, Math.round(Number(input.priceTier) || 2)))
  const defaultStyle = tier >= 4 ? 'Fine Dining' : tier === 3 ? 'Upscale Casual' : 'Casual Dining'
  const defaultDress = tier >= 4 ? 'Smart Elegant' : tier === 3 ? 'Business Casual' : 'Casual'
  const defaultPayments = input.includeAssumedAmenities === false ? [] : ['Visa', 'Mastercard', 'AMEX', 'Apple Pay']

  return {
    priceRange: String(input.priceRangeLabel ?? '').trim() || priceRangeForTier(tier, currency),
    paymentOptions: Array.isArray(input.paymentOptions) && input.paymentOptions.length > 0
      ? input.paymentOptions.map(p => String(p).trim()).filter(Boolean)
      : defaultPayments,
    cuisine: String(input.cuisine ?? '').trim() || 'Local Kitchen',
    dressCode: String(input.dressCode ?? '').trim() || defaultDress,
    diningStyle: String(input.diningStyle ?? '').trim() || defaultStyle,
    parking: String(input.parking ?? '').trim() || (input.includeAssumedAmenities === false ? '' : 'Street & Public Lot'),
    phone: String(input.phone ?? '').trim(),
  }
}

export interface ReservationLinkState {
  partySize: number
  dayOffset: number
}

/** Encode party size and day offset into URL query params when handing off from Dine-out discovery to a restaurant page. */
export function buildReservationQuery(state: Partial<ReservationLinkState>): string {
  const party = Math.max(1, Math.min(20, Math.round(Number(state.partySize) || 2)))
  const day = Math.max(0, Math.min(14, Math.round(Number(state.dayOffset) || 0)))
  return `mode=dineout&party=${party}&day=${day}`
}

/** Parse party size and day offset query params with safe defaults for reservation booking widgets. */
export function parseReservationQuery(input: { party?: string | number | null, day?: string | number | null }): ReservationLinkState {
  const rawParty = Number(input.party)
  const rawDay = Number(input.day)
  return {
    partySize: Number.isFinite(rawParty) && rawParty >= 1 && rawParty <= 20 ? Math.round(rawParty) : 2,
    dayOffset: Number.isFinite(rawDay) && rawDay >= 0 && rawDay <= 14 ? Math.round(rawDay) : 0,
  }
}

/** Filter a customer's reservation history down to active upcoming bookings (today or later, not cancelled). */
export function filterUpcomingReservations<T extends { status?: string, reservedDate?: string, timeZone?: string }>(
  reservations: readonly T[],
  todayIso?: string,
  options: { now?: Date, keepUndated?: boolean, active?: (entry: T) => boolean } = {},
): T[] {
  const now = options.now ?? new Date()
  return reservations.filter((r) => {
    const status = String(r.status ?? '').toLowerCase()
    const active = options.active?.(r) ?? !['cancelled', 'canceled', 'completed', 'no_show', 'seated'].includes(status)
    if (!active)
      return false

    const date = String(r.reservedDate ?? '').slice(0, 10)
    if (!date)
      return options.keepUndated === true

    const cutoff = todayIso?.slice(0, 10) ?? todayIn(r.timeZone || 'UTC', now)
    return isCalendarDate(date) && date >= cutoff
  })
}
