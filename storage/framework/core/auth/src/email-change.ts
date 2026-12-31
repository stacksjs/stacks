/**
 * Changing the email address of a signed-in account.
 *
 * The new address is not trusted until it proves it receives mail: the request
 * sends a link to it, and only that link writes the change. The link is a
 * signed, expiring token naming the account, the address it changes to and the
 * address it changes from. Binding the old address makes every outstanding
 * link void the moment any one of them is used (or the address changes some
 * other way), so no store is needed to revoke them.
 *
 * After the change the old address is told, so a takeover that got as far as
 * the password cannot move the account away silently.
 */

import { Buffer } from 'node:buffer'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { config } from '@stacksjs/config'
import { db, enqueueAfterCommit, getDatabaseDialect, mutationCount, parseSqlDateTime, sqlDateTime } from '@stacksjs/database/runtime'
import { mail } from '@stacksjs/email'
import { log } from '@stacksjs/logging'
import { findAuthUserRowByEmail, normalizeAuthEmail } from './credential-user'
import { greetingName } from './display-name'
import { authLinkBase } from './link-url'

export class EmailChangeError extends Error {
  constructor(message: string, readonly reason: 'invalid-email' | 'same-email' | 'taken' | 'invalid-link' | 'expired' | 'user-not-found') {
    super(message)
    this.name = 'EmailChangeError'
  }
}

