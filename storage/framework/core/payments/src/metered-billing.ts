/**
 * Metered billing primitives: UTC billing periods & rollover, overage block
 * math, non-mutating spend-cap admission checks, period-clamped hourly
 * resource billing, and driver-agnostic upcoming invoice previews.
 *
 * Pure and database/provider-neutral so any Stacks SaaS can compute live
 * overage, enforce hard spend caps before persisting usage, and preview
 * upcoming invoices consistently across Stripe, free tiers, and test runs.
 */

import type { CurrencyCode } from './driver/types'
import { parseSqlTimestamp } from './sql-timestamp'

export interface BillingPeriodBounds {
  periodStart: string
  periodEnd: string
}

export interface OveragePricing {
  /** Units included in the plan before overage starts. */
  includedUnits: number
  /** Billing increment for overage units (e.g. `100_000` for per-100k blocks, `1_000` for per-1k). */
  blockSize: number
  /** Minor currency units charged per overage block. */
  unitCentsPerBlock: number
  /** When false, usage past `includedUnits` is blocked instead of billed as overage. */
  allowOverage: boolean
}

export interface OverageCalculation {
  excessUnits: number
  blocks: number
  amountCents: number
}

export interface UsageAdmissionInput {
  currentUnits: number
  increment: number
  baseMonthlyCents: number
  /** Optional already-accrued add-on or hourly resource spend in minor units. */
  extraCents?: number
  pricing: OveragePricing
  spendCapCents: number | null
  /** Optional unit label used in human-readable refusal reasons (default `'units'`). */
  unitLabel?: string
  /** Optional plan label used in refusal reasons (default `'Free tier'`). */
  planLabel?: string
}

export type UsageAdmissionBlockReason = 'plan_limit' | 'spend_cap'

export type UsageAdmissionResult =
  | {
    allowed: true
    blockedBy?: undefined
    reason?: undefined
    nextUnits: number
    overage: OverageCalculation
    projectedTotalCents: number
    spendCapCents: number | null
  }
  | {
    allowed: false
    blockedBy: UsageAdmissionBlockReason
    reason: string
    nextUnits: number
    overage: OverageCalculation
    projectedTotalCents: number
    spendCapCents: number | null
  }

export interface UpcomingInvoiceLineItem {
  code: string
  description: string
  quantity: number
  unit: string
  unitCents: number
  amountCents: number
}

export interface HourlyResourceCharge {
  code: string
  description: string
  /** Minor units per hour (already multiplied by node/instance count if applicable). */
  hourlyCents: number
  /** When the resource started running; clamped to `periodStart` when older than the period. */
  createdAt?: string | Date | null
  /** Minimum hours billed for an active resource inside the period (default `1`). */
  minimumHours?: number
  /** Floor of already-recorded hours to take the max against (default `0`). */
  recordedHours?: number
}

export type UpcomingInvoiceStatus = 'upcoming' | 'paid'

export interface UpcomingInvoicePreview<TPlan extends string = string> {
  id: string
  status: UpcomingInvoiceStatus
  periodStart: string
  periodEnd: string
  currency: CurrencyCode
  planTier: TPlan
  lineItems: UpcomingInvoiceLineItem[]
  subtotalCents: number
  totalCents: number
  spendCapCents: number | null
  capReached: boolean
  capPercent: number | null
}

export interface UpcomingInvoiceInput<TPlan extends string = string> {
  /** Account/team identifier used in the preview invoice id. */
  accountId: string | number
  planTier: TPlan
  period: BillingPeriodBounds
  currency?: CurrencyCode
  baseItem: {
    code: string
    description: string
    amountCents: number
    unit?: string
  }
  usedUnits: number
  pricing: OveragePricing
  overageItem?: {
    code?: string
    description?: string
    unit?: string
  }
  hourlyResources?: readonly HourlyResourceCharge[]
  extraLineItems?: readonly UpcomingInvoiceLineItem[]
  spendCapCents: number | null
  now?: Date
}

function toTimestampMs(value: string | Date | null | undefined): number {
  if (value === null || value === undefined || value === '')
    return Number.NaN

  return value instanceof Date ? value.getTime() : parseSqlTimestamp(value).getTime()
}

