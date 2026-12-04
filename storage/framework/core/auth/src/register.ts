import type { NewUser } from '@stacksjs/orm'
import type { TokenCreateOptions } from '@stacksjs/types'
import type { AuthToken } from './token'
import { config } from '@stacksjs/config'
import { randomUUID } from 'node:crypto'
import { db, getDatabaseDialect, sqlDateTime, sqlHelpers } from '@stacksjs/database/runtime'
import { HttpError } from '@stacksjs/error-handling'
import { log } from '@stacksjs/logging'
import { User } from '@stacksjs/orm'
import { makeHash } from '@stacksjs/security'
import { Auth } from './authentication'
import { normalizeAuthEmail } from './credential-user'
import { displayNameMessage, displayNameProblem, normalizeDisplayName } from './display-name'
import { isUniqueViolation } from './rbac-store-bqb'
import { recordSignIn } from './last-login'
import { attributeReferral } from './referrals'

/**
 * The error thrown when a registration collides with an existing email.
 *
 * Generic by default: a 422 that does not say whether the address is
 * registered. Timing was already equalized in #1985 (the bcrypt hash runs
 * before any existence check), which left the response body as the last
 * remaining oracle, and `409 Email already exists` states the answer outright.
 *
 * The default flipped in stacksjs/stacks#2281. #1985 shipped this seam behind
 * an opt-in flag, which meant every scaffolded app served an account-existence
 * oracle until someone went looking for a setting they had no reason to know
 * about. A framework should not need to be configured into not leaking; the
 * friendlier message is the thing worth opting IN to, because choosing it means
 * accepting that anyone can enumerate your users.
 *
 * Set `config.auth.registration.preventEnumeration = false` to get
 * `409 Email already exists` back. Only `false` does it: an unset flag now
 * means protected.
 */
function duplicateEmailError(): HttpError {
  if (config.auth?.registration?.preventEnumeration === false)
    return new HttpError(409, 'Email already exists')
  return new HttpError(422, 'Registration could not be completed. Please check your details and try again.')
}

// RFC 5322-ish: a single @ with at least one dot in the domain. Tighter than
// "any non-empty string" but loose enough to accept IDN/Unicode locals,
// which `validator.isEmail()` would have to special-case anyway.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * What a successful registration hands back: a complete session, matching
 * `Auth.loginUsingId()`.
 *
 * Named rather than inlined on the signature so consumers can type the result,
 * and because pickier's unused-parameter analysis mis-reads a multi-line return
 * annotation and flags `credentials` as unused.
 */
export interface RegistrationResult {
  token: AuthToken
  refreshToken?: string
  expiresIn?: number
}

/** The name a personal team is given: the user's name, else their address's local part. */
export function personalTeamName(name: string | null | undefined, email: string): string {
  const owner = (typeof name === 'string' && name.trim()) || email.split('@')[0] || email
  return `${owner}'s Team`
}

/**
 * A team of one for a user who has just registered, with them as its owner,
 * on the registration's own transaction: the user and their team exist
 * together or not at all (`config.auth.registration.personalTeams`).
 *
 * Without it a new user belongs to no team, so every `team`-guarded route
 * refuses them with a 403 until somebody adds them to one
 * (stacksjs/stacks#3589).
 */
async function createPersonalTeam(trx: typeof db, userId: number, name: string | null | undefined, email: string): Promise<void> {
  const now = sqlDateTime()
  const teamUuid = randomUUID()
  await trx.insertInto('teams')
    .values({ uuid: teamUuid, name: personalTeamName(name, email), member_count: 1, status: 'active', created_at: now, updated_at: now } as Record<string, unknown>)
    .execute()
  const sql = sqlHelpers(getDatabaseDialect())
  const rows = await trx.unsafe(`SELECT id FROM teams WHERE uuid = ${sql.param(1)} LIMIT 1`, [teamUuid]) as unknown as Array<{ id: unknown }>
  const teamId = rows[0]?.id
  if (teamId == null)
    throw new Error('Failed to retrieve the created personal team')
  await trx.insertInto('team_members')
    .values({ uuid: randomUUID(), team_id: Number(teamId), user_id: userId, role: 'owner', status: 'active', created_at: now, updated_at: now } as Record<string, unknown>)
    .execute()
}

/**
 * Register a user and open a full session for them.
 *
 * Returns the same triple `Auth.loginUsingId()` does. It used to return only
 * the access token, because it called `Auth.createToken()` — a wrapper that
 * mints a refresh token and an expiry and then throws both away. With
 * `config.auth.tokenExpiry` defaulting to one hour, that made every freshly
 * registered account unable to refresh: a client that correctly stores the pair
 * and exchanges it at `/auth/refresh` worked for everyone except the user who
 * had just signed up, who was logged out an hour into their first session
 * (stacksjs/stacks#2212).
 *
 * Additive, so `const { token } = await register(...)` is unaffected.
 */
