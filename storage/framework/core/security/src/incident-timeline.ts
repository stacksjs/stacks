/**
 * Incident Response Timeline & MTTA / MTTR SLA Calculator.
 *
 * Computes Mean Time to Acknowledge (MTTA), Mean Time to Resolve (MTTR),
 * SLA breach counts, and severity distribution across security, cyber-physical,
 * or operational incidents.
 */

export interface IncidentSlaRecord {
  id: string | number
  severity: 'low' | 'medium' | 'high' | 'critical'
  createdAt: string
  acknowledgedAt?: string | null
  resolvedAt?: string | null
}

export interface IncidentSlaSummary {
  totalIncidents: number
  openCount: number
  acknowledgedCount: number
  resolvedCount: number
  mttaMinutes: number | null
  mttrMinutes: number | null
  ackSlaBreaches: number
  resolveSlaBreaches: number
  bySeverity: Record<'low' | 'medium' | 'high' | 'critical', number>
}

export function computeIncidentSlaMetrics(
  incidents: IncidentSlaRecord[],
  targets: { maxAckMinutesCritical?: number, maxResolveMinutesCritical?: number } = {},
): IncidentSlaSummary {
  const maxAckCrit = targets.maxAckMinutesCritical ?? 15
  const maxResCrit = targets.maxResolveMinutesCritical ?? 120

  const bySeverity: IncidentSlaSummary['bySeverity'] = { low: 0, medium: 0, high: 0, critical: 0 }
  const ackDurations: number[] = []
  const resDurations: number[] = []
  let openCount = 0
  let ackSlaBreaches = 0
  let resolveSlaBreaches = 0

  for (const inc of incidents) {
    bySeverity[inc.severity] = (bySeverity[inc.severity] ?? 0) + 1
    const createdMs = Date.parse(inc.createdAt)
    if (!Number.isFinite(createdMs))
      continue

    if (!inc.resolvedAt)
      openCount += 1

    if (inc.acknowledgedAt) {
      const ackMs = Date.parse(inc.acknowledgedAt)

      if (Number.isFinite(ackMs) && ackMs >= createdMs) {
        const mins = (ackMs - createdMs) / 60_000
        ackDurations.push(mins)
        if (inc.severity === 'critical' && mins > maxAckCrit)
          ackSlaBreaches += 1
      }
    }

    if (inc.resolvedAt) {
      const resMs = Date.parse(inc.resolvedAt)

      if (Number.isFinite(resMs) && resMs >= createdMs) {
        const mins = (resMs - createdMs) / 60_000
        resDurations.push(mins)
        if (inc.severity === 'critical' && mins > maxResCrit)
          resolveSlaBreaches += 1
      }
    }
  }

  const avg = (arr: number[]) => arr.length > 0 ? Number((arr.reduce((s, n) => s + n, 0) / arr.length).toFixed(1)) : null

  return {
    totalIncidents: incidents.length,
    openCount,
    acknowledgedCount: ackDurations.length,
    resolvedCount: resDurations.length,
    mttaMinutes: avg(ackDurations),
    mttrMinutes: avg(resDurations),
    ackSlaBreaches,
    resolveSlaBreaches,
    bySeverity,
  }
}
