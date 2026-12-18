/**
 * Statutory Compliance Deadline & Notice-Window Countdown Engine.
 *
 * Tracks recurring or one-off regulatory deadlines (land leases, aviation permits,
 * BJagdG wildlife claims, insurance renewals, audit filings) and classifies urgency.
 */

export type ComplianceUrgency = 'green' | 'due_30d' | 'due_7d' | 'overdue'

export interface ComplianceDeadlineInput {
  id: string
  title: string
  category: string
  dueAt: string
  noticeLeadDays?: number
}

export interface ComplianceDeadlineStatus {
  id: string
  title: string
  category: string
  dueAt: string
  actionByAt: string
  daysUntilAction: number
  urgency: ComplianceUrgency
}

export function evaluateComplianceDeadlines(
  items: ComplianceDeadlineInput[],
  nowMs: number = Date.now(),
): {
  overdueCount: number
  due7dCount: number
  due30dCount: number
  items: ComplianceDeadlineStatus[]
} {
  const evaluated: ComplianceDeadlineStatus[] = items.map((item) => {
    const dueMs = Date.parse(item.dueAt)
    const leadDays = Math.max(0, Math.floor(item.noticeLeadDays ?? 0))
    const actionMs = (Number.isFinite(dueMs) ? dueMs : nowMs) - leadDays * 86_400_000
    const daysUntilAction = Number(((actionMs - nowMs) / 86_400_000).toFixed(1))

    let urgency: ComplianceUrgency = 'green'
    if (daysUntilAction < 0)
      urgency = 'overdue'
    else if (daysUntilAction <= 7)
      urgency = 'due_7d'
    else if (daysUntilAction <= 30)
      urgency = 'due_30d'

    return {
      id: item.id,
      title: item.title,
      category: item.category,
      dueAt: item.dueAt,
      actionByAt: new Date(actionMs).toISOString(),
      daysUntilAction,
      urgency,
    }
  }).sort((a, b) => a.daysUntilAction - b.daysUntilAction)

  return {
    overdueCount: evaluated.filter(i => i.urgency === 'overdue').length,
    due7dCount: evaluated.filter(i => i.urgency === 'due_7d').length,
    due30dCount: evaluated.filter(i => i.urgency === 'due_30d').length,
    items: evaluated,
  }
}
