/**
 * Multi-merchant active cart summaries and availability status formatting.
 *
 * Allows a marketplace customer to keep independent baskets across multiple
 * restaurants/merchants simultaneously, inspect all active carts on one screen,
 * and see accurate item counts and next-open messaging.
 *
 * Pure and runtime-agnostic: safe on server, web storefront, and native Craft.
 */

export interface MerchantCartLine {
  productId: number
  name?: string
  quantity: number
  unitCents: number
  modifierDeltaCents?: number
}

export interface MerchantCartSnapshot {
  slug: string
  businessName?: string
  photo?: string
  currency?: string
  savedAt: number
  lines: MerchantCartLine[]
}

export interface MerchantCartSummary {
  slug: string
  businessName: string
  photo: string
  currency: string
  savedAt: number
  itemCount: number
  subtotalCents: number
  /** Concise human-readable preview of dishes inside this cart (e.g. "2 × Wrap, Fries + 1 more"). */
  lineSummary: string
}

/** Build a concise single-line preview of the dishes inside a merchant cart. */
export function summarizeCartLines(lines: readonly MerchantCartLine[], maxItems = 2): string {
  const clean = lines.filter((line) => {
    const qty = Number(line?.quantity ?? 0)
    return Number.isFinite(qty) && qty > 0 && String(line?.name ?? '').trim().length > 0
  })
  if (clean.length === 0)
    return ''
  const limit = Number.isFinite(maxItems) ? Math.max(1, Math.round(maxItems)) : 2
  const shown = clean.slice(0, limit).map((line) => {
    const qty = Math.max(1, Math.round(Number(line.quantity)))
    const name = String(line.name ?? '').trim()
    return qty > 1 ? `${qty} × ${name}` : name
  })
  const overflow = clean.length - shown.length
  return overflow > 0 ? `${shown.join(', ')} + ${overflow} more` : shown.join(', ')
}

export interface SummarizeCartsOptions {
  /** Current timestamp in ms (default Date.now()). */
  nowMs?: number
  /** Maximum cart age in ms before expiration (default 24h). */
  maxAgeMs?: number
}

export const DEFAULT_CART_MAX_AGE_MS = 24 * 60 * 60 * 1000

/** Summarize, prune, and sort active multi-merchant carts from newest to oldest. */
export function summarizeMerchantCarts(
  carts: MerchantCartSnapshot[],
  options: SummarizeCartsOptions = {},
): MerchantCartSummary[] {
  const now = options.nowMs ?? Date.now()
  const maxAge = options.maxAgeMs ?? DEFAULT_CART_MAX_AGE_MS
  const summaries: MerchantCartSummary[] = []

  for (const cart of carts) {
    const slug = String(cart.slug ?? '').trim()
    if (!slug)
      continue
    const savedAt = Number(cart.savedAt)
    if (!Number.isFinite(savedAt) || (maxAge > 0 && now - savedAt > maxAge))
      continue

    const lines = Array.isArray(cart.lines) ? cart.lines : []
    let itemCount = 0
    let subtotalCents = 0
    for (const line of lines) {
      const rawQty = Number(line?.quantity ?? 0)
      if (!Number.isFinite(rawQty))
        continue
      const qty = Math.max(0, Math.round(rawQty))
      if (qty <= 0)
        continue
      const rawUnit = Number(line?.unitCents ?? 0)
      const rawDelta = Number(line?.modifierDeltaCents ?? 0)
      const unit = Number.isFinite(rawUnit) ? Math.max(0, Math.round(rawUnit)) : 0
      const delta = Number.isFinite(rawDelta) ? Math.round(rawDelta) : 0
      itemCount += qty
      subtotalCents += Math.max(0, unit + delta) * qty
    }

    if (itemCount <= 0)
      continue

    summaries.push({
      slug,
      businessName: String(cart.businessName ?? '').trim() || slug,
      photo: String(cart.photo ?? ''),
      currency: String(cart.currency ?? 'usd'),
      savedAt,
      itemCount,
      subtotalCents,
      lineSummary: summarizeCartLines(lines),
    })
  }

  return summaries.sort((a, b) => b.savedAt - a.savedAt || a.slug.localeCompare(b.slug))
}

/** Return total item quantity across all active merchant carts. */
export function totalCartItemCount(carts: Array<Pick<MerchantCartSummary, 'itemCount'>>): number {
  let total = 0
  for (const cart of carts) {
    const count = Number(cart.itemCount ?? 0)
    if (Number.isFinite(count) && count > 0)
      total += count
  }
  return total
}

/** Format a store's closed / next-available status line for a cart card. */
export function formatStoreNextAvailable(input: {
  openState: 'open' | 'closed' | 'unknown'
  opensInMinutes?: number | null
  nextOpenLabel?: string | null
}): string {
  if (input.openState === 'open')
    return ''
  const mins = typeof input.opensInMinutes === 'number' && Number.isFinite(input.opensInMinutes)
    ? Math.round(input.opensInMinutes)
    : null
  if (mins !== null && mins > 0 && mins <= 90)
    return `Closed · Available in ${mins} min`
  const nextLabel = String(input.nextOpenLabel ?? '').trim()
  if (nextLabel)
    return `Closed · Available at ${nextLabel}`
  return 'Closed'
}
