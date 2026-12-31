export interface EventOrderResult {
  accepted: boolean
  reason?: 'duplicate_sequence' | 'stale_outside_window' | 'invalid_sequence' | 'forward_jump_exceeded'
  highestSequence: number
}

export interface EventOrderGuardOptions {
  maxReorderWindow?: number
  maxForwardJump?: number
  maxSources?: number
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
export function createEventOrderGuard(maxReorderWindow: number | EventOrderGuardOptions = 16): EventOrderGuard {
  const opts: EventOrderGuardOptions = typeof maxReorderWindow === 'number'
    ? { maxReorderWindow }
    : (maxReorderWindow ?? {})
  const rawWindow = opts.maxReorderWindow ?? 16
  const windowSize = Number.isFinite(rawWindow) ? Math.max(0, Math.floor(rawWindow)) : 16
  const rawJump = opts.maxForwardJump ?? 100_000
  const maxForwardJump = Number.isFinite(rawJump) ? Math.max(1, Math.floor(rawJump)) : 100_000
  const rawMaxSources = opts.maxSources ?? 10_000
  const maxSources = Number.isFinite(rawMaxSources) ? Math.max(1, Math.floor(rawMaxSources)) : 10_000

  const sources = new Map<string, SourceWindow>()

  function touchLru(sourceId: string, entry: SourceWindow): void {
    sources.delete(sourceId)
    sources.set(sourceId, entry)

    while (sources.size > maxSources) {
      const oldest = sources.keys().next().value
      if (oldest === undefined) break

      sources.delete(oldest)
    }
  }

  function checkAndAccept(sourceId: string, sequence: number): EventOrderResult {
    const cleanSource = typeof sourceId === 'string' ? sourceId.trim() : ''
    const existing = cleanSource ? sources.get(cleanSource) : undefined
    const currentHighest = existing?.highest ?? -1

    if (!cleanSource || !Number.isFinite(sequence) || !Number.isSafeInteger(sequence) || sequence < 0) {
      return { accepted: false, reason: 'invalid_sequence', highestSequence: currentHighest }
    }

    if (!existing) {
      const entry: SourceWindow = { highest: sequence, seen: new Set([sequence]) }
      touchLru(cleanSource, entry)
      return { accepted: true, highestSequence: sequence }
    }

    touchLru(cleanSource, existing)

    if (existing.seen.has(sequence)) {
      return { accepted: false, reason: 'duplicate_sequence', highestSequence: existing.highest }
    }

    if (sequence < existing.highest - windowSize) {
      return { accepted: false, reason: 'stale_outside_window', highestSequence: existing.highest }
    }

    if (sequence > existing.highest + maxForwardJump) {
      return { accepted: false, reason: 'forward_jump_exceeded', highestSequence: existing.highest }
    }

    existing.seen.add(sequence)

    if (sequence > existing.highest) {
      existing.highest = sequence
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
