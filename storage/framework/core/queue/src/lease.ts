import process from 'node:process'

/**
 * Reservation leases (stacksjs/stacks#3572), shared by the worker that renews
 * them, the sweep that expires them, and `buddy queue:status`, which shows
 * them, so the three never disagree about when a job counts as abandoned.
 */

/**
 * Reservation TTL — `reserved_at` rows older than this are eligible
 * for the sweep that requeues them. Default 1h; override via
 * `STACKS_QUEUE_RESERVATION_TTL_SEC`. Sized so a normal long-running
 * job (e.g. video transcode) finishes well under the window, but a
 * crashed worker's orphaned reservation isn't stranded forever.
 * See stacksjs/stacks#1872 Q-2. A job may set its own (`lease`).
 */
export function getReservationTtlSec(): number {
  const raw = process.env.STACKS_QUEUE_RESERVATION_TTL_SEC
  const n = raw === undefined ? Number.NaN : Number.parseInt(raw, 10)
  return Number.isFinite(n) && n > 0 ? n : 3600
}

/** The lease a claim stamped on a row's envelope, in seconds, or undefined. */
export function readJobLeaseSec(envelope: unknown): number | undefined {
  const stamped = Number((envelope as { _queueLeaseSec?: unknown } | null)?._queueLeaseSec)
  return Number.isFinite(stamped) && stamped > 0 ? stamped : undefined
}

export interface ReservationLease {
  /** Seconds since the reservation was last renewed. */
  sinceHeartbeatSec: number
  /** The lease the row is judged by: its own, or the reservation TTL. */
  leaseSec: number
  /** Seconds until the sweep may release it; negative once overdue. */
  expiresInSec: number
}

/** How a reserved row stands against its lease at `now` (seconds). */
export function describeReservation(row: { reserved_at: unknown, payload: unknown }, now: number = Math.floor(Date.now() / 1000)): ReservationLease | undefined {
  const reservedAt = Number(row.reserved_at)
  if (!Number.isFinite(reservedAt) || reservedAt <= 0)
    return undefined

  let envelope: unknown
  try { envelope = JSON.parse(String(row.payload)) }
  catch {}
  const leaseSec = readJobLeaseSec(envelope) ?? getReservationTtlSec()
  const sinceHeartbeatSec = Math.max(0, now - reservedAt)
  return { sinceHeartbeatSec, leaseSec, expiresInSec: leaseSec - sinceHeartbeatSec }
}
