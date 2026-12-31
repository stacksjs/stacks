/** Drivers publish immediately. The scheduler must call again when the post is due. */
export function checkSchedule(scheduledAt?: string): string | undefined {
  if (scheduledAt === undefined) return
  // Stacks stores SQL timestamps in UTC. Preserve explicit offsets on ISO input.
  const timestamp = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(scheduledAt)
    ? scheduledAt.replace(' ', 'T') + 'Z'
    : scheduledAt
  const due = Date.parse(timestamp)
  if (!Number.isFinite(due)) throw new Error('The scheduled publication time is invalid.')
  if (due > Date.now()) throw new Error('This scheduled post is not due yet.')

  return new Date(due).toISOString()
}

/** References are passed on to later writes, so preserve them as opaque strings. */
export function validReference(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !/\s/.test(value)
}