/**
 * UTC calendar month billing window containing `now`:
 * `YYYY-MM-01T00:00:00.000Z` through the last second of that month.
 */
export function currentBillingPeriod(now: Date = new Date()): BillingPeriodBounds {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0))
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0, 23, 59, 59))
  return { periodStart: start.toISOString(), periodEnd: end.toISOString() }
}

/** Whether `now` is strictly past a stored billing period's `periodEnd`. */
export function isBillingPeriodExpired(
  periodEnd: string | Date | null | undefined,
  now: Date = new Date(),
): boolean {
  const endMs = toTimestampMs(periodEnd)
  return Number.isFinite(endMs) && now.getTime() > endMs
}

/**
 * Validate a spend cap in minor currency units: `null` (no cap) or a
 * non-negative safe integer. Throws `RangeError` otherwise.
 */
export function normalizeSpendCapCents(value: unknown): number | null {
  if (value === null || value === undefined || value === '')
    return null
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new RangeError('spendCapCents must be null or a non-negative integer.')

  return value
}

/**
 * Compute integer overage blocks and charge in minor units for `usedUnits`.
 * Returns zero when overage is disabled, price is non-positive, or usage is
 * within `includedUnits`.
 */
export function calculateOverage(usedUnits: number, pricing: OveragePricing): OverageCalculation {
  if (!pricing.allowOverage || pricing.unitCentsPerBlock <= 0)
    return { excessUnits: 0, blocks: 0, amountCents: 0 }
  if (!Number.isFinite(pricing.blockSize) || pricing.blockSize <= 0)
    throw new RangeError('Overage blockSize must be a positive number.')

  const safeUsed = Number.isFinite(usedUnits) && usedUnits > 0 ? usedUnits : 0
  const safeIncluded = Number.isFinite(pricing.includedUnits) && pricing.includedUnits > 0 ? pricing.includedUnits : 0
  const excessUnits = Math.max(0, safeUsed - safeIncluded)
  if (excessUnits === 0)
    return { excessUnits: 0, blocks: 0, amountCents: 0 }

  const blocks = Math.ceil(excessUnits / pricing.blockSize)
  return {
    excessUnits,
    blocks,
    amountCents: blocks * pricing.unitCentsPerBlock,
  }
}

/**
 * Pure, non-mutating usage admission decision. Call BEFORE writing updated
 * usage counters so plan-limit or spend-cap refusals never inflate billed usage.
 * Throws `RangeError` when `increment` is not a positive safe integer.
 */
export function evaluateUsageAdmission(input: UsageAdmissionInput): UsageAdmissionResult {
  if (!Number.isSafeInteger(input.increment) || input.increment < 1)
    throw new RangeError('Usage increment must be a positive whole number.')

  const currentUnits = Number.isFinite(input.currentUnits) && input.currentUnits > 0 ? input.currentUnits : 0
  const nextUnits = currentUnits + input.increment
  const unitLabel = input.unitLabel ?? 'units'
  const planLabel = input.planLabel ?? 'Free tier'
  const extraCents = Number.isFinite(input.extraCents) && (input.extraCents ?? 0) > 0 ? input.extraCents! : 0
  const spendCapCents = input.spendCapCents === null ? null : normalizeSpendCapCents(input.spendCapCents)

  if (!input.pricing.allowOverage && nextUnits > input.pricing.includedUnits) {
    return {
      allowed: false,
      blockedBy: 'plan_limit',
      reason: `${planLabel} monthly ${unitLabel} limit (${input.pricing.includedUnits.toLocaleString()}) reached.`,
      nextUnits,
      overage: { excessUnits: 0, blocks: 0, amountCents: 0 },
      projectedTotalCents: input.baseMonthlyCents + extraCents,
      spendCapCents,
    }
  }

  const overage = calculateOverage(nextUnits, input.pricing)
  const projectedTotalCents = input.baseMonthlyCents + overage.amountCents + extraCents

  if (spendCapCents !== null && projectedTotalCents > spendCapCents) {
    return {
      allowed: false,
      blockedBy: 'spend_cap',
      reason: 'Monthly spend cap reached. Raise your spend cap in Billing to continue.',
      nextUnits,
      overage,
      projectedTotalCents,
      spendCapCents,
    }
  }

  return {
    allowed: true,
    nextUnits,
    overage,
    projectedTotalCents,
    spendCapCents,
  }
}