export async function register(credentials: NewUser & { referralCode?: string }, tokenOptions?: TokenCreateOptions): Promise<RegistrationResult> {
  const { email: rawEmail, password } = credentials
  const email = typeof rawEmail === 'string' ? normalizeAuthEmail(rawEmail) : rawEmail

  // Cheap structural validation before we hit the DB. Bad-email registration
  // attempts used to insert "" or "user" as an email and only fail at the
  // unique index, leaking timing info about real signups in the process.
  if (typeof email !== 'string' || email.length > 254 || !EMAIL_RE.test(email)) {
    throw new HttpError(422, 'Email address is invalid')
  }
  if (typeof password !== 'string' || password.length < 8) {
    throw new HttpError(422, 'Password must be at least 8 characters')
  }

  // The name is checked here, not only in `RegisterAction`, so an app that
  // registers through its own action is held to the same rule: no links, no
  // markup, no control characters, at most DISPLAY_NAME_MAX_LENGTH characters
  // (see ./display-name.ts for why). A caller that registers without a name
  // at all is left alone; there is nothing in it to print. So is a very
  // short one: the floor is `RegisterAction`'s validation, as it always was.
  let name = credentials.name
  if (name !== undefined && name !== null) {
    const problem = displayNameProblem(name)
    if (problem && problem !== 'too_short')
      throw new HttpError(422, displayNameMessage(problem))
    name = normalizeDisplayName(name)
  }

  // Hash before any DB query so duplicate and fresh registrations pay
  // the same ~250ms bcrypt cost. Checking existence first returned the
  // 409 in ~1ms — a timing oracle on registered emails on top of the
  // explicit response body, inconsistent with attempt()'s dummy-hash
  // hardening and password-reset's silent no-op (stacksjs/stacks#1953).
  const hashedPassword = await makeHash(password, { algorithm: 'bcrypt' })

  // Check + insert + read-back run in one transaction. The in-tx
  // existence check is best-effort: under READ COMMITTED two
  // concurrent transactions can both pass it, so the unique-violation
  // catch on the insert is the authoritative duplicate signal (once
  // the users.email unique index is enforced — see #1952). The row is
  // read back inside the trx rather than via insertGetId/RETURNING:
  // insertGetId escapes the transaction's connection, and MySQL has
  // no INSERT...RETURNING.
  const userId = await db.transaction(async (rawTrx) => {
    // The transaction callback receives bun-query-builder's raw `QueryBuilder<DB>`,
    // which marks chained fluent methods like `selectAll` as optional. We mirror
    // the typing of the top-level `db` proxy so chained calls type-check the same way.
    const trx = rawTrx as unknown as typeof db

    const sql = sqlHelpers(getDatabaseDialect())
    const existing = await trx.unsafe(
      `SELECT id FROM users WHERE LOWER(email) = ${sql.param(1)} LIMIT 1`,
      [email],
    ) as unknown as Record<string, unknown>[]
    const existingUser = existing[0]
    if (existingUser)
      throw duplicateEmailError()

    try {
      await trx.insertInto('users')
        .values({
          email,
          password: hashedPassword,
          name,
        })
        .execute()
    }
    catch (err) {
      if (isUniqueViolation(err))
        throw duplicateEmailError()
      throw err
    }

    const createdRows = await trx.unsafe(
      `SELECT id FROM users WHERE email = ${sql.param(1)} LIMIT 1`,
      [email],
    ) as unknown as Array<{ id: unknown }>
    const created = createdRows[0]

    if (!created)
      throw new Error('Failed to retrieve created user')

    if (credentials.referralCode)
      await attributeReferral(Number(created.id), credentials.referralCode, trx)

    if (config.auth?.registration?.personalTeams === true)
      await createPersonalTeam(trx, Number(created.id), name, email)

    return Number(created.id)
  })

  const user = await User.find(userId)

  if (!user)
    throw new Error('Failed to retrieve created user')

  // The verification link, when the app asks for it at sign-up
  // (stacksjs/stacks#3577). Sent after the registration committed; a mail
  // failure is logged, not a failed registration: the account exists, and
  // the user can ask for another link (POST /email/verification-notification).
  if (config.auth?.emailVerification?.sendOnRegister === true) {
    const { sendVerificationEmail } = await import('./email-verification')
    try {
      await sendVerificationEmail({ id: userId, email, name: typeof name === 'string' ? name : undefined })
    }
    catch (error) {
      log.error(`[auth] The verification email for user ${userId} could not be sent: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // `createTokenForUser`, not `createToken` — the latter drops the refresh
  // token and expiry on the floor. Same token name as before.
  const { plainTextToken, refreshToken, expiresIn } = await Auth.createTokenForUser(user, {
    ...tokenOptions,
    name: 'user-auth-token',
  })
  // Registration signs the new account in, so it counts as its first sign-in.
  await recordSignIn(userId)

  return { token: plainTextToken, refreshToken, expiresIn }
}
