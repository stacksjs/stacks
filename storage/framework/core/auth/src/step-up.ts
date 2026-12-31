/**
 * Asymmetric step-up authentication policy helper.
 *
 * Allows applications to enforce fresh Passkey / WebAuthn / TOTP / password
 * re-verification before destructive or security-lowering actions (disarming
 * alarms, releasing Legal Holds, changing geofences, exporting sensitive
 * evidence) while explicitly guaranteeing zero-friction safety overrides
 * (such as Emergency Fleet Halt / Kill Switch).
 */

export type StepUpFactor = 'passkey' | 'totp' | 'password'

export interface StepUpSessionContext {
  userId?: number | string | null
  /** ISO timestamp or Unix ms of the user's most recent strong re-verification. */
  lastVerifiedAt?: string | number | Date | null
  /** Which factor satisfied `lastVerifiedAt`. */
  verifiedFactor?: StepUpFactor | null
}

export interface StepUpPolicy {
  /** Actions that MUST bypass step-up friction for immediate physical safety. */
  safetyBypassActions?: readonly string[]
  /** Actions that require recent strong re-verification. */
  protectedActions: readonly string[]
  /** Maximum age in seconds for a recent verification to remain valid (default 300 s). */
  maxAgeSeconds?: number
  /** Accepted authentication factors (default `['passkey', 'totp', 'password']`). */
  allowedFactors?: readonly StepUpFactor[]
}

export interface StepUpDecision {
  allowed: boolean
  bypassedForSafety: boolean
  requiresStepUp: boolean
  reason?: string
  maxAgeSeconds: number
  allowedFactors: StepUpFactor[]
}

function toMs(value: string | number | Date | null | undefined): number | null {
  if (value === null || value === undefined)
    return null
  if (value instanceof Date)
    return Number.isFinite(value.getTime()) ? value.getTime() : null
  if (typeof value === 'number')
    return Number.isFinite(value) ? value : null

  const parsed = new Date(value).getTime()
  return Number.isFinite(parsed) ? parsed : null
}

export function evaluateStepUpRequirement(
  action: string,
  session: StepUpSessionContext,
  policy: StepUpPolicy,
  now: Date = new Date(),
): StepUpDecision {
  const maxAgeSeconds = Math.max(30, Math.floor(policy.maxAgeSeconds ?? 300))
  const allowedFactors: StepUpFactor[] = policy.allowedFactors && policy.allowedFactors.length > 0
    ? [...policy.allowedFactors]
    : ['passkey', 'totp', 'password']

  if (policy.safetyBypassActions?.includes(action)) {
    return {
      allowed: true,
      bypassedForSafety: true,
      requiresStepUp: false,
      maxAgeSeconds,
      allowedFactors,
    }
  }

  if (!policy.protectedActions.includes(action)) {
    return {
      allowed: true,
      bypassedForSafety: false,
      requiresStepUp: false,
      maxAgeSeconds,
      allowedFactors,
    }
  }

  if (!session.userId) {
    return {
      allowed: false,
      bypassedForSafety: false,
      requiresStepUp: true,
      reason: 'Authenticated user session is required.',
      maxAgeSeconds,
      allowedFactors,
    }
  }

  const verifiedMs = toMs(session.lastVerifiedAt)

  if (verifiedMs === null || !session.verifiedFactor) {
    return {
      allowed: false,
      bypassedForSafety: false,
      requiresStepUp: true,
      reason: `Fresh ${allowedFactors.join('/')} verification is required for "${action}".`,
      maxAgeSeconds,
      allowedFactors,
    }
  }

  if (!allowedFactors.includes(session.verifiedFactor)) {
    return {
      allowed: false,
      bypassedForSafety: false,
      requiresStepUp: true,
      reason: `Factor "${session.verifiedFactor}" does not satisfy step-up policy for "${action}".`,
      maxAgeSeconds,
      allowedFactors,
    }
  }

  const ageSeconds = (now.getTime() - verifiedMs) / 1000

  if (ageSeconds < -30 || ageSeconds > maxAgeSeconds) {
    return {
      allowed: false,
      bypassedForSafety: false,
      requiresStepUp: true,
      reason: `Step-up verification expired (${Math.round(ageSeconds)}s old; max ${maxAgeSeconds}s).`,
      maxAgeSeconds,
      allowedFactors,
    }
  }

  return {
    allowed: true,
    bypassedForSafety: false,
    requiresStepUp: false,
    maxAgeSeconds,
    allowedFactors,
  }
}

export function stepUpRequiredResponse(decision: StepUpDecision): Response {
  return Response.json(
    {
      error: 'step_up_required',
      message: decision.reason ?? 'Recent strong re-verification is required for this action.',
      allowedFactors: decision.allowedFactors,
      maxAgeSeconds: decision.maxAgeSeconds,
    },
    {
      status: 428,
      headers: { 'Cache-Control': 'private, no-store' },
    },
  )
}
