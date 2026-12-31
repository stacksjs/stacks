import type { TokenCreateOptions } from '@stacksjs/types'
import type { RegistrationResult } from './register'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { config, feature } from '@stacksjs/config'
import { db, ensureDatabaseConfigLoaded, getDatabaseDialect, lockRow, readCommittedTransactionOptions, resolvedDatabaseConfig, sqlDateTime, sqlHelpers, tableHasColumn } from '@stacksjs/database/runtime'
import { HttpError } from '@stacksjs/error-handling'
import { DASHBOARD_ADMIN_ROLES } from '@stacksjs/router'
import { findAuthUserRowByEmail, isDisabledAccount } from './credential-user'
import { assignRole, createRole, findRole } from './rbac'
import { register } from './register'

const tokenTable = 'dashboard_setup_tokens'
const tokenLifetimeMs = 60 * 60 * 1_000

interface SetupRole {
  name: string
  guard: string
}

function setupRole(): SetupRole {
  const role = config.auth?.adminRole
  if (role === false)
    throw new HttpError(409, 'Dashboard setup is disabled because the application manages its own administrators.')

  return { name: role?.name ?? 'admin', guard: role?.guard ?? 'web' }
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function invalidLink(): HttpError {
  return new HttpError(410, 'This setup link is invalid, expired, or already used. Ask the operator for a new link.')
}

function tokenDigest(token: unknown): string {
  if (typeof token !== 'string' || !/^[A-Z0-9_-]{43}$/i.test(token))
    throw invalidLink()

  return hashToken(token)
}

async function requireNoAdministrator(role: SetupRole): Promise<void> {
  const names = [...new Set([...DASHBOARD_ADMIN_ROLES, role.name])]
  const sql = sqlHelpers(getDatabaseDialect())
  const nameParams = names.map((_, index) => sql.param(index + 1)).join(', ')
  const scoped = await tableHasColumn('user_roles', 'scope_key', db.primary)
  const scopeCheck = scoped ? " AND (ur.scope_key = '' OR ur.scope_key IS NULL)" : ''
  const user = await db.primary.unsafe(
    `SELECT ur.user_id FROM user_roles ur
     JOIN roles r ON r.id = ur.role_id
     JOIN users u ON u.id = ur.user_id
     WHERE r.name IN (${nameParams}) AND r.guard_name = ${sql.param(names.length + 1)}${scopeCheck} LIMIT 1`,
    [...names, role.guard],
  )
  if (user.length > 0)
    throw new HttpError(409, 'An administrator already exists. Sign in to continue.')
}

async function activeToken(digest: string, now: Date) {
  return await db.primary.selectFrom(tokenTable)
    .select('id')
    .where('token', '=', digest)
    .where('expires_at', '>', sqlDateTime(now))
    .executeTakeFirst()
}

async function requireRoleLock(role: SetupRole): Promise<void> {
  const row = await lockRow(db, 'roles', { name: role.name, guard_name: role.guard })
  if (!row)
    throw invalidLink()

  await requireNoAdministrator(role)
}

async function ensureSetupRole(): Promise<SetupRole> {
  await ensureDatabaseConfigLoaded()
  const role = setupRole()
  if (!await findRole(role.name, role.guard))
    await createRole(role.name, role.guard, 'Dashboard administrator')
  return role
}

/** Operator-only. Issuing a new setup link retires any older link. */
export async function issueDashboardSetupToken(now: Date = new Date()): Promise<string> {
  const role = await ensureSetupRole()
  const token = randomBytes(32).toString('base64url')
  const expiresAt = sqlDateTime(new Date(now.getTime() + tokenLifetimeMs))
  await db.transaction(async () => {
    await requireRoleLock(role)
    await db.deleteFrom(tokenTable).execute()
    await db.insertInto(tokenTable).values({ token: hashToken(token), expires_at: expiresAt }).execute()
  }, readCommittedTransactionOptions())
  return token
}

export async function validateDashboardSetupToken(token: unknown, now: Date = new Date()): Promise<void> {
  const digest = tokenDigest(token)
  await ensureDatabaseConfigLoaded()
  await requireNoAdministrator(setupRole())
  if (!await activeToken(digest, now))
    throw invalidLink()
}

/** Validate before password hashing and check again under the lock before granting access. */
export async function registerDashboardAdministrator(
  token: unknown,
  credentials: { name: string, email: string, password: string },
  tokenOptions?: TokenCreateOptions,
): Promise<RegistrationResult> {
  await validateDashboardSetupToken(token)
  const digest = tokenDigest(token)
  const role = setupRole()
  return await register(credentials, tokenOptions, async (userId) => {
    await requireRoleLock(role)
    const row = await activeToken(digest, new Date())
    if (!row)
      throw invalidLink()

    await assignRole(userId, role.name, role.guard)
    await db.deleteFrom(tokenTable).where('id', '=', row.id).execute()
  })
}

/** Operator-only. Grant the first administrator role to an existing account. */
export async function grantDashboardAdministrator(email: string): Promise<void> {
  const role = await ensureSetupRole()
  await db.transaction(async () => {
    await requireRoleLock(role)
    const user = await findAuthUserRowByEmail(email)
    if (!user || isDisabledAccount(user))
      throw new HttpError(404, 'No active account with that email address was found.')

    await assignRole(Number(user.id), role.name, role.guard)
    await db.deleteFrom(tokenTable).execute()
  }, readCommittedTransactionOptions())
}

export async function dashboardNeedsFirstAccount(dashboardEnabled: boolean = feature('dashboard')): Promise<boolean> {
  if (!dashboardEnabled)
    return false
  if (config.auth?.adminRole === false)
    return false
  // With public sign-up the visitor creates their own account from the page,
  // so an empty users table is a new app, not one waiting for an operator.
  if (config.dashboard?.selfRegistration === true)
    return false

  await ensureDatabaseConfigLoaded()
  const { driver, connections } = resolvedDatabaseConfig()
  const file = connections.sqlite.database
  // Leave sign-in available during database setup or an interrupted deploy.
  // Opening a missing SQLite file from a public GET would create it.
  if (driver === 'sqlite' && file && file !== ':memory:' && !existsSync(file))
    return false

  return !await db.primary.selectFrom('users').select('id').limit(1).executeTakeFirst()
}