interface EmailChangeClaim {
  /** The account. */
  u: number
  /** The address it changes to, normalized. */
  e: string
  /** The address it changes from, normalized. */
  o: string
  /** Expiry, seconds since the epoch. */
  x: number
  /** Issued-at timestamp (ms since epoch) for password_changed_at invalidation. */
  i?: number
  /** User's password_changed_at ISO stamp when issued (null if unset). */
  p?: string | null
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const EMAIL_MAX_LENGTH = 255

function signingKey(): string {
  const appKey = config.app.key
  if (typeof appKey !== 'string' || appKey.length === 0)
    throw new Error('[auth] config.app.key is not set - email-change links are signed with APP_KEY. Run `./buddy key:generate`.')

  return appKey
}

function sign(body: string): string {
  return createHmac('sha256', signingKey()).update(`email-change:${body}`).digest('base64url')
}

/** How long a confirmation link works: `auth.emailChange.expire`, else `auth.emailVerification.expire`, else 60 minutes. */
export function emailChangeExpiryMinutes(): number {
  const minutes = config.auth?.emailChange?.expire ?? config.auth?.emailVerification?.expire
  return typeof minutes === 'number' && minutes > 0 ? minutes : 60
}

/** The link sent to the new address: `auth.emailChange.url` with `{token}`, default `/email/change/{token}`. */
export function emailChangeUrl(token: string): string {
  const url = config.auth?.emailChange?.url
  const template = typeof url === 'string' && url.length > 0 ? url : '/email/change/{token}'
  const filled = template.replace('{token}', token)
  return /^https?:\/\//.test(filled) ? filled : `${authLinkBase()}${filled.startsWith('/') ? '' : '/'}${filled}`
}

/** A signed token for changing `userId` from `from` to `to`, valid until `expiresAt`. */
export function issueEmailChangeToken(
  userId: number,
  from: string,
  to: string,
  expiresAt: Date,
  options?: { passwordChangedAt?: unknown, issuedAt?: number },
): string {
  const claim: EmailChangeClaim = {
    u: userId,
    e: normalizeAuthEmail(to),
    o: normalizeAuthEmail(from),
    x: Math.floor(expiresAt.getTime() / 1000),
    i: options?.issuedAt ?? Date.now(),
    ...(options && 'passwordChangedAt' in options
      ? { p: parseSqlDateTime(options.passwordChangedAt)?.toISOString() ?? null }
      : {}),
  }
  const body = Buffer.from(JSON.stringify(claim)).toString('base64url')
  return `${body}.${sign(body)}`
}

function readToken(token: unknown): EmailChangeClaim {
  if (typeof token !== 'string' || token.length > 2048)
    throw new EmailChangeError('This link is not valid.', 'invalid-link')

  const [body, signature, extra] = token.split('.')
  if (!body || !signature || extra !== undefined)
    throw new EmailChangeError('This link is not valid.', 'invalid-link')

  const expected = Buffer.from(sign(body))
  const given = Buffer.from(signature)
  if (expected.length !== given.length || !timingSafeEqual(expected, given))
    throw new EmailChangeError('This link is not valid.', 'invalid-link')

  let claim: EmailChangeClaim

  try {
    claim = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  }
  catch {
    throw new EmailChangeError('This link is not valid.', 'invalid-link')
  }

  if (!Number.isSafeInteger(claim?.u) || claim.u <= 0 || typeof claim.e !== 'string' || typeof claim.o !== 'string' || typeof claim.x !== 'number')
    throw new EmailChangeError('This link is not valid.', 'invalid-link')
  if (claim.x * 1000 <= Date.now())
    throw new EmailChangeError('This link has expired. Ask for a new one from your account settings.', 'expired')

  return claim
}

function validAddress(value: unknown): string {
  if (typeof value !== 'string')
    throw new EmailChangeError('Enter a valid email address.', 'invalid-email')

  const email = normalizeAuthEmail(value)
  if (email.length > EMAIL_MAX_LENGTH || !EMAIL_PATTERN.test(email))
    throw new EmailChangeError('Enter a valid email address.', 'invalid-email')

  return email
}

export interface EmailChangeRequest {
  /** The address the link went to. */
  email: string
  expiresAt: Date
}

/**
 * Send a confirmation link to `newEmail`. The caller has already confirmed the
 * account holder (their password). Refuses an address another account uses;
 * nothing about the account changes until the link is followed.
 */
export async function requestEmailChange(userId: number, newEmail: unknown): Promise<EmailChangeRequest> {
  const email = validAddress(newEmail)
  const user = await db.primary.selectFrom('users').where('id', '=', userId).selectAll().executeTakeFirst() as { id: number, email?: string, name?: string, password_changed_at?: unknown } | undefined
  if (!user || typeof user.email !== 'string')
    throw new EmailChangeError('The account no longer exists.', 'user-not-found')
  if (normalizeAuthEmail(user.email) === email)
    throw new EmailChangeError('That is already your email address.', 'same-email')

  const owner = await findAuthUserRowByEmail(email)
  if (owner && Number(owner.id) !== userId)
    throw new EmailChangeError('Another account uses that email address.', 'taken')

  const minutes = emailChangeExpiryMinutes()
  const expiresAt = new Date(Date.now() + minutes * 60_000)
  const url = emailChangeUrl(issueEmailChangeToken(userId, user.email, email, expiresAt, {
    passwordChangedAt: user.password_changed_at ?? null,
  }))
  const appName = config.app.name || 'Stacks'
  const hello = greetingName(user.name)
  await mail.sendOrFail({
    tag: 'transactional',
    to: email,
    subject: `Confirm your new ${appName} email address`,
    text: `${hello ? `Hi ${hello},\n\n` : ''}Someone asked to use this address for their ${appName} account. If it was you, confirm it here:\n\n${url}\n\nThe link works for ${minutes} minutes. If you did not ask for this, ignore this email: nothing changes until the link is followed.`,
  })
  return { email, expiresAt }
}

export interface EmailChangeResult {
  userId: number
  previousEmail: string
  email: string
}

/**
 * Apply the change a link names: the account's address becomes the new one,
 * verified, and the previous address is told. Fails when the link is forged,
 * expired, already used, or the new address was taken meanwhile.
 */
export async function confirmEmailChange(token: unknown): Promise<EmailChangeResult> {
  const claim = readToken(token)
  const dialect = getDatabaseDialect()
  const result = await db.transaction(async () => {
    let query = db.primary.selectFrom('users').where('id', '=', claim.u).selectAll()
    if (dialect !== 'sqlite') query = query.lockForUpdate()
    const user = await query.executeTakeFirst() as { id: number, email?: string, name?: string, password_changed_at?: unknown } | undefined
    if (!user || typeof user.email !== 'string')
      throw new EmailChangeError('The account no longer exists.', 'user-not-found')
    // Password resets / credential sweeps stamp `password_changed_at` and must
    // invalidate any email-change confirmation links issued beforehand.
    const currentPasswordChangedAt = parseSqlDateTime(user.password_changed_at)

    if (claim.p !== undefined) {
      if ((currentPasswordChangedAt?.toISOString() ?? null) !== claim.p)
        throw new EmailChangeError('This link is no longer valid.', 'invalid-link')
    }
    else if (currentPasswordChangedAt !== null) {
      if (claim.i === undefined || currentPasswordChangedAt.getTime() >= claim.i)
        throw new EmailChangeError('This link is no longer valid.', 'invalid-link')
    }
    // The link names the address it changes from. Once the address has moved
    // on, by this link or another, the link is spent.
    if (normalizeAuthEmail(user.email) !== claim.o)
      throw new EmailChangeError('This link has already been used.', 'invalid-link')

    const owner = await findAuthUserRowByEmail(claim.e)
    if (owner && Number(owner.id) !== claim.u)
      throw new EmailChangeError('Another account now uses that email address.', 'taken')

    const now = sqlDateTime(new Date())
    const updated = await db.updateTable('users')
      .set({ email: claim.e, email_verified_at: now, updated_at: now } as never)
      .where('id', '=', claim.u)
      .execute()
    if (mutationCount(updated) !== 1)
      throw new Error('[auth] confirmEmailChange could not update the email address.')
    // A verification link for the old address must not verify the new one.
    await db.deleteFrom('email_verifications').where('user_id', '=', claim.u).execute()
    return { userId: claim.u, previousEmail: user.email, email: claim.e, name: user.name }
  })

  const notify = async () => {
    const appName = config.app.name || 'Stacks'

    try {
      await mail.sendOrFail({
        tag: 'transactional',
        to: result.previousEmail,
        subject: `Your ${appName} email address was changed`,
        text: `The email address of your ${appName} account was changed to ${result.email}. If you did not do this, reply to this email or contact support straight away.`,
      })
    }
    catch (error) {
      log.error(`[auth] email-changed notification failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (!enqueueAfterCommit(notify)) void notify()

  return { userId: result.userId, previousEmail: result.previousEmail, email: result.email }
}
