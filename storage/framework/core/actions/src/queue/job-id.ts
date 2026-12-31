import { db } from '@stacksjs/database'

/**
 * The row a job id on the command line names: its number, or the uuid failed
 * and dead-lettered jobs also have. `Number.parseInt` used to read the number
 * a uuid happens to start with, so retrying `12ab...` retried job 12.
 */
export async function jobRowId(table: 'jobs' | 'failed_jobs' | 'dead_letter_jobs', value: string): Promise<number | undefined> {
  const id = value.trim()
  if (/^\d+$/.test(id))
    return Number(id)
  // Rows waiting in `jobs` have no uuid.
  if (table === 'jobs' || !id)
    return undefined

  const row = await db.selectFrom(table).select(['id']).where('uuid', '=', id).executeTakeFirst()
  return row ? Number(row.id) : undefined
}