/**
 * Billable hours for an active hourly resource strictly inside `period`:
 * clamps start to `max(createdAt, periodStart)` and end to `min(now, periodEnd)`
 * so long-running resources are never double-billed for prior months.
 */
export function calculatePeriodHours(
  createdAt: string | Date | null | undefined,
  period: BillingPeriodBounds,
  options: { now?: Date, minimumHours?: number, recordedHours?: number } = {},
): number {
  const nowMs = (options.now ?? new Date()).getTime()
  const periodStartMs = toTimestampMs(period.periodStart)
  const periodEndMs = toTimestampMs(period.periodEnd)
  const effectiveNowMs = Number.isFinite(periodEndMs) ? Math.min(nowMs, periodEndMs) : nowMs

  const rawCreatedMs = toTimestampMs(createdAt)
  const createdMs = Number.isFinite(rawCreatedMs) ? rawCreatedMs : effectiveNowMs
  const billableStartMs = Number.isFinite(periodStartMs) ? Math.max(createdMs, periodStartMs) : createdMs

  if (billableStartMs > effectiveNowMs)
    return 0

  const minHours = options.minimumHours ?? 1
  const recordedHours = options.recordedHours ?? 0
  const elapsedHours = Math.max(minHours, Math.ceil(Math.max(0, effectiveNowMs - billableStartMs) / 3_600_000))
  return Math.max(elapsedHours, recordedHours)
}

/**
 * Compose a driver-agnostic upcoming invoice preview from plan base fee,
 * metered overage blocks, period-clamped hourly resources, and spend cap.
 */
export function buildUpcomingInvoicePreview<TPlan extends string = string>(
  input: UpcomingInvoiceInput<TPlan>,
): UpcomingInvoicePreview<TPlan> {
  const lineItems: UpcomingInvoiceLineItem[] = [
    {
      code: input.baseItem.code,
      description: input.baseItem.description,
      quantity: 1,
      unit: input.baseItem.unit ?? 'month',
      unitCents: input.baseItem.amountCents,
      amountCents: input.baseItem.amountCents,
    },
  ]

  const overage = calculateOverage(input.usedUnits, input.pricing)

  if (overage.amountCents > 0) {
    lineItems.push({
      code: input.overageItem?.code ?? 'usage.overage',
      description: input.overageItem?.description ?? 'Metered usage overage',
      quantity: overage.blocks,
      unit: input.overageItem?.unit ?? `${input.pricing.blockSize.toLocaleString()} units`,
      unitCents: input.pricing.unitCentsPerBlock,
      amountCents: overage.amountCents,
    })
  }

  for (const resource of input.hourlyResources ?? []) {
    const hours = calculatePeriodHours(resource.createdAt, input.period, {
      now: input.now,
      minimumHours: resource.minimumHours,
      recordedHours: resource.recordedHours,
    })
    lineItems.push({
      code: resource.code,
      description: resource.description,
      quantity: hours,
      unit: 'hour',
      unitCents: resource.hourlyCents,
      amountCents: hours * resource.hourlyCents,
    })
  }

  if (input.extraLineItems?.length)
    lineItems.push(...input.extraLineItems)

  const subtotalCents = lineItems.reduce((sum, item) => sum + item.amountCents, 0)
  const spendCapCents = input.spendCapCents === null ? null : normalizeSpendCapCents(input.spendCapCents)
  const capReached = spendCapCents !== null && subtotalCents >= spendCapCents
  const capPercent = spendCapCents !== null && spendCapCents > 0
    ? Math.min(100, Math.round((subtotalCents / spendCapCents) * 100))
    : null

  return {
    id: `inv_upcoming_${input.accountId}_${String(input.period.periodStart).slice(0, 7)}`,
    status: 'upcoming',
    periodStart: String(input.period.periodStart),
    periodEnd: String(input.period.periodEnd),
    currency: (input.currency ?? 'usd').toLowerCase(),
    planTier: input.planTier,
    lineItems,
    subtotalCents,
    totalCents: subtotalCents,
    spendCapCents,
    capReached,
    capPercent,
  }
}
