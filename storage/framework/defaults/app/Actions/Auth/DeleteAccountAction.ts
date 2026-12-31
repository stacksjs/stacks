import type { AuthenticationCredentialJSON } from '@stacksjs/ts-auth'
import type { StacksEvents } from '@stacksjs/events'
import { Action } from '@stacksjs/actions/runtime'
import { clearActiveTeamCookie, clearAuthCookie, clearRememberCookie, disableTwoFactor, disableUser, finishPasskeyConfirmation, forgetPasswordHistory, isDisabledAccount, PasskeyError, removeAllRoles, revokeAllPermissions, verifyTwoFactorCredential } from '@stacksjs/auth'
import { TEAM_OWNER_ROLE } from '@stacksjs/auth/team-roles'
import { confirmUserPassword } from '@stacksjs/auth/team-seats'
import { config } from '@stacksjs/config'
import { db, getDatabaseDialect, lockRow, lockRows, readCommittedTransactionOptions, tableExists } from '@stacksjs/database/runtime'
import { HttpError } from '@stacksjs/error-handling'
import { dispatch } from '@stacksjs/events'
import { eraseSubject, GDPR_SUBJECT_MODEL } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'
import { PASSWORD_MAX_LENGTH } from '../../password-policy'
import { accountHolder } from '../Account/account-request'
import { passkeyParty } from './passkey-config'

async function ownsSharedTeam(userId: number): Promise<boolean> {
  if (!await tableExists('team_members')) return false

  const ownerships = await db.primary.selectFrom('team_members').where('user_id', '=', userId)
    .where('role', '=', TEAM_OWNER_ROLE).select('team_id').execute()
  const teamIds = ownerships.map(row => Number(row.team_id))
  if (!teamIds.length) return false

  await lockRows(db, 'teams', teamIds)

  for (const teamId of teamIds) {
    const members = await db.primary.selectFrom('team_members').where('team_id', '=', teamId)
      .select(['user_id', 'role', 'status']).execute()
    if (!members.some(member => Number(member.user_id) === userId && member.role === TEAM_OWNER_ROLE)) continue

    const others = members.filter(member => Number(member.user_id) !== userId)
    if (!others.length) continue

    const coOwners = others.filter(member => member.role === TEAM_OWNER_ROLE && member.status === 'active').map(member => Number(member.user_id))

    if (!coOwners.length || !await db.primary.selectFrom('users').where('id', 'in', coOwners)
      .where('disabled_at', 'is', null).select('id').executeTakeFirst()) return true
  }

  return false
}

async function holdsSubscription(userId: number): Promise<boolean> {
  if (!await tableExists('subscriptions')) return false

  let query = db.primary.selectFrom('subscriptions').where('user_id', '=', userId).select('provider_status')
  if (getDatabaseDialect() !== 'sqlite') query = query.lockForUpdate()
  const rows = await query.execute()
  return rows.some(row => ['active', 'trialing', 'past_due', 'paused', 'unpaid', 'incomplete'].includes(String(row.provider_status)))
}

async function confirmPasswordlessAccount(userId: number, ceremony: unknown, credential: unknown, code: unknown): Promise<boolean> {
  if (ceremony === undefined && credential === undefined)
    return typeof code === 'string' && await verifyTwoFactorCredential(userId, code)

  const party = passkeyParty()
  if (!party || !credential || typeof credential !== 'object') return false

  try {
    await finishPasskeyConfirmation(userId, ceremony, credential as AuthenticationCredentialJSON, party)
    return true
  }
  catch (error) {
    if (error instanceof PasskeyError) return false

    throw error
  }
}

export default new Action({
  name: 'DeleteAccountAction',
  description: 'Erase the signed-in account after a fresh credential confirmation',
  method: 'DELETE',
  apiResponse: true,
  documentDeleteBody: true,
  validations: {
    password: { rule: schema.string().min(1).max(PASSWORD_MAX_LENGTH).optional() },
    code: { rule: schema.string().min(1).max(64).optional() },
    ceremony: { rule: schema.string().min(1).max(256).optional() },
    credential: { rule: schema.object({}).optional() },
  },
  responses: {
    200: { description: 'The account was erased and signed out.', schema: { type: 'object', properties: { deleted: { type: 'boolean', const: true } }, required: ['deleted'] } },
    401: { description: 'Authentication required.' },
    403: { description: 'Full account access and fresh credential confirmation required.' },
    409: { description: 'Team ownership, billing, or application policy prevents erasure.' },
  },

  async handle(request) {
    const user = await accountHolder(request, 'delete the account')
    if (user instanceof Response) return user

    const proof = request.jsonBody as { password?: unknown, code?: unknown, ceremony?: unknown, credential?: unknown } | undefined

    const { id } = user

    try {
      await db.transaction(async () => {
        const account = await lockRow(db, 'users', { id })
        if (!account || isDisabledAccount(account)) throw new HttpError(401, 'Unauthenticated.')

        const ownsPassword = typeof account.password === 'string' && account.password.length > 0
        const confirmed = ownsPassword
          ? await confirmUserPassword(id, proof?.password)
          : await confirmPasswordlessAccount(id, proof?.ceremony, proof?.credential, proof?.code)
        if (!confirmed)
          throw new HttpError(403, ownsPassword ? 'Enter your current password to delete your account.' : 'Confirm a passkey or enter a fresh authenticator or recovery code to delete your account.')

        if (await ownsSharedTeam(id))
          throw new HttpError(409, 'Transfer ownership or delete the team you own before deleting your account.')
        if (await holdsSubscription(id))
          throw new HttpError(409, 'Cancel your subscription before deleting your account.')

        await config.auth.beforeUserDelete?.(id)

        // The retained account row must never sign in by password, passkey, or
        // OAuth after erasure. The native disable sweep revokes credentials
        // before anonymizing the email that identifies pending reset links.
        await disableUser(id)
        await disableTwoFactor(id)
        await forgetPasswordHistory(id)
        if (await tableExists('user_roles')) await removeAllRoles(id)
        if (await tableExists('user_permissions')) await revokeAllPermissions(id)
        const result = await eraseSubject(id, { actor: `api:user:${id}`, revokeCredentials: false })
        const subject = result.changes.find(change => change.model === GDPR_SUBJECT_MODEL)
        if (!subject || subject.action === 'keep')
          throw new HttpError(409, 'This account cannot be erased online. Contact the application operator.')

        const retained = await lockRow(db, 'users', { id })
        if (retained && !isDisabledAccount(retained))
          throw new Error('Erasure must preserve the disabled state of a retained account.')
      }, readCommittedTransactionOptions())
    }
    catch (error) {
      if (error instanceof HttpError && error.status < 500)
        return Response.json({ message: error.message }, { status: error.status, headers: { 'Cache-Control': 'private, no-store' } })

      throw error
    }

    // Unlike a model lifecycle delete, erasure passes only the subject ID to listeners.
    dispatch('user:deleted', { id } as StacksEvents['user:deleted'])
    const result = Response.json({ deleted: true }, { headers: { 'Cache-Control': 'private, no-store' } })
    result.headers.append('Set-Cookie', clearAuthCookie())
    result.headers.append('Set-Cookie', clearAuthCookie({ name: 'session_id' }))
    result.headers.append('Set-Cookie', clearRememberCookie())
    result.headers.append('Set-Cookie', clearActiveTeamCookie({ secure: request.url.startsWith('https:') || request.headers.get('x-forwarded-proto') === 'https' }))
    return result
  },
})
