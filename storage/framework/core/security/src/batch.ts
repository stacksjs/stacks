/**
 * Bounded bulk-mutation ID validator enforcing max batch size, positive safe
 * integers, and deterministic deduplication.
 */

export interface BatchValidationResult {
  valid: boolean
  ids: number[]
  rejectedCount: number
  reason?: string
}

export function validateBatchIds(
  rawIds: unknown,
  options: { maxBatchSize?: number } = {},
): BatchValidationResult {
  const maxBatch = Math.max(1, Math.min(1000, Math.floor(options.maxBatchSize ?? 100)))
  if (!Array.isArray(rawIds))
    return { valid: false, ids: [], rejectedCount: 0, reason: 'Expected an array of IDs.' }
  if (rawIds.length === 0)
    return { valid: false, ids: [], rejectedCount: 0, reason: 'At least one ID is required.' }
  if (rawIds.length > maxBatch)
    return { valid: false, ids: [], rejectedCount: rawIds.length, reason: `Batch exceeds maximum limit of ${maxBatch} items.` }

  const ids: number[] = []
  const seen = new Set<number>()
  let rejectedCount = 0

  for (const raw of rawIds) {
    const n = Number(raw)

    if (Number.isSafeInteger(n) && n > 0) {
      if (!seen.has(n)) {
        seen.add(n)
        ids.push(n)
      }
    }
    else {
      rejectedCount++
    }
  }

  if (ids.length === 0)
    return { valid: false, ids: [], rejectedCount, reason: 'No valid positive integer IDs provided.' }

  return { valid: true, ids, rejectedCount }
}
