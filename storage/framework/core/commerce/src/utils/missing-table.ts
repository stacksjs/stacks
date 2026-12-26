/** Whether a query failed because its table was never migrated, in any dialect's words. */
export function isMissingTableError(err: unknown): boolean {
  const e = err as { message?: string, code?: string } | null
  const msg = (e?.message ?? '').toLowerCase()
  return e?.code === '42P01' // postgres SQLSTATE: undefined_table
    || msg.includes('no such table') // sqlite
    || msg.includes('doesn\'t exist') // mysql
    || /relation "[^"]*" does not exist/i.test(msg) // postgres wording
}
