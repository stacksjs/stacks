import { db, sqlDateTime, tableHasColumn } from '@stacksjs/database/runtime'
import { log } from '@stacksjs/logging'

let warnedMissing = false

/**
 * Stamp `users.last_login_at` for a sign-in that just succeeded
 * (stacksjs/stacks#3606). An access review reads it to find accounts nobody
 * uses any more.
 *
 * Call it after the credential is issued, inside the same transaction when
 * there is one, so a sign-in that rolls back leaves no stamp. A failed write
 * throws: the column is checked first, so failure means the database is in
 * trouble, and a sign-in the review cannot see should not quietly succeed.
 *
 * The column comes from `ensureUsersAuthColumns`, which `buddy migrate` runs.
 * An app that has not migrated since upgrading still signs in; it logs one
 * warning per process and records nothing. The catalog is asked rather than
 * an UPDATE tried: on PostgreSQL a failed statement aborts the transaction
 * the sign-in is running in.
 *
 * Returns whether a stamp was written.
 */
export async function recordSignIn(userId: number | string, at: Date = new Date()): Promise<boolean> {
  if (!await tableHasColumn('users', 'last_login_at')) {
    if (!warnedMissing) {
      warnedMissing = true
      log.warn('[auth] users.last_login_at is missing - run `buddy migrate`. Sign-ins are not recorded for access reviews until it exists.')
    }
    return false
  }

  await db.updateTable('users')
    .set({ last_login_at: sqlDateTime(at) } as never)
    .where('id', '=', userId)
    .execute()
  return true
}
