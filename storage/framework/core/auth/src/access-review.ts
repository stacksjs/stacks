import { db, parseSqlDateTime, tableExists, tableHasColumn } from '@stacksjs/database/runtime'
import { getUserDirectPermissions, getUserRoles } from './rbac'

/**
 * Who can sign in to the app and with what access, for a periodic access
 * review (SOC 2 CC6.2/CC6.3, HIPAA 164.308(a)(4)(ii)(C)), stacksjs/stacks#3606.
 */

/** A role or a permission, and the guard it belongs to. */
export interface AccessGrant {
  name: string
  guard: string
}

export interface AccessReviewUser {
  id: number
  email: string
  name: string | null
  roles: AccessGrant[]
  /** Permissions given to the account itself rather than through a role. */
  directPermissions: AccessGrant[]
  /** Second factors: an authenticator app (TOTP) and how many passkeys. */
  mfa: { totp: boolean, passkeys: number }
  /** ISO 8601. Null when the account has not signed in since the column was added. */
  lastLoginAt: string | null
  /**
   * The account is disabled (stacksjs/stacks#3605): it cannot sign in, and
   * disabling it ended its sessions, tokens and API keys. It is still listed,
   * so a review shows access that was removed as well as access that is held.
   */
  disabled: boolean
  /** ISO 8601: when the account was disabled. Null while it is enabled. */
  disabledAt: string | null
  createdAt: string | null
}

export interface AccessReview {
  version: 1
  generatedAt: string
  users: AccessReviewUser[]
}

/** The users columns a review reads, beyond `id` and `email`, when the table has them. */
const OPTIONAL_COLUMNS = ['name', 'last_login_at', 'disabled_at', 'two_factor_enabled', 'created_at', 'deleted_at'] as const

/** Postgres answers a boolean, SQLite and MySQL a 0 or 1. */
function flag(value: unknown): boolean {
  return value === true || value === 1 || value === 1n || value === '1' || value === 't' || value === 'true'
}

function isoDate(value: unknown): string | null {
  return parseSqlDateTime(value ?? null)?.toISOString() ?? null
}

function grants(records: Array<{ name: string, guard_name: string }>): AccessGrant[] {
  return records
    .map(record => ({ name: String(record.name), guard: String(record.guard_name) }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.guard.localeCompare(b.guard))
}

/**
 * Every account, in id order, with its roles, direct permissions, second
 * factors, last sign-in and whether it is disabled.
 *
 * A soft-deleted account is left out: it cannot sign in. A disabled one is
 * listed, marked as disabled, with the roles it still holds. Roles and
 * permissions come through the RBAC store, so an app that replaced the store
 * with `setRbacStore` is reviewed against its own. Only the columns listed
 * here are read, never a password hash or a two-factor secret.
 */
export async function accessReview(options: { now?: Date } = {}): Promise<AccessReview> {
  const present = await Promise.all(OPTIONAL_COLUMNS.map(column => tableHasColumn('users', column)))
  const columns = ['id', 'email', ...OPTIONAL_COLUMNS.filter((_, index) => present[index])]
  const rows = await db.selectFrom('users').select(columns as never).orderBy('id', 'asc').execute() as Array<Record<string, unknown>>

  const passkeys = new Map<number, number>()

  if (await tableExists('passkeys')) {
    const keys = await db.selectFrom('passkeys').select(['user_id'] as never).execute() as Array<{ user_id: unknown }>
    for (const key of keys) passkeys.set(Number(key.user_id), (passkeys.get(Number(key.user_id)) ?? 0) + 1)
  }

  const users: AccessReviewUser[] = []

  for (const row of rows) {
    if (row.deleted_at !== null && row.deleted_at !== undefined) continue

    const id = Number(row.id)
    users.push({
      id,
      email: String(row.email ?? ''),
      name: row.name === null || row.name === undefined ? null : String(row.name),
      roles: grants(await getUserRoles(id)),
      directPermissions: grants(await getUserDirectPermissions(id)),
      mfa: { totp: flag(row.two_factor_enabled), passkeys: passkeys.get(id) ?? 0 },
      lastLoginAt: isoDate(row.last_login_at),
      disabled: row.disabled_at !== null && row.disabled_at !== undefined,
      disabledAt: isoDate(row.disabled_at),
      createdAt: isoDate(row.created_at),
    })
  }

  return { version: 1, generatedAt: (options.now ?? new Date()).toISOString(), users }
}
