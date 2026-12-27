import { db, getDatabaseDialect, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { isDisabledAccount } from './credential-user'

/**
 * Bind credential issuance to the password version actually verified.
 * Bcrypt runs before this short critical section. A completed password reset,
 * account deletion or disable (stacksjs/stacks#3605) must not be followed by
 * an old in-flight login issuing a new credential after the revocation sweep.
 * Every column is read, so a schema without `disabled_at` behaves as before.
 */
export async function withVerifiedPassword<T>(
  userId: number | string,
  verifiedHash: unknown,
  issue: () => Promise<T>,
): Promise<T | null> {
  if (typeof verifiedHash !== 'string' || verifiedHash.length === 0) return null

  const dialect = getDatabaseDialect()
  return db.transaction(async () => {
    let query = db.primary.selectFrom('users').where('id', '=', userId as number).selectAll()
    if (dialect !== 'sqlite') query = query.lockForUpdate()
    const current = await query.executeTakeFirst() as Record<string, unknown> | undefined
    if (!current || current.password !== verifiedHash || isDisabledAccount(current)) return null

    return issue()
  }, sqliteWriteOptions(dialect))
}
