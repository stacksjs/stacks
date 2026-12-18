/**
 * Declarative GDPR Art. 5(1)(e) Multi-Category Data Retention Policy Evaluator.
 *
 * Balances statutory minimum retention obligations (e.g. PflSchG 3 years, tax
 * 10 years), maximum GDPR storage ceilings, and active Legal Hold freezes.
 */

export interface RetentionRecordInput {
  recordId: string
  category: string
  createdAt: string
  legalHoldActive?: boolean
}

export interface RetentionPolicyRule {
  category: string
  minStatutoryDays: number
  maxRetentionDays: number
}

export interface RetentionDecision {
  recordId: string
  category: string
  ageDays: number
  action: 'retain_active' | 'retain_legal_hold' | 'retain_statutory_floor' | 'purge_now'
  reason: string
}

export function evaluateRetentionDecisions(
  records: RetentionRecordInput[],
  rules: RetentionPolicyRule[],
  nowMs: number = Date.now(),
): { purgeIds: string[], retainIds: string[], decisions: RetentionDecision[] } {
  const ruleMap = new Map(rules.map(r => [r.category, r]))
  const decisions: RetentionDecision[] = []

  for (const rec of records) {
    const createdMs = Date.parse(rec.createdAt)
    const rule = ruleMap.get(rec.category)

    if (!Number.isFinite(createdMs)) {
      decisions.push({
        recordId: rec.recordId,
        category: rec.category,
        ageDays: 0,
        action: 'retain_active',
        reason: 'Invalid createdAt timestamp; retained safely pending manual verification.',
      })
      continue
    }

    const ageDays = Math.max(0, Math.floor((nowMs - createdMs) / 86_400_000))

    if (rec.legalHoldActive) {
      decisions.push({
        recordId: rec.recordId,
        category: rec.category,
        ageDays,
        action: 'retain_legal_hold',
        reason: 'GDPR Art. 17(3)(e): Active Legal Hold exempts record from scheduled purge.',
      })
      continue
    }

    if (!rule) {
      decisions.push({
        recordId: rec.recordId,
        category: rec.category,
        ageDays,
        action: 'retain_active',
        reason: 'No retention purge rule configured for category.',
      })
      continue
    }

    if (ageDays < rule.minStatutoryDays) {
      decisions.push({
        recordId: rec.recordId,
        category: rec.category,
        ageDays,
        action: 'retain_statutory_floor',
        reason: `Protected by statutory minimum retention (${ageDays}/${rule.minStatutoryDays} days).`,
      })
    }
    else if (ageDays >= rule.maxRetentionDays) {
      decisions.push({
        recordId: rec.recordId,
        category: rec.category,
        ageDays,
        action: 'purge_now',
        reason: `Exceeded GDPR max retention ceiling (${ageDays} >= ${rule.maxRetentionDays} days).`,
      })
    }
    else {
      decisions.push({
        recordId: rec.recordId,
        category: rec.category,
        ageDays,
        action: 'retain_active',
        reason: `Within active retention window (${ageDays}/${rule.maxRetentionDays} days).`,
      })
    }
  }

  return {
    purgeIds: decisions.filter(d => d.action === 'purge_now').map(d => d.recordId),
    retainIds: decisions.filter(d => d.action !== 'purge_now').map(d => d.recordId),
    decisions,
  }
}
