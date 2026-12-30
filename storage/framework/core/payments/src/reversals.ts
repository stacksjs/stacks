/**
 * Pure payment reversal (card dispute and external refund) triage helpers.
 *
 * Zero runtime imports so both server handlers (`@stacksjs/payments`) and
 * browser dashboards (`@stacksjs/payments/reversals`) share one source of
 * truth for fund-hold rules, evidence-deadline urgency, sorting, and totals.
 */

export const DISPUTE_URGENT_WINDOW_SECONDS: number = 72 * 3600
export const DISPUTE_SOON_WINDOW_SECONDS: number = 7 * 86_400

export type DisputeUrgency = 'overdue' | 'urgent' | 'soon' | 'open' | 'none'

export interface ReversalLike {
  id?: number | string
  kind: 'dispute' | 'refund' | string
  status?: string | null
  amountCents?: number
  withdrawnCents?: number
  currency?: string | null
  evidenceDueAt?: number | null
}

export interface ReversalCurrencyTotal {
  currency: string
  amountCents: number
}

export interface ReversalSummary {
  total: number
  disputes: number
  refunds: number
  urgentCount: number
  overdueCount: number
  heldByCurrency: ReversalCurrencyTotal[]
}

const FUND_HOLDING_DISPUTE_STATUSES = new Set(['needs_response', 'under_review', 'lost'])

/**
 * Whether Stripe holds disputed funds from the balance for this dispute status.
 * Inquiries (`warning_needs_response`, `warning_under_review`, `warning_closed`)
 * and `won` disputes do not hold funds.
 */
export function disputeHoldsFunds(status: string | null | undefined): boolean {
  return Boolean(status && FUND_HOLDING_DISPUTE_STATUSES.has(status))
}

/**
 * Classify how soon a dispute's evidence deadline (`evidenceDueAt`, Unix epoch seconds) arrives.
 */
export function disputeUrgency(
  evidenceDueAt: number | null | undefined,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): DisputeUrgency {
  if (typeof evidenceDueAt !== 'number' || !Number.isFinite(evidenceDueAt) || evidenceDueAt <= 0)
    return 'none'

  const remaining = evidenceDueAt - nowSeconds
  if (remaining <= 0)
    return 'overdue'
  if (remaining <= DISPUTE_URGENT_WINDOW_SECONDS)
    return 'urgent'
  if (remaining <= DISPUTE_SOON_WINDOW_SECONDS)
    return 'soon'

  return 'open'
}

const URGENCY_RANK: Record<DisputeUrgency, number> = {
  overdue: 0,
  urgent: 1,
  soon: 2,
  open: 3,
  none: 4,
}

/**
 * Comparator placing open disputes with the earliest evidence deadline first,
 * followed by other disputes, then external refunds.
 */
export function compareReversalsByUrgency<T extends ReversalLike>(
  a: T,
  b: T,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): number {
  const aDispute = a.kind === 'dispute'
  const bDispute = b.kind === 'dispute'
  if (aDispute !== bDispute)
    return aDispute ? -1 : 1

  if (aDispute && bDispute) {
    const aUrgency = disputeUrgency(a.evidenceDueAt, nowSeconds)
    const bUrgency = disputeUrgency(b.evidenceDueAt, nowSeconds)
    if (URGENCY_RANK[aUrgency] !== URGENCY_RANK[bUrgency])
      return URGENCY_RANK[aUrgency] - URGENCY_RANK[bUrgency]

    const aDue = typeof a.evidenceDueAt === 'number' && a.evidenceDueAt > 0 ? a.evidenceDueAt : Number.MAX_SAFE_INTEGER
    const bDue = typeof b.evidenceDueAt === 'number' && b.evidenceDueAt > 0 ? b.evidenceDueAt : Number.MAX_SAFE_INTEGER
    if (aDue !== bDue)
      return aDue - bDue
  }

  return String(a.id ?? '').localeCompare(String(b.id ?? ''), 'en', { numeric: true })
}

/** Return a new array of reversals sorted from most urgent to least urgent. */
export function sortReversalsByUrgency<T extends ReversalLike>(
  rows: readonly T[],
  nowSeconds: number = Math.floor(Date.now() / 1000),
): T[] {
  return [...rows].sort((a, b) => compareReversalsByUrgency(a, b, nowSeconds))
}

/** Summarize an open reversal queue by counts, urgency, and held funds per currency. */
export function summarizeReversals(
  rows: readonly ReversalLike[],
  nowSeconds: number = Math.floor(Date.now() / 1000),
): ReversalSummary {
  let disputes = 0
  let refunds = 0
  let urgentCount = 0
  let overdueCount = 0
  const heldMap = new Map<string, number>()

  for (const row of rows) {
    if (row.kind === 'dispute') {
      disputes += 1
      const urgency = disputeUrgency(row.evidenceDueAt, nowSeconds)

      if (urgency === 'overdue') {
        overdueCount += 1
        urgentCount += 1
      }
      else if (urgency === 'urgent') {
        urgentCount += 1
      }
    }
    else {
      refunds += 1
    }

    const held = Math.round(Number(row.withdrawnCents ?? 0))

    if (Number.isSafeInteger(held) && held > 0) {
      const currency = String(row.currency || 'USD').trim().toUpperCase() || 'USD'
      heldMap.set(currency, (heldMap.get(currency) ?? 0) + held)
    }
  }

  const heldByCurrency = [...heldMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, amountCents]) => ({ currency, amountCents }))

  return {
    total: rows.length,
    disputes,
    refunds,
    urgentCount,
    overdueCount,
    heldByCurrency,
  }
}
