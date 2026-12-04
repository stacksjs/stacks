/**
 * Surplus Rescue Bags ("Too Good To Go" / food-waste rescue pricing & pickup validation).
 *
 * Pure, deterministic helpers so marketplaces can enforce minimum rescue
 * discounts, compute savings percentages, and validate reservation windows.
 */

export interface SurplusBagPolicy {
  /** Minimum discount off original value required to qualify as a rescue bag (default 30%). */
  minDiscountPercent?: number
  /** Minimum original value in cents (default 300). */
  minOriginalPriceCents?: number
  /** Minimum rescue price in cents (default 100). */
  minRescuePriceCents?: number
  /** Maximum quantity a single buyer may reserve at once (default 5). */
  maxQuantityPerReservation?: number
}

export interface SurplusBagDraft {
  originalPriceCents: number
  rescuePriceCents: number
  quantityTotal: number
  pickupStart?: string
  pickupEnd?: string
}

export type SurplusBagValidation =
  | { ok: true, savingsPercent: number, originalPriceCents: number, rescuePriceCents: number, quantityTotal: number }
  | { ok: false, reason: string }

export function evaluateSurplusBag(
  draft: SurplusBagDraft,
  policy: SurplusBagPolicy = {},
): SurplusBagValidation {
  const minOriginal = Math.max(100, Math.round(policy.minOriginalPriceCents ?? 300))
  const minRescue = Math.max(50, Math.round(policy.minRescuePriceCents ?? 100))
  const minDiscount = Math.max(1, Math.min(90, Math.round(policy.minDiscountPercent ?? 30)))

  const original = Math.round(Number(draft.originalPriceCents) || 0)
  const rescue = Math.round(Number(draft.rescuePriceCents) || 0)
  const qty = Math.max(1, Math.min(100, Math.round(Number(draft.quantityTotal) || 1)))

  if (original < minOriginal)
    return { ok: false, reason: `Original value must be at least ${(minOriginal / 100).toFixed(2)}.` }
  if (rescue < minRescue || rescue >= original)
    return { ok: false, reason: 'Rescue price must be lower than the original value.' }

  const savingsPercent = Math.max(1, Math.min(95, Math.round(((original - rescue) / original) * 100)))
  if (savingsPercent < minDiscount)
    return { ok: false, reason: `Rescue bags must offer at least ${minDiscount}% off.` }

  return {
    ok: true,
    savingsPercent,
    originalPriceCents: original,
    rescuePriceCents: rescue,
    quantityTotal: qty,
  }
}

/**
 * Parse an HH:MM wall-clock string into minutes from midnight, or null when malformed.
 */
export function parsePickupMinutes(hhmm: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm ?? '').trim())
  if (!match)
    return null
  const h = Number(match[1])
  const m = Number(match[2])
  if (h < 0 || h > 23 || m < 0 || m > 59)
    return null
  return h * 60 + m
}

/**
 * Check whether the current local minute-of-day is already past a bag's pickup end time.
 */
export function isPickupWindowExpired(pickupEnd: string, currentMinuteOfDay: number): boolean {
  const endMin = parsePickupMinutes(pickupEnd)
  if (endMin === null)
    return false
  return currentMinuteOfDay > endMin
}
