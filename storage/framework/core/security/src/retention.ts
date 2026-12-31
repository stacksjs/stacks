import type { ChainedRecord } from './hash-chain'
import { createChainedRecord, GENESIS_CHAIN_HASH } from './hash-chain'

export interface RetentionSubject {
  retentionExpiresAt?: string | Date | null
  legalHold?: boolean | number | null
}

export interface DeletionReceiptInput {
  resourceType: string
  resourceId: string | number
  reason: 'ttl_expired' | 'user_requested' | 'gdpr_erasure' | 'policy_purge'
  actor?: string
  artifactCount?: number
  prevHash?: string
  purgedAt?: Date
}

/** Compute an ISO-8601 retention expiry timestamp clamped to safe hour bounds. */
export function computeRetentionExpiry(createdAt: Date | string, ttlHours: number): string {
  const base = createdAt instanceof Date ? createdAt : new Date(createdAt)
  const startMs = Number.isNaN(base.getTime()) ? Date.now() : base.getTime()
  const clampedHours = Number.isFinite(ttlHours) ? Math.min(24 * 365 * 10, Math.max(1, ttlHours)) : 72
  return new Date(startMs + clampedHours * 3_600_000).toISOString()
}

/**
 * Determine whether a retention-bounded record is eligible for automatic purge.
 * Records under an active legal hold are never eligible for automatic deletion.
 */
export function isEligibleForPurge(subject: RetentionSubject, now: Date = new Date()): boolean {
  if (subject.legalHold === true || subject.legalHold === 1)
    return false
  if (!subject.retentionExpiresAt)
    return false

  const expiry = subject.retentionExpiresAt instanceof Date
    ? subject.retentionExpiresAt
    : new Date(subject.retentionExpiresAt)
  if (Number.isNaN(expiry.getTime()))
    return false

  return expiry.getTime() <= now.getTime()
}

export interface DeletionReceiptPayload {
  event: 'retention.purged'
  resourceType: string
  resourceId: string
  reason: DeletionReceiptInput['reason']
  actor: string
  artifactCount: number
}

/**
 * Create a tamper-evident proof-of-deletion receipt suitable for GDPR Art. 6(1)(f)
 * and BDSG §4 retention compliance logs.
 */
export function createDeletionReceipt(input: DeletionReceiptInput): ChainedRecord<DeletionReceiptPayload> {
  return createChainedRecord(
    {
      event: 'retention.purged',
      resourceType: String(input.resourceType),
      resourceId: String(input.resourceId),
      reason: input.reason,
      actor: input.actor ?? 'system:retention-purger',
      artifactCount: Math.max(0, Math.floor(Number(input.artifactCount ?? 0))),
    },
    input.prevHash ?? GENESIS_CHAIN_HASH,
    input.purgedAt ?? new Date(),
  )
}
