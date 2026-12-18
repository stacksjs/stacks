import { createHash } from 'node:crypto'

/**
 * Signed Database Backup Manifest & Grandfather-Father-Son (GFS) Retention Planner.
 *
 * Tracks SHA-256 backup digests, byte sizes, and integrity-check outcomes while
 * determining which historical snapshots to retain vs. prune (daily / weekly / monthly).
 */

export interface BackupSnapshotEntry {
  filename: string
  createdAt: string
  byteLength: number
  sha256: string
  integrityOk: boolean
}

export interface SignedBackupManifest {
  version: 1
  databaseName: string
  generatedAt: string
  snapshot: BackupSnapshotEntry
  manifestSha256: string
}

export function buildBackupManifest(
  databaseName: string,
  snapshot: BackupSnapshotEntry,
  generatedAt: string = new Date().toISOString(),
): SignedBackupManifest {
  const body = { version: 1 as const, databaseName, generatedAt, snapshot }
  const manifestSha256 = createHash('sha256').update(JSON.stringify(body)).digest('hex')
  return { ...body, manifestSha256 }
}

export function verifyBackupManifest(manifest: SignedBackupManifest): boolean {
  const { manifestSha256, ...rest } = manifest
  const recomputed = createHash('sha256').update(JSON.stringify(rest)).digest('hex')
  return recomputed === manifestSha256 && manifest.snapshot.integrityOk && /^[a-f0-9]{64}$/i.test(manifest.snapshot.sha256)
}

export function planGfsBackupRetention(
  snapshots: BackupSnapshotEntry[],
  policy: { keepDaily?: number, keepWeekly?: number, keepMonthly?: number } = {},
): { keep: BackupSnapshotEntry[], prune: BackupSnapshotEntry[] } {
  const keepDaily = Math.max(1, Math.floor(policy.keepDaily ?? 7))
  const keepWeekly = Math.max(0, Math.floor(policy.keepWeekly ?? 4))
  const keepMonthly = Math.max(0, Math.floor(policy.keepMonthly ?? 6))

  const sorted = [...snapshots].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  const kept = new Set<string>()
  const seenDays = new Set<string>()
  const seenWeeks = new Set<string>()
  const seenMonths = new Set<string>()
  let weeklyCount = 0
  let monthlyCount = 0

  for (const snap of sorted) {
    const dt = new Date(snap.createdAt)
    if (Number.isNaN(dt.getTime()))
      continue
    const dayKey = dt.toISOString().slice(0, 10)
    const monthKey = dt.toISOString().slice(0, 7)
    const weekStart = new Date(dt.getTime() - dt.getUTCDay() * 86_400_000).toISOString().slice(0, 10)

    if (!seenDays.has(dayKey) && seenDays.size < keepDaily) {
      seenDays.add(dayKey)
      seenWeeks.add(weekStart)
      seenMonths.add(monthKey)
      kept.add(snap.filename)
    }
    else if (!seenWeeks.has(weekStart) && weeklyCount < keepWeekly) {
      seenWeeks.add(weekStart)
      seenMonths.add(monthKey)
      weeklyCount += 1
      kept.add(snap.filename)
    }
    else if (!seenMonths.has(monthKey) && monthlyCount < keepMonthly) {
      seenMonths.add(monthKey)
      monthlyCount += 1
      kept.add(snap.filename)
    }
  }

  return {
    keep: sorted.filter(s => kept.has(s.filename)),
    prune: sorted.filter(s => !kept.has(s.filename)),
  }
}
