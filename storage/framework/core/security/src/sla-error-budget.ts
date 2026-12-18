/**
 * Rolling Availability SLO & Error-Budget Burn-Rate Calculator.
 *
 * Implements Google SRE multi-window error-budget math (e.g. 99.9% SLO -> 0.1%
 * allowed error budget; burn rate >= 14.4x triggers immediate fast-burn paging).
 */

export interface SloWindowInput {
  serviceName: string
  sloTargetPercent: number // e.g. 99.9
  totalRequests: number
  failedRequests: number
  p95LatencyMs?: number
  maxP95LatencyMs?: number
}

export interface SloBurnVerdict {
  serviceName: string
  sloTargetPercent: number
  observedAvailabilityPercent: number
  allowedErrorRate: number
  observedErrorRate: number
  burnRate: number
  alertTier: 'healthy' | 'slow_burn_ticket' | 'fast_burn_page'
  latencyBreached: boolean
  summary: string
}

export function evaluateSloErrorBudget(input: SloWindowInput): SloBurnVerdict {
  const target = Math.max(90, Math.min(99.999, Number(input.sloTargetPercent)))
  const total = Math.max(0, Math.floor(Number(input.totalRequests)))
  const failed = Math.max(0, Math.min(total, Math.floor(Number(input.failedRequests))))

  const allowedErrorRate = Math.max(1e-6, (100 - target) / 100)
  const observedErrorRate = total > 0 ? failed / total : 0
  const observedAvailabilityPercent = Number(((1 - observedErrorRate) * 100).toFixed(4))
  const burnRate = Number((observedErrorRate / allowedErrorRate).toFixed(2))
  const latencyBreached = input.p95LatencyMs !== undefined
    && input.maxP95LatencyMs !== undefined
    && input.p95LatencyMs > input.maxP95LatencyMs

  let alertTier: SloBurnVerdict['alertTier'] = 'healthy'
  if (burnRate >= 14.4)
    alertTier = 'fast_burn_page'
  else if (burnRate >= 3.0 || latencyBreached)
    alertTier = 'slow_burn_ticket'

  const summary = alertTier === 'fast_burn_page'
    ? `CRITICAL fast-burn (${burnRate}x error budget) on ${input.serviceName}: ${observedAvailabilityPercent}% vs ${target}% SLO.`
    : alertTier === 'slow_burn_ticket'
      ? `Elevated burn (${burnRate}x) or p95 latency breach on ${input.serviceName}.`
      : `${input.serviceName} healthy at ${observedAvailabilityPercent}% availability (${burnRate}x burn).`

  return {
    serviceName: input.serviceName.trim().slice(0, 80),
    sloTargetPercent: target,
    observedAvailabilityPercent,
    allowedErrorRate: Number(allowedErrorRate.toFixed(6)),
    observedErrorRate: Number(observedErrorRate.toFixed(6)),
    burnRate,
    alertTier,
    latencyBreached,
    summary,
  }
}
