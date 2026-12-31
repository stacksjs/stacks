/** Passwordless, discoverable passkeys. All binary fields use base64url JSON. */
import { createHash, randomBytes } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { db, getDatabaseDialect, mutationCount, parseSqlDateTime, sqlDateTime } from '@stacksjs/database/runtime'
import { generateRegistrationOptions, generateAuthenticationOptions, verifyRegistrationResponse, verifyAuthenticationResponse,
  registrationOptionsToJSON, authenticationOptionsToJSON, registrationCredentialFromJSON, authenticationCredentialFromJSON } from '@stacksjs/ts-auth'
import type { RegistrationOptionsJSON, AuthenticationOptionsJSON, RegistrationCredentialJSON, AuthenticationCredentialJSON } from '@stacksjs/ts-auth'
import { findAuthUserByEmail } from './credential-user'
import { getUserPasskeys, knownTransports, passkeyDescriptors, passkeyPublicKey, publicPasskeyDescriptors, updatePasskeyCounter } from './passkey'

export interface PasskeyRelyingParty { origin: string, name: string }
export class PasskeyError extends Error {}
const TTL = 5 * 60 * 1000
const digest = (token: string): string => createHash('sha256').update(token).digest('hex')

function relyingParty(party: PasskeyRelyingParty): { origin: string, rpID: string } {
  const url = new URL(party.origin)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.hostname.endsWith('.localhost'))))
    throw new Error('Passkeys require HTTPS or localhost')

  return { origin: url.origin, rpID: url.hostname }
}

interface Ceremony { id: string, challenge: string, user_id: number | null, purpose: string, expires_at: string }
const CEREMONY_PRUNE_INTERVAL_MS = 60_000
let lastCeremonyPruneAt = 0

async function issue(purpose: 'registration' | 'authentication' | 'confirmation' | 'email-sign-in', challenge: Uint8Array, userId: number | null, origin: string, token = randomBytes(32).toString('base64url')): Promise<string> {
  const now = Date.now()
  // Throttle expired-ceremony pruning so unauthenticated beginPasskeyAuthentication
  // bursts cannot trigger a full-table DELETE on every single request.
  if (now - lastCeremonyPruneAt >= CEREMONY_PRUNE_INTERVAL_MS) {
    lastCeremonyPruneAt = now
    await db.deleteFrom('passkey_ceremonies').where('expires_at', '<', sqlDateTime(new Date(now))).execute()
  }

  await db.insertInto('passkey_ceremonies').values({ id: digest(token), user_id: userId, purpose,
    challenge: Buffer.from(challenge).toString('base64url'), origin, expires_at: sqlDateTime(new Date(now + TTL)) } as never).execute()

  return token
}

async function consume(token: unknown, purpose: string, origin: string, userId?: number): Promise<Ceremony> {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new PasskeyError('Passkey request expired. Please try again.')

  const row = await db.primary.selectFrom('passkey_ceremonies').selectAll().where('id', '=', digest(token))
    .where('purpose', '=', purpose).where('origin', '=', origin).executeTakeFirst() as Ceremony | undefined
  if (!row || (userId !== undefined && Number(row.user_id) !== userId)) throw new PasskeyError('Passkey request expired. Please try again.')
  // Conditional DELETE: concurrent finishes have exactly one winner, including across workers.
  const claimed = await db.deleteFrom('passkey_ceremonies').where('id', '=', row.id).execute()
  if (mutationCount(claimed) !== 1 || (parseSqlDateTime(row.expires_at)?.getTime() ?? 0) <= Date.now())
    throw new PasskeyError('Passkey request expired. Please try again.')

  return row
}

