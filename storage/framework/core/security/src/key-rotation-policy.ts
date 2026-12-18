/**
 * Cryptographic Key & Credential Rotation SLA Policy Evaluator.
 *
 * Tracks age and rotation deadlines across Ed25519 edge hardware keys, scoped
 * API keys, webhook signing secrets, and aviation/TLS certificates.
 */

export type RotationVerdictStatus = 'healthy' | 'rotate_soon' | 'overdue'

export interface CredentialRotationInput {
  id: string
  label: string
  kind: 'edge_ed25519' | 'api_key' | 'webhook_secret' | 'certificate'
  issuedOrRotatedAt: string
  maxAgeDays?: number
  warnBeforeDays?: number
}

export interface CredentialRotationVerdict {
  id: string
  label: string
  kind: CredentialRotationInput['kind']
  ageDays: number
  maxAgeDays: number
  daysUntilRotation: number
  status: RotationVerdictStatus
  advisory: string
}

const DEFAULT_MAX_AGE: Record<CredentialRotationInput['kind'], number> = {
  edge_ed25519: 180,
  api_key: 90,
  webhook_secret: 120,
  certificate: 365,
}

export function evaluateKeyRotationStatus(
  input: CredentialRotationInput,
  nowMs: number = Date.now(),
): CredentialRotationVerdict {
  const maxAgeDays = Math.max(7, Math.floor(input.maxAgeDays ?? DEFAULT_MAX_AGE[input.kind]))
  const warnBeforeDays = Math.max(1, Math.min(maxAgeDays - 1, Math.floor(input.warnBeforeDays ?? Math.min(30, Math.round(maxAgeDays * 0.2)))))
  const issuedMs = Date.parse(input.issuedOrRotatedAt)
  const ageDays = Number.isFinite(issuedMs) ? Math.max(0, Math.floor((nowMs - issuedMs) / 86_400_000)) : maxAgeDays + 1
  const daysUntilRotation = maxAgeDays - ageDays

  let status: RotationVerdictStatus = 'healthy'
  let advisory = `${input.label} is within policy (${daysUntilRotation} day(s) until scheduled rotation).`

  if (daysUntilRotation <= 0) {
    status = 'overdue'
    advisory = `${input.label} exceeded its ${maxAgeDays}-day rotation SLA by ${Math.abs(daysUntilRotation)} day(s). Rotate immediately.`
  }
  else if (daysUntilRotation <= warnBeforeDays) {
    status = 'rotate_soon'
    advisory = `${input.label} is due for rotation in ${daysUntilRotation} day(s).`
  }

  return {
    id: input.id,
    label: input.label,
    kind: input.kind,
    ageDays,
    maxAgeDays,
    daysUntilRotation,
    status,
    advisory,
  }
}

export function auditCredentialFleetRotation(
  items: CredentialRotationInput[],
  nowMs: number = Date.now(),
): {
  total: number
  overdueCount: number
  rotateSoonCount: number
  verdicts: CredentialRotationVerdict[]
} {
  const verdicts = items.map(item => evaluateKeyRotationStatus(item, nowMs))
  return {
    total: verdicts.length,
    overdueCount: verdicts.filter(v => v.status === 'overdue').length,
    rotateSoonCount: verdicts.filter(v => v.status === 'rotate_soon').length,
    verdicts,
  }
}
