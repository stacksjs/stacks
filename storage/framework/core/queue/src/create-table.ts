/**
 * Create a table on first use, when several workers may be doing so at once.
 *
 * Postgres can fail a `CREATE TABLE IF NOT EXISTS` with a duplicate-key error
 * when another connection creates the same table at that moment. The table is
 * there by then, so asking again succeeds, and a real failure fails again.
 */
export async function createTableIfMissing(
  db: { unsafe: (sql: string) => { execute: () => unknown } },
  sql: string,
): Promise<void> {
  try { await db.unsafe(sql).execute() }
  catch { await db.unsafe(sql).execute() }
}