export async function beginPasskeyRegistration(user: { id: number, email?: string, name?: string }, party: PasskeyRelyingParty): Promise<{ ceremony: string, options: RegistrationOptionsJSON }> {
  const { origin, rpID } = relyingParty(party)
  const existing = await getUserPasskeys(user.id)
  // Stable opaque handle: independent of mutable email and within WebAuthn's 64-byte limit.
  const handle = createHash('sha256').update(`stacks:passkey:${rpID}:${user.id}`).digest('base64url')
  const options = generateRegistrationOptions({ rpID, rpName: party.name, userID: handle, userName: user.email || String(user.id), userDisplayName: user.name,
    attestationType: 'none', excludeCredentials: passkeyDescriptors(existing),
    authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' } })
  return { ceremony: await issue('registration', options.challenge, user.id, origin), options: registrationOptionsToJSON(options) }
}
/** The longest passkey name kept, matching `passkeys.name`. */
export const PASSKEY_NAME_MAX = 100

/** A trimmed, single-line name, or null when none was given. Throws {@link PasskeyError} when it is too long. */
export function normalizePasskeyName(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new PasskeyError('A passkey name must be text.')

  const name = value.replace(/\s+/g, ' ').trim()
  if (!name) return null
  if (name.length > PASSKEY_NAME_MAX) throw new PasskeyError(`A passkey name can be at most ${PASSKEY_NAME_MAX} characters.`)

  return name
}

export async function finishPasskeyRegistration(userId: number, token: unknown, credential: RegistrationCredentialJSON, party: PasskeyRelyingParty, options: { name?: unknown } = {}): Promise<void> {
  const name = normalizePasskeyName(options.name)
  const { origin, rpID } = relyingParty(party)
  const ceremony = await consume(token, 'registration', origin, userId)
  let verified

  try {
    verified = await verifyRegistrationResponse(registrationCredentialFromJSON(credential), Buffer.from(ceremony.challenge, 'base64url'), origin, rpID, { requireUserVerification: true })
  }
  catch { throw new PasskeyError('Passkey could not be verified.') }
  const info = verified.registrationInfo
  if (!verified.verified || !info || info.credential.id.length > 255) throw new PasskeyError('Passkey could not be verified.')

  await db.insertInto('passkeys').values({ id: info.credential.id, user_id: userId,
    cred_public_key: Buffer.from(info.credential.publicKey).toString('base64url'),
    webauthn_user_id: createHash('sha256').update(`stacks:passkey:${rpID}:${userId}`).digest('base64url'),
    counter: info.credential.counter, credential_type: info.credentialType, device_type: info.credentialDeviceType,
    backup_eligible: info.credentialDeviceType === 'multiDevice', backup_status: info.credentialBackedUp,
    transports: JSON.stringify(knownTransports(credential.response.transports)), name, created_at: sqlDateTime(), last_used_at: null } as never).execute()
}

export async function beginPasskeyAuthentication(party: PasskeyRelyingParty): Promise<{ ceremony: string, options: AuthenticationOptionsJSON }> {
  const { origin, rpID } = relyingParty(party)
  // No account lookup or allowCredentials: supports autofill and never enumerates accounts.
  const options = generateAuthenticationOptions({ rpID, userVerification: 'required' })
  return { ceremony: await issue('authentication', options.challenge, null, origin), options: authenticationOptionsToJSON(options) }
}

export async function finishPasskeyAuthentication(token: unknown, credential: AuthenticationCredentialJSON, party: PasskeyRelyingParty): Promise<number> {
  const { origin, rpID } = relyingParty(party)
  const ceremony = await consume(token, 'authentication', origin)
  return verifyAssertion(ceremony, credential, origin, rpID)
}

/**
 * Passkey sign-in for a form that asks for the email address first.
 *
 * The answer is alike for an address without an account or a passkey. Each
 * request keeps a challenge of its own, found again by the challenge the
 * browser signed: with one per account, anyone asking for a person's options
 * threw away the challenge that person was about to answer.
 */
export async function beginEmailPasskeyAuthentication(email: string, party: PasskeyRelyingParty): Promise<AuthenticationOptionsJSON> {
  const { origin, rpID } = relyingParty(party)
  const user = await findAuthUserByEmail(email)
  const userId = user ? Number(user.id) : null
  const options = generateAuthenticationOptions({ rpID, userVerification: 'required', allowCredentials: publicPasskeyDescriptors(userId === null ? [] : await getUserPasskeys(userId), email) })
  await issue('email-sign-in', options.challenge, userId, origin, Buffer.from(options.challenge).toString('base64url'))
  return authenticationOptionsToJSON(options)
}

/** The id of the user `email` names, once `credential` answers a challenge issued for them. */
export async function finishEmailPasskeyAuthentication(email: string, credential: AuthenticationCredentialJSON, party: PasskeyRelyingParty): Promise<number> {
  const { origin, rpID } = relyingParty(party)
  const user = await findAuthUserByEmail(email)
  if (!user) throw new PasskeyError('Passkey could not be verified.')

  const ceremony = await consume(signedChallenge(credential), 'email-sign-in', origin, Number(user.id))
  const userId = await verifyAssertion(ceremony, credential, origin, rpID)
  if (userId !== Number(user.id)) throw new PasskeyError('Passkey could not be verified.')

  return userId
}

/** The challenge the authenticator signed. Only a key to look the issued one up by: the assertion is checked against that. */
function signedChallenge(credential: AuthenticationCredentialJSON): unknown {
  try { return JSON.parse(Buffer.from(credential.response.clientDataJSON, 'base64url').toString()).challenge }
  catch { return undefined }
}

/**
 * Re-authentication with a passkey for a sensitive action by a signed-in user
 * (an ownership transfer, stacksjs/stacks#3590): the alternative to asking for
 * the password, and the only one a passkey-only account has.
 *
 * The ceremony is bound to the user and has its own purpose, so neither a
 * sign-in challenge nor another user's assertion can stand in for it, and it
 * lists only that user's passkeys.
 */
export async function beginPasskeyConfirmation(userId: number, party: PasskeyRelyingParty): Promise<{ ceremony: string, options: AuthenticationOptionsJSON }> {
  const { origin, rpID } = relyingParty(party)
  const passkeys = await getUserPasskeys(userId)
  if (!passkeys.length) throw new PasskeyError('No passkey is registered for this account.')

  const options = generateAuthenticationOptions({ rpID, userVerification: 'required', allowCredentials: passkeyDescriptors(passkeys) })
  return { ceremony: await issue('confirmation', options.challenge, userId, origin), options: authenticationOptionsToJSON(options) }
}

/** Throws {@link PasskeyError} unless `credential` is a fresh, user-verified assertion by one of `userId`'s passkeys. */
export async function finishPasskeyConfirmation(userId: number, token: unknown, credential: AuthenticationCredentialJSON, party: PasskeyRelyingParty): Promise<void> {
  const { origin, rpID } = relyingParty(party)
  const ceremony = await consume(token, 'confirmation', origin, userId)
  if (await verifyAssertion(ceremony, credential, origin, rpID) !== userId)
    throw new PasskeyError('Passkey could not be verified.')
}

async function verifyAssertion(ceremony: Ceremony, credential: AuthenticationCredentialJSON, origin: string, rpID: string): Promise<number> {
  try {
    const decoded = authenticationCredentialFromJSON(credential)
    const passkey = await db.primary.selectFrom('passkeys').selectAll().where('id', '=', decoded.id).executeTakeFirst()
    if (!passkey) throw new PasskeyError('Passkey could not be verified.')
    if (decoded.response.userHandle && Buffer.from(decoded.response.userHandle).toString() !== passkey.webauthn_user_id)
      throw new PasskeyError('Passkey could not be verified.')

    const key = passkeyPublicKey(String(passkey.cred_public_key))
    const verified = await verifyAuthenticationResponse(decoded, Buffer.from(ceremony.challenge, 'base64url'), origin, rpID, key, Number(passkey.counter), { requireUserVerification: true })
    const counter = verified.authenticationInfo?.newCounter
    if (!verified.verified || counter === undefined || !await updatePasskeyCounter(Number(passkey.user_id), decoded.id, counter, { counter: Number(passkey.counter), cred_public_key: String(passkey.cred_public_key) }))
      throw new PasskeyError('Passkey could not be verified.')

    return Number(passkey.user_id)
  }
  catch { throw new PasskeyError('Passkey could not be verified.') }
}

/** Only display-safe metadata leaves the server. An unnamed passkey is called after the kind it is. */
export async function listPasskeys(userId: number): Promise<{ id: string, name: string, device: string, synced: boolean, created_at: unknown, last_used_at: unknown }[]> {
  return (await getUserPasskeys(userId)).map(key => ({
    id: key.id,
    name: key.name || (key.device_type === 'multiDevice' ? 'Synced passkey' : 'Passkey'),
    device: key.device_type,
    synced: Boolean(key.backup_status),
    created_at: key.created_at,
    last_used_at: key.last_used_at,
  }))
}
/** Rename one of `userId`'s passkeys. False when it is not theirs; a blank name clears it. */
export async function renamePasskey(userId: number, credentialId: string, value: unknown): Promise<boolean> {
  const name = normalizePasskeyName(value)
  return mutationCount(await db.updateTable('passkeys').set({ name } as never).where('user_id', '=', userId).where('id', '=', credentialId).execute()) === 1
}
/** Serialize removals per account so two simultaneous deletes cannot remove the last way in. */
export async function removePasskey(userId: number, credentialId: string, hasAlternativeSignIn?: (user: Record<string, unknown>) => boolean | Promise<boolean>): Promise<boolean> {
  return db.transaction(async () => {
    let query = db.primary.selectFrom('users').selectAll().where('id', '=', userId)
    if (getDatabaseDialect() !== 'sqlite') query = query.lockForUpdate()
    const user = await query.executeTakeFirst()
    if (!user) return false

    const keys = await getUserPasskeys(userId)
    if (!keys.some(key => key.id === credentialId)) return false

    const alternative = hasAlternativeSignIn ? await hasAlternativeSignIn(user) : typeof user.password === 'string' && user.password.length > 0
    if (keys.length === 1 && !alternative) throw new PasskeyError('Add a password or another passkey before removing your last passkey.')

    return mutationCount(await db.deleteFrom('passkeys').where('user_id', '=', userId).where('id', '=', credentialId).execute()) === 1
  })
}
