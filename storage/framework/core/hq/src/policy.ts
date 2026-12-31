import type { UsageState } from './types'
import type { PeriodSpec } from './period'
import { nextPeriodStart, periodFor } from './period'
import { formatUsageHeader, USAGE_HEADER } from './usage-header'

/**
 * What a meter does as an account approaches and passes its allowance.
 *
 * Percentages are whole numbers and every threshold is computed in integers,
 * so 120% of 500 is 600 on every machine rather than 599.9999 on some.
 */
export interface MeterPolicy {
  kind: 'soft-ingest' | 'hard-send' | 'hard-request' | 'overage'
  /** `warn` begins at this share of the limit. */
  warnPercent: number
  /** How far past the limit a unit is still taken in full. */
  gracePercent: number
  /** Past the grace, an ingest meter keeps one unit in this many. Unused by a send. */
  keepEvery: number
}

export type MeterPolicyName = MeterPolicy['kind']

/**
 * Ingest (errors, log lines, pageviews): never refuse. Take everything up to
 * 120% of the allowance, then keep one event in ten. A refusal would be
 * answered by an SDK retrying, which is more load for the same data.
 */
export const SOFT_INGEST: Readonly<MeterPolicy> = Object.freeze({ kind: 'soft-ingest', warnPercent: 80, gracePercent: 20, keepEvery: 10 })

/**
 * Sends (email, SMS): the caller is waiting on the answer and each unit costs
 * money, so after a 20% grace the send is refused with a typed error.
 */
export const HARD_SEND: Readonly<MeterPolicy> = Object.freeze({ kind: 'hard-send', warnPercent: 80, gracePercent: 20, keepEvery: 1 })

/**
 * Request/response APIs on a plan with a hard cap (a free tier): the unit that
 * would pass the limit is refused, the one that reaches it is not. No grace,
 * because the caller is waiting and the limit is what the plan says.
 */
export const HARD_REQUEST: Readonly<MeterPolicy> = Object.freeze({ kind: 'hard-request', warnPercent: 80, gracePercent: 0, keepEvery: 1 })

/**
 * Paid plans that bill past their allowance: never refuse, and report the
 * units past the limit as `overage` for billing to charge.
 */
export const OVERAGE: Readonly<MeterPolicy> = Object.freeze({ kind: 'overage', warnPercent: 80, gracePercent: 0, keepEvery: 1 })

/**
 * Which policy, by name or as an object:
 *
 * - `soft-ingest` (default): ingest. Never refuse; sample past 120%.
 * - `hard-send`: sends that cost money. Refuse past a 20% grace.
 * - `hard-request`: a metered API on a capped plan. Refuse past the limit exactly.
 * - `overage`: a metered API on a paid plan. Never refuse; report the overage.
 */
export function resolvePolicy(policy: MeterPolicy | MeterPolicyName | undefined): MeterPolicy {
  if (policy === undefined || policy === 'soft-ingest')
    return SOFT_INGEST
  if (policy === 'hard-send')
    return HARD_SEND
  if (policy === 'hard-request')
    return HARD_REQUEST
  if (policy === 'overage')
    return OVERAGE

  return policy
}

export interface UsageEvaluation {
  state: UsageState
  /** Whether the unit that brought usage to `used` is taken. */
  allowed: boolean
  used: number
  limit: number | null
  /** The last count taken in full: the limit plus its grace. `null` when unlimited. */
  ceiling: number | null
  /** Units past the limit, present once there are any: what an `overage` plan bills. */
  overage?: number
}

