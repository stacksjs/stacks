/**
 * Bucket keys for the waitlist time-series stats.
 *
 * Timestamps reach these as SQL text (`2026-01-02 18:30:00`, UTC), as ISO
 * strings (`2026-01-02T18:30:00.000Z`), or as `Date` objects on drivers that
 * parse them. Splitting on `T` handled only the ISO form: SQL text kept its
 * time of day, so a "daily" series got one bucket per second.
 */
function asUtcDate(value: unknown): Date | null {
  if (value == null || value === '')
    return null
  if (value instanceof Date)
    return Number.isNaN(value.getTime()) ? null : value

  const text = String(value).trim()
  // Bare SQL timestamps carry no zone and are stored in UTC.
  const iso = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(text)
    ? `${text.replace(' ', 'T')}Z`
    : text
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? null : date
}

/** The UTC calendar day (`YYYY-MM-DD`) of a timestamp, or `null` when it is missing or unparseable. */
export function utcDayKey(value: unknown): string | null {
  return asUtcDate(value)?.toISOString().slice(0, 10) ?? null
}

/** The UTC hour (0-23) of a timestamp, or `null` when it is missing or unparseable. */
export function utcHourOf(value: unknown): number | null {
  return asUtcDate(value)?.getUTCHours() ?? null
}
