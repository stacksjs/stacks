import { describe, expect, test } from 'bun:test'
import {
  buildUpcomingInvoicePreview,
  calculateOverage,
  calculatePeriodHours,
  currentBillingPeriod,
  evaluateUsageAdmission,
  isBillingPeriodExpired,
  normalizeSpendCapCents,
} from '../src/metered-billing'

describe('metered-billing primitives', () => {
  test('currentBillingPeriod returns UTC month bounds and detects expiration', () => {
    const feb = currentBillingPeriod(new Date('2026-02-14T12:00:00.000Z'))
    expect(feb.periodStart).toBe('2026-02-01T00:00:00.000Z')
    expect(feb.periodEnd).toBe('2026-02-28T23:59:59.000Z')

    expect(isBillingPeriodExpired(feb.periodEnd, new Date('2026-02-28T23:59:59.000Z'))).toBe(false)
    expect(isBillingPeriodExpired(feb.periodEnd, new Date('2026-03-01T00:00:00.000Z'))).toBe(true)
    expect(isBillingPeriodExpired(null)).toBe(false)
  })

  test('normalizeSpendCapCents accepts null and non-negative integers and rejects invalid values', () => {
    expect(normalizeSpendCapCents(null)).toBeNull()
    expect(normalizeSpendCapCents(undefined)).toBeNull()
    expect(normalizeSpendCapCents(0)).toBe(0)
    expect(normalizeSpendCapCents(5000)).toBe(5000)

    for (const bad of [-1, 12.5, Number.NaN, Number.POSITIVE_INFINITY, '500']) {
      expect(() => normalizeSpendCapCents(bad)).toThrow(RangeError)
    }
  })

  test('calculateOverage computes rounded-up overage blocks cleanly', () => {
    const starter = { includedUnits: 1_000_000, blockSize: 100_000, unitCentsPerBlock: 150, allowOverage: true }
    expect(calculateOverage(500_000, starter)).toEqual({ excessUnits: 0, blocks: 0, amountCents: 0 })
    expect(calculateOverage(1_000_000, starter)).toEqual({ excessUnits: 0, blocks: 0, amountCents: 0 })
    expect(calculateOverage(1_000_001, starter)).toEqual({ excessUnits: 1, blocks: 1, amountCents: 150 })
    expect(calculateOverage(1_250_000, starter)).toEqual({ excessUnits: 250_000, blocks: 3, amountCents: 450 })

    const free = { includedUnits: 100_000, blockSize: 100_000, unitCentsPerBlock: 0, allowOverage: false }
    expect(calculateOverage(200_000, free)).toEqual({ excessUnits: 0, blocks: 0, amountCents: 0 })
  })

  test('evaluateUsageAdmission enforces positive integers, free-tier hard stops, and non-mutating spend caps', () => {
    const starter = { includedUnits: 1_000_000, blockSize: 100_000, unitCentsPerBlock: 150, allowOverage: true }
    const free = { includedUnits: 100_000, blockSize: 100_000, unitCentsPerBlock: 0, allowOverage: false }

    for (const bad of [0, -5, 1.2, Number.NaN]) {
      expect(() => evaluateUsageAdmission({
        currentUnits: 0,
        increment: bad,
        baseMonthlyCents: 0,
        pricing: free,
        spendCapCents: null,
      })).toThrow(RangeError)
    }

    // Free tier hard limit
    const freeBlocked = evaluateUsageAdmission({
      currentUnits: 99_990,
      increment: 20,
      baseMonthlyCents: 0,
      pricing: free,
      spendCapCents: null,
      unitLabel: 'search',
    })
    expect(freeBlocked.allowed).toBe(false)
    expect(freeBlocked.blockedBy).toBe('plan_limit')

    // Paid tier within cap ($29 + $1.50 = $30.50 <= $31.00)
    const withinCap = evaluateUsageAdmission({
      currentUnits: 0,
      increment: 1_050_000,
      baseMonthlyCents: 2900,
      pricing: starter,
      spendCapCents: 3100,
    })
    expect(withinCap.allowed).toBe(true)
    expect(withinCap.overage.amountCents).toBe(150)
    expect(withinCap.projectedTotalCents).toBe(3050)

    // Paid tier exceeding cap ($29 + $3.00 = $32.00 > $31.00)
    const capped = evaluateUsageAdmission({
      currentUnits: 1_050_000,
      increment: 100_000,
      baseMonthlyCents: 2900,
      pricing: starter,
      spendCapCents: 3100,
    })
    expect(capped.allowed).toBe(false)
    expect(capped.blockedBy).toBe('spend_cap')
    expect(capped.projectedTotalCents).toBe(3200)
  })

  test('calculatePeriodHours clamps resources created before the billing period to periodStart', () => {
    const period = currentBillingPeriod(new Date('2026-06-15T12:00:00.000Z'))
    const now = new Date('2026-06-02T00:00:00.000Z') // exactly 24h into June

    // Created 90 days earlier -> must bill only the 24 hours in June
    const hoursOld = calculatePeriodHours('2026-03-01T00:00:00.000Z', period, { now })
    expect(hoursOld).toBe(24)

    // Created 2 hours ago inside June -> bills 2 hours
    const hoursFresh = calculatePeriodHours('2026-06-01T22:00:00.000Z', period, { now })
    expect(hoursFresh).toBe(2)

    // After period end -> clamped to periodEnd, never grows past month length (720h in June)
    const afterEnd = calculatePeriodHours('2026-01-01T00:00:00.000Z', period, { now: new Date('2026-08-01T00:00:00.000Z') })
    expect(afterEnd).toBe(720)
  })

  test('buildUpcomingInvoicePreview combines base plan, overage blocks, hourly resources, and spend cap stats', () => {
    const period = currentBillingPeriod(new Date('2026-06-02T00:00:00.000Z'))
    const preview = buildUpcomingInvoicePreview({
      accountId: 42,
      planTier: 'starter',
      period,
      now: new Date('2026-06-02T00:00:00.000Z'),
      baseItem: {
        code: 'pool.starter',
        description: 'Starter plan (1,000,000 searches included)',
        amountCents: 2900,
      },
      usedUnits: 1_150_000,
      pricing: { includedUnits: 1_000_000, blockSize: 100_000, unitCentsPerBlock: 150, allowOverage: true },
      overageItem: {
        code: 'pool.overage',
        description: 'Shared pool search overage',
        unit: '100k searches',
      },
      hourlyResources: [
        {
          code: 'cluster.eu-prod',
          description: 'Dedicated cluster "EU Prod"',
          hourlyCents: 20,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      spendCapCents: 4000,
    })

    expect(preview.id).toBe('inv_upcoming_42_2026-06')
    expect(preview.lineItems).toHaveLength(3)
    expect(preview.lineItems[1]).toMatchObject({ code: 'pool.overage', quantity: 2, amountCents: 300 })
    expect(preview.lineItems[2]).toMatchObject({ code: 'cluster.eu-prod', quantity: 24, amountCents: 480 })
    expect(preview.subtotalCents).toBe(2900 + 300 + 480)
    expect(preview.capReached).toBe(false)
    expect(preview.capPercent).toBe(92)
  })
})

test('hourly minimums never charge future resources or a period that has not begun', () => {
  const period = currentBillingPeriod(new Date('2026-06-01T00:00:00Z'))
  const now = new Date('2026-06-15T12:00:00Z')
  expect(calculatePeriodHours('2026-06-20T00:00:00Z', period, { now })).toBe(0)
  expect(calculatePeriodHours('2026-07-01T00:00:00Z', period, { now: new Date('2026-07-02T00:00:00Z') })).toBe(0)
  expect(calculatePeriodHours('2026-05-01T00:00:00Z', period, { now: new Date('2026-05-31T00:00:00Z') })).toBe(0)
  expect(calculatePeriodHours('2026-06-15T11:59:59Z', period, { now })).toBe(1)
})
