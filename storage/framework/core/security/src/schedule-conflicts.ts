/**
 * Generic time-window & resource double-booking conflict detector.
 *
 * Reusable for drone/rover fleets, equipment rentals, room bookings,
 * maintenance windows, and operator shifts.
 */

export interface ScheduledAllocation {
  id: string
  resourceId: string
  startsAt: string | Date
  endsAt: string | Date
  label?: string
}

export interface ScheduleConflict {
  resourceId: string
  firstId: string
  secondId: string
  overlapStart: string
  overlapEnd: string
}

export function detectScheduleConflicts(allocations: readonly ScheduledAllocation[]): ScheduleConflict[] {
  const byResource = new Map<string, Array<{ id: string, startMs: number, endMs: number }>>()

  for (const item of allocations) {
    const startMs = new Date(item.startsAt).getTime()
    const endMs = new Date(item.endsAt).getTime()
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs)
      continue

    const list = byResource.get(item.resourceId) ?? []
    list.push({ id: item.id, startMs, endMs })
    byResource.set(item.resourceId, list)
  }

  const conflicts: ScheduleConflict[] = []

  for (const [resourceId, list] of byResource.entries()) {
    list.sort((a, b) => a.startMs - b.startMs)

    for (let i = 0; i < list.length; i++) {
      const a = list[i]!

      for (let j = i + 1; j < list.length; j++) {
        const b = list[j]!
        if (b.startMs >= a.endMs)
          break

        conflicts.push({
          resourceId,
          firstId: a.id,
          secondId: b.id,
          overlapStart: new Date(Math.max(a.startMs, b.startMs)).toISOString(),
          overlapEnd: new Date(Math.min(a.endMs, b.endMs)).toISOString(),
        })
      }
    }
  }

  return conflicts
}
