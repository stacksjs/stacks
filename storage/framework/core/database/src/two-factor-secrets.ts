/**
 * TOTP secrets written before they were encrypted at rest.
 *
 * `users.two_factor_secret` held the raw TOTP secret, so anyone who could read
 * the database, a replica or a backup could mint codes for every 2FA account
 * (stacksjs/stacks#3598). New secrets are sealed by `@stacksjs/auth` when they
 * are written, and a plaintext one is sealed the next time it verifies a code.
 * This seals the rest: the accounts nobody signs in to. It runs with the other
 * `users` guarantees on every migrate, and once nothing is left it is one
 * query.
 */
import { log } from '@stacksjs/logging'
import { isSealed, seal } from '@stacksjs/security'
import { mutationCount } from './affected-rows'
import { tableHasColumn } from './table-exists'
import { db } from './utils'

export interface SealTwoFactorSecretsResult {
  /** Rows this run sealed. */
  sealed: number
  /** Plaintext rows still left, because there is no app key or a row changed while it ran. */
  remaining: number
}

export async function sealTwoFactorSecrets(): Promise<SealTwoFactorSecretsResult> {
  if (!await tableHasColumn('users', 'two_factor_secret', db.primary))
    return { sealed: 0, remaining: 0 }

  const rows = await db.primary.selectFrom('users')
    .select(['id', 'two_factor_secret'])
    .whereNotNull('two_factor_secret')
    .execute() as Array<{ id: unknown, two_factor_secret: unknown }>
  const plaintext = rows.filter(row => typeof row.two_factor_secret === 'string' && row.two_factor_secret !== '' && !isSealed(row.two_factor_secret))
  if (plaintext.length === 0)
    return { sealed: 0, remaining: 0 }

  let sealed = 0
  for (const row of plaintext) {
    const stored = row.two_factor_secret as string
    let value: string
    try {
      value = await seal(stored)
    }
    catch (error) {
      log.warn(`[auth] ${plaintext.length - sealed} two-factor secret(s) are stored in plaintext and could not be sealed: ${(error as Error).message}. Set APP_KEY and run migrate again.`)
      break
    }
    // Only the value read: a secret replaced meanwhile is already sealed.
    const result = await db.updateTable('users')
      .set({ two_factor_secret: value })
      .where('id', '=', row.id)
      .where('two_factor_secret', '=', stored)
      .execute()
    sealed += mutationCount(result)
  }

  return { sealed, remaining: plaintext.length - sealed }
}
