/**
 * The provider accounts linked to a signed-in user: listed, connected and
 * disconnected from account settings, which is where `resolveSocialSignIn`
 * sends people whose provider identity it would not link on its own.
 *
 * Connecting here is safe where matching by email is not: the person is
 * already signed in to this account, and the OAuth flow that returns the
 * provider identity was started in the same browser by the same user. An
 * identity linked to another account is refused rather than moved.
 */

import type { SocialIdentity } from './socials'
import { db, sqlDateTime } from '@stacksjs/database/runtime'
import { announceSecurityEvent } from './security-events'

export interface LinkedSocialAccount {
  id: number
  provider: string
  /** The address the provider shared when the account was linked, if any. */
  email: string | null
  linkedAt: string | null
}

export class SocialAccountError extends Error {
  constructor(message: string, readonly reason: 'linked-elsewhere' | 'already-linked' | 'not-found' | 'last-sign-in-method') {
    super(message)
    this.name = 'SocialAccountError'
  }
}

/** The user's linked provider accounts, oldest first. */
export async function socialAccounts(userId: number): Promise<LinkedSocialAccount[]> {
  const rows = await db.selectFrom('social_accounts')
    .where('user_id', '=', userId)
    .select(['id', 'provider', 'provider_email', 'created_at'])
    .orderBy('id', 'asc')
    .execute() as Array<{ id: number, provider: string, provider_email: string | null, created_at: string | null }>
  return rows.map(row => ({
    id: Number(row.id),
    provider: String(row.provider),
    email: row.provider_email ? String(row.provider_email) : null,
    linkedAt: row.created_at ? String(row.created_at) : null,
  }))
}

/** Link a provider identity, returned by an OAuth flow the user started while signed in, to their account. */
export async function linkSocialAccount(userId: number, provider: string, identity: SocialIdentity): Promise<LinkedSocialAccount> {
  const providerUserId = String(identity.id ?? '').trim()
  if (!provider || !providerUserId)
    throw new TypeError('[auth/socials] a provider name and provider user id are required.')

  return db.transaction(async () => {
    const existing = await db.selectFrom('social_accounts')
      .where('provider', '=', provider)
      .where('provider_user_id', '=', providerUserId)
      .select(['id', 'user_id'])
      .executeTakeFirst() as { id: number, user_id: number } | undefined
    if (existing && Number(existing.user_id) !== userId)
      throw new SocialAccountError(`That ${provider} account is already connected to a different account here.`, 'linked-elsewhere')
    if (existing)
      throw new SocialAccountError(`That ${provider} account is already connected.`, 'already-linked')

    const email = identity.email?.trim().toLowerCase() || null
    const created = sqlDateTime(new Date())
    await db.insertInto('social_accounts').values({
      user_id: userId,
      provider,
      provider_user_id: providerUserId,
      provider_email: email,
      created_at: created,
    } as never).execute()
    const row = await db.selectFrom('social_accounts')
      .where('provider', '=', provider)
      .where('provider_user_id', '=', providerUserId)
      .select(['id'])
      .executeTakeFirstOrThrow() as { id: number }
    announceSecurityEvent('user:social-linked', { id: userId, email: await accountEmail(userId), provider, providerEmail: email, automatic: false })
    return { id: Number(row.id), provider, email, linkedAt: created }
  })
}

/**
 * Disconnect one of the user's provider accounts. Refused when it is the only
 * way back in: no other provider, no passkey, and an email address that is not
 * verified, so a password reset could not reach them either.
 */
export async function unlinkSocialAccount(userId: number, id: number): Promise<LinkedSocialAccount> {
  return db.transaction(async () => {
    const accounts = await socialAccounts(userId)
    const account = accounts.find(entry => entry.id === id)
    if (!account)
      throw new SocialAccountError('No such connected account.', 'not-found')
    if (accounts.length === 1 && !await hasOtherWayIn(userId))
      throw new SocialAccountError(`Disconnecting ${account.provider} would leave no way to sign in. Verify your email address or add a passkey first.`, 'last-sign-in-method')

    await db.deleteFrom('social_accounts').where('id', '=', id).where('user_id', '=', userId).execute()
    announceSecurityEvent('user:social-unlinked', { id: userId, email: await accountEmail(userId), provider: account.provider, providerEmail: account.email, automatic: false })
    return account
  })
}

/** The account's own address, for the security event: the provider's may differ. */
async function accountEmail(userId: number): Promise<string> {
  const user = await db.selectFrom('users').where('id', '=', userId).select(['email']).executeTakeFirst() as { email?: unknown } | undefined
  return typeof user?.email === 'string' ? user.email : ''
}

async function hasOtherWayIn(userId: number): Promise<boolean> {
  const user = await db.selectFrom('users').where('id', '=', userId).select(['email_verified_at']).executeTakeFirst() as { email_verified_at?: unknown } | undefined
  // A verified address can always receive a password reset.
  if (user?.email_verified_at)
    return true

  try {
    // A savepoint, so an absent table does not abort PostgreSQL's transaction.
    return await db.transaction(async () => Boolean(await db.selectFrom('passkeys').where('user_id', '=', userId).select(['id']).executeTakeFirst()))
  }
  catch {
    // An application without the passkeys table has no passkeys.
    return false
  }
}
