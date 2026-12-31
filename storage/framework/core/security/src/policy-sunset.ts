/**
 * RFC 8594 Policy Sunset, Deprecation Header Builder & Cutover Evaluator.
 *
 * Tracks scheduled API, cryptographic, and statutory regulatory lifecycles
 * (`active`, `deprecated`, `enforce_block`, `sunset`) and builds standard
 * `Deprecation`, `Sunset`, and `Link` HTTP response headers.
 */

export interface PolicySunsetRule {
  policyId: string
  title: string
  deprecationAt?: string
  enforceAt?: string
  sunsetAt: string
  successorUrl?: string
}

export type PolicyLifecyclePhase = 'active' | 'deprecated' | 'enforce_block' | 'sunset'

export interface PolicySunsetEvaluation {
  policyId: string
  title: string
  phase: PolicyLifecyclePhase
  daysUntilSunset: number
  shouldWarn: boolean
  shouldBlock: boolean
  headers: Record<string, string>
}

export function buildSunsetHeaders(rule: PolicySunsetRule): Record<string, string> {
  const headers: Record<string, string> = {}
  const sunsetMs = Date.parse(rule.sunsetAt)

  if (Number.isFinite(sunsetMs)) {
    headers.Sunset = new Date(sunsetMs).toUTCString()
  }

  if (rule.deprecationAt) {
    const depMs = Date.parse(rule.deprecationAt)

    if (Number.isFinite(depMs)) {
      headers.Deprecation = `@${Math.floor(depMs / 1000)}`
    }
  }

  if (rule.successorUrl) {
    // eslint-disable-next-line no-control-regex
    const safeUrl = rule.successorUrl.replace(/[\x00-\x1F\x7F<>]/g, '').trim()

    if (
      !safeUrl.includes('\\')
      && (/^https?:\/\//i.test(safeUrl) || (safeUrl.startsWith('/') && !safeUrl.startsWith('//')))
    ) {
      headers.Link = `<${safeUrl}>; rel="sunset"`
    }
  }

  return headers
}

export function evaluatePolicySunset(rule: PolicySunsetRule, nowMs: number = Date.now()): PolicySunsetEvaluation {
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now()
  const sunsetMs = Date.parse(rule.sunsetAt)

  if (!Number.isFinite(sunsetMs)) {
    return {
      policyId: rule.policyId,
      title: rule.title,
      phase: 'enforce_block',
      daysUntilSunset: 0,
      shouldWarn: true,
      shouldBlock: true,
      headers: buildSunsetHeaders(rule),
    }
  }

  const enforceMs = rule.enforceAt ? Date.parse(rule.enforceAt) : sunsetMs
  const depMs = rule.deprecationAt ? Date.parse(rule.deprecationAt) : Number.POSITIVE_INFINITY

  const daysUntilSunset = Math.ceil((sunsetMs - safeNowMs) / 86_400_000)

  let phase: PolicyLifecyclePhase = 'active'

  if (safeNowMs >= sunsetMs) {
    phase = 'sunset'
  }
  else if (Number.isFinite(enforceMs) && safeNowMs >= enforceMs) {
    phase = 'enforce_block'
  }
  else if (Number.isFinite(depMs) && safeNowMs >= depMs) {
    phase = 'deprecated'
  }

  return {
    policyId: rule.policyId,
    title: rule.title,
    phase,
    daysUntilSunset,
    shouldWarn: phase === 'deprecated' || (phase === 'active' && daysUntilSunset <= 60),
    shouldBlock: phase === 'enforce_block' || phase === 'sunset',
    headers: buildSunsetHeaders(rule),
  }
}
