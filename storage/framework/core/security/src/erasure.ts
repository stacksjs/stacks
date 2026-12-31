import { createHash } from 'node:crypto'

/**
 * GDPR Art. 17 Right-to-Erasure & Statutory-Retention Evaluator.
 *
 * Balances data-subject deletion requests against Legal Hold freezes and
 * mandatory statutory retention obligations (tax, environmental/spray logs,
 * active police evidence) and emits a deterministic SHA-256 erasure receipt.
 */

export interface RetentionLockInput {
  category: string
  recordCount: number
  legalHoldActive?: boolean
  statutoryRetainUntil?: string | null
  legalBasis?: string
}

export interface ErasureCategoryDecision {
  category: string
  recordCount: number
  action: 'erase_immediately' | 'anonymize_retain_statutory' | 'preserve_legal_hold'
  reason: string
  retainUntil: string | null
}

export interface ErasurePlanReceipt {
  version: 1
  regulation: 'GDPR Art. 17'
  subjectId: string
  evaluatedAt: string
  canDeleteAccountImmediately: boolean
  decisions: ErasureCategoryDecision[]
  receiptSha256: string
}

export function evaluateGdprErasurePlan(
  subjectId: string | number,
  categories: readonly RetentionLockInput[],
  now: Date = new Date(),
): ErasurePlanReceipt {
  const nowMs = now.getTime()
  const decisions: ErasureCategoryDecision[] = categories.map((item) => {
    if (item.legalHoldActive) {
      return {
        category: item.category,
        recordCount: item.recordCount,
        action: 'preserve_legal_hold',
        reason: item.legalBasis || 'Active Legal Hold prevents deletion under GDPR Art. 17(3)(e).',
        retainUntil: item.statutoryRetainUntil ?? null,
      }
    }

    if (item.statutoryRetainUntil) {
      const retainMs = new Date(item.statutoryRetainUntil).getTime()
      if (!Number.isFinite(retainMs)) {
        return {
          category: item.category,
          recordCount: item.recordCount,
          action: 'preserve_legal_hold',
          reason: 'Unparseable statutory retention date requires manual compliance review.',
          retainUntil: null,
        }
      }

      if (retainMs > nowMs) {
        return {
          category: item.category,
          recordCount: item.recordCount,
          action: 'anonymize_retain_statutory',
          reason: item.legalBasis || 'Statutory retention applies under GDPR Art. 17(3)(b); direct personal identifiers stripped.',
          retainUntil: item.statutoryRetainUntil,
        }
      }
    }

    return {
      category: item.category,
      recordCount: item.recordCount,
      action: 'erase_immediately',
      reason: 'No active Legal Hold or statutory retention lock.',
      retainUntil: null,
    }
  })

  const canDeleteAccountImmediately = !decisions.some(d => d.action === 'preserve_legal_hold')
  const core = {
    version: 1 as const,
    regulation: 'GDPR Art. 17' as const,
    subjectId: String(subjectId),
    evaluatedAt: now.toISOString(),
    canDeleteAccountImmediately,
    decisions,
  }

  const receiptSha256 = createHash('sha256').update(JSON.stringify(core), 'utf8').digest('hex')
  return { ...core, receiptSha256 }
}
