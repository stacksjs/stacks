export interface EventOrderResult {
  accepted: boolean
  reason?: 'duplicate_sequence' | 'stale_outside_window'
  highestSequence: number
}

export interface EventOrderGuard {
  checkAndAccept: (sourceId: string, sequence: number) => EventOrderResult
  highestFor: (sourceId: string) => number
}

interface SourceWindow {
  highest: number
  seen: Set<number>
}

/**
 * Enforces monotonic per-device sequence tracking with a bounded out-of-order
 * tolerance window so delayed or replayed IoT telemetry cannot overwrite fresh state.
 */
export function createEventOrderGuard(maxReorderWindow = 16): EventOrderGuard {
  const windowSize = Math.max(0, Math.floor(maxReorderWindow))
  const sources = new Map<string, SourceWindow>()

  function checkAndAccept(sourceId: string, sequence: number): EventOrderResult {
    const seq = Math.floor(sequence)
    const existing = sources.get(sourceId)
    if (!existing) {
      sources.set(sourceId, { highest: seq, seen: new Set([seq]) })
      return { accepted: true, highestSequence: seq }
    }
    if (existing.seen.has(seq)) {
      return { accepted: false, reason: 'duplicate_sequence', highestSequence: existing.highest }
    }
    if (seq < existing.highest - windowSize) {
      return { accepted: false, reason: 'stale_outside_window', highestSequence: existing.highest }
    }
    existing.seen.add(seq)
    if (seq > existing.highest) {
      existing.highest = seq
      const floor = existing.highest - windowSize
      for (const s of existing.seen) {
        if (s < floor) existing.seen.delete(s)
      }
    }
    return { accepted: true, highestSequence: existing.highest }
  }

  function highestFor(sourceId: string): number {
    return sources.get(sourceId)?.highest ?? -1
  }

  return { checkAndAccept, highestFor }
}
