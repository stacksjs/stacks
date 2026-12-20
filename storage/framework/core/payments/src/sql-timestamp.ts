/**
 * Read a timestamp string the way the framework writes it.
 *
 * Billing columns hold UTC as `YYYY-MM-DD HH:MM:SS` with no zone, and
 * `new Date()` reads that form as the server's LOCAL time. A trial stored to
 * end at 10:00 UTC ended at 18:00 UTC on a server in Los Angeles, and hourly
 * charges were billed off by the server's offset. A string with a time and
 * no zone is read as UTC here; one with a zone, or a bare date, is left to
 * `Date` as before.
 *
 * Kept free of imports so the pure billing modules can use it without
 * pulling in the database runtime.
 */
export function parseSqlTimestamp(value: string): Date {
  const trimmed = value.trim()
  const zoneless = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/.exec(trimmed)
  return new Date(zoneless ? `${zoneless[1]}T${zoneless[2]}Z` : trimmed)
}