function count(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

function unlimited(limit: number | null | undefined): limit is null | undefined {
  return limit === null || limit === undefined || limit === Number.POSITIVE_INFINITY
}

/** The last count a policy takes in full: the limit plus its grace. */
// eslint-disable-next-line pickier/no-unused-vars
export function graceCeiling(limit: number, policy?: MeterPolicy | MeterPolicyName): number
// eslint-disable-next-line pickier/no-unused-vars
export function graceCeiling(limit: null, policy?: MeterPolicy | MeterPolicyName): null
// eslint-disable-next-line pickier/no-unused-vars
export function graceCeiling(limit: number | null, policy?: MeterPolicy | MeterPolicyName): number | null

export function graceCeiling(limit: number | null, policy?: MeterPolicy | MeterPolicyName): number | null {
  if (unlimited(limit))
    return null

  const allowance = count(limit)
  const { gracePercent } = resolvePolicy(policy)
  return allowance + Math.floor(allowance * count(gracePercent) / 100)
}

/**
 * Decide where `used` stands against `limit`. Pure: no clock, no randomness,
 * no I/O, so the same inputs always give the same answer.
 *
 * `used` is the count INCLUDING the unit being decided, so `allowed` answers
 * "is the unit that made it `used` taken?". To report standing usage with no
 * unit in hand, pass the current count and read only `state`.
 *
 * Past the ceiling an ingest meter keeps every `keepEvery`th unit. Which one
 * is decided by `sequence`, the number of units SEEN past the ceiling, kept
 * or not. It defaults to `used - ceiling`, which is right when `used` counts
 * everything received. A caller that counts only what it kept must pass the
 * sequence itself, or the count stops advancing on the first dropped unit and
 * every later one gets the same answer (`createCounter().admit` does this).
 */
export function evaluate(
  used: number,
  limit: number | null,
  policy?: MeterPolicy | MeterPolicyName,
  sequence?: number,
): UsageEvaluation {
  const resolved = resolvePolicy(policy)
  const total = count(used)
  if (unlimited(limit))
    return { state: 'ok', allowed: true, used: total, limit: null, ceiling: null }

  const allowance = count(limit)
  const ceiling = graceCeiling(allowance, resolved)
  const base = { used: total, limit: allowance, ceiling }

  const overage = total > allowance ? { overage: total - allowance } : {}
  if (resolved.kind === 'overage' && total > allowance)
    return { ...base, ...overage, state: 'over', allowed: true }

  if (total > ceiling) {
    if (resolved.kind === 'hard-send' || resolved.kind === 'hard-request')
      return { ...base, ...overage, state: 'over', allowed: false }

    const keepEvery = Math.max(1, count(resolved.keepEvery))
    const seen = sequence === undefined ? total - ceiling : count(sequence)
    return { ...base, ...overage, state: 'sampled', allowed: seen > 0 && seen % keepEvery === 0 }
  }

  if (total >= allowance)
    return { ...base, ...overage, state: 'over', allowed: true }
  if (total * 100 >= allowance * count(resolved.warnPercent))
    return { ...base, state: 'warn', allowed: true }

  return { ...base, state: 'ok', allowed: true }
}

export interface QuotaExceededErrorDetails {
  meter: string
  used: number
  limit: number
  upgradeUrl?: string | null
}

export interface QuotaExceededErrorJson {
  error: 'quota_exceeded'
  meter: string
  used: number
  limit: number
  upgradeUrl: string | null
}

export interface EnforceQuotaOptions {
  policy?: MeterPolicy | MeterPolicyName
  upgradeUrl?: string | null
}

export interface QuotaExceededResponseOptions {
  period?: PeriodSpec
  now?: Date
  upgradeUrl?: string | null
  headers?: Readonly<Record<string, string>>
}

/** A send refused because the account is past its allowance and its grace. */
export class QuotaExceededError extends Error {
  readonly code = 'quota_exceeded' as const
  readonly meter: string
  readonly used: number
  readonly limit: number
  readonly upgradeUrl: string | null

  constructor(details: QuotaExceededErrorDetails) {
    super(`Usage limit exceeded for ${details.meter}: ${details.used} of ${details.limit}`)
    this.name = 'QuotaExceededError'
    this.meter = details.meter
    this.used = details.used
    this.limit = details.limit
    this.upgradeUrl = details.upgradeUrl ?? null
  }

  toJSON(): QuotaExceededErrorJson {
    return { error: this.code, meter: this.meter, used: this.used, limit: this.limit, upgradeUrl: this.upgradeUrl }
  }
}

/**
 * `evaluate`, throwing `QuotaExceededError` when the unit is not taken. Meant
 * for sends; an ingest route should branch on `allowed` and still answer 2xx.
 */
export function enforceQuota(
  meter: string,
  used: number,
  limit: number | null,
  options: EnforceQuotaOptions = {},
): UsageEvaluation & { allowed: true } {
  const evaluation = evaluate(used, limit, options.policy ?? HARD_SEND)
  if (!evaluation.allowed)
    throw new QuotaExceededError({ meter, used: evaluation.used, limit: evaluation.limit ?? 0, upgradeUrl: options.upgradeUrl })
  return evaluation as UsageEvaluation & { allowed: true }
}

/** What `quotaExceededResponse` needs: an error, or a refused admission with its meter. */
export type QuotaRefusal = QuotaExceededError | (UsageEvaluation & { meter: string })

/**
 * A refused unit as an HTTP 429 (stacksjs/stacks#3557): `Retry-After` counting
 * down to the start of the next period, the `X-HQ-Usage` header, and a JSON
 * body every metered service answers the same way:
 *
 * ```json
 * { "error": "quota_exceeded", "meter": "requests", "used": 1000, "limit": 1000,
 *   "period": "2026-12", "resetAt": "2027-01-01T00:00:00.000Z", "upgradeUrl": "https://..." }
 * ```
 */
export function quotaExceededResponse(
  refusal: QuotaRefusal,
  options: QuotaExceededResponseOptions = {},
): Response {
  const now = options.now ?? new Date()
  const used = refusal.used
  const limit = refusal instanceof QuotaExceededError ? refusal.limit : (refusal.limit ?? 0)
  const upgradeUrl = options.upgradeUrl ?? (refusal instanceof QuotaExceededError ? refusal.upgradeUrl : null)
  const resetAt = nextPeriodStart(options.period, now)
  const headers = new Headers({
    'content-type': 'application/json',
    'cache-control': 'no-store',
    [USAGE_HEADER]: formatUsageHeader({ meter: refusal.meter, used, limit, state: 'over', upgradeUrl }),
    ...options.headers,
  })
  if (resetAt)
    headers.set('retry-after', String(Math.max(1, Math.ceil((resetAt.getTime() - now.getTime()) / 1000))))
  return new Response(JSON.stringify({
    error: 'quota_exceeded',
    message: `Usage limit reached for ${refusal.meter}: ${used} of ${limit}.`,
    meter: refusal.meter,
    used,
    limit,
    period: periodFor(options.period, now),
    resetAt: resetAt?.toISOString() ?? null,
    upgradeUrl,
  }), { status: 429, headers })
}
