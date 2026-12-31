type UserModel = NonNullable<Awaited<ReturnType<typeof User.find>>>
import { db, getDatabaseDialect, sqlHelpers } from '@stacksjs/database/runtime'
import { hydrateRow, User } from '@stacksjs/orm'

export function normalizeAuthEmail(value: string): string {
  return value.trim().toLowerCase()
}

/**
 * Whether a `users` row is a disabled account (stacksjs/stacks#3605): its
 * `disabled_at` is set. Read it from a row selected with every column, so a
 * schema that has no `disabled_at` yet, before `buddy migrate` adds it, has no
 * disabled accounts rather than a failing query.
 */
export function isDisabledAccount(row: Record<string, unknown> | null | undefined): boolean {
  return row !== null && row !== undefined && row.disabled_at !== null && row.disabled_at !== undefined
}

/**
 * Whether an account is disabled (stacksjs/stacks#3605), read from its row
 * on the primary. False when there is no such account, and on a schema
 * without `users.disabled_at`.
 */
export async function isUserDisabled(userId: number | string): Promise<boolean> {
  const id = Number(userId)
  if (!Number.isSafeInteger(id) || id <= 0)
    return false

  const row = await db.primary.selectFrom('users').where('id', '=', id).selectAll().executeTakeFirst() as Record<string, unknown> | undefined
  return isDisabledAccount(row)
}

/** Resolve the stored row without requiring the ORM model runtime to be booted. */
export async function findAuthUserRowByEmail(value: string): Promise<Record<string, unknown> | undefined> {
  const email = normalizeAuthEmail(value)
  if (!email)
    return undefined

  const definition: { table?: string, traits?: { useSoftDeletes?: unknown } }
    = typeof User.getDefinition === 'function' ? User.getDefinition() : {}
  const table = definition.table || 'users'
  if (!/^[A-Z_][A-Z0-9_]*$/i.test(table))
    throw new TypeError('Auth user table must be a plain SQL identifier.')
  // `sql.param()` renders the placeholder this dialect accepts. A tagged
  // template interpolates a literal `?`, which Postgres parses as an operator
  // and then rejects at the next token: every query here failed with
  // `syntax error at or near "LIMIT"`, taking the whole Postgres auth suite
  // with it, because every login resolves its user through this function.
  const sql = sqlHelpers(getDatabaseDialect())
  const softDelete = definition.traits?.useSoftDeletes ? ' AND deleted_at IS NULL' : ''
  const exact = await db.primary.unsafe(
    `SELECT * FROM ${table} WHERE email = ${sql.param(1)}${softDelete} LIMIT 1`,
    [email],
  ) as Record<string, unknown>[]
  if (exact[0])
    return exact[0]

  // Canonical rows use the unique email index. The fallback keeps accounts
  // created before canonicalization usable on case-sensitive databases.
  const fallback = await db.primary.unsafe(
    `SELECT * FROM ${table} WHERE LOWER(email) = ${sql.param(1)}${softDelete} LIMIT 1`,
    [email],
  ) as Record<string, unknown>[]
  return fallback[0]
}

/** Resolve an email without making existing mixed-case accounts unloginable. */
export async function findAuthUserByEmail(value: string): Promise<UserModel | undefined> {
  const row = await findAuthUserRowByEmail(value)
  return row ? hydrateRow(User, row) as UserModel : undefined
}
