/**
 * RBAC store backed by `@stacksjs/database` (which proxies bun-query-builder).
 *
 * Implements the {@link RbacStore} interface defined in `./rbac.ts` against the
 * five tables created by migrations `0000000101`-`0000000105`:
 *
 *   - `roles`             (id, name, guard_name, description, timestamps)
 *   - `permissions`       (id, name, guard_name, description, timestamps)
 *   - `user_roles`        (user_id, role_id, created_at; PK on the pair)
 *   - `user_permissions`  (user_id, permission_id, created_at; PK on the pair)
 *   - `role_permissions`  (role_id, permission_id, created_at; PK on the pair)
 *
 * The store stays cache-free — `rbac.ts` owns the in-memory cache around every
 * call site. We just translate interface methods into SQL.
 * Authorization and write preconditions use primary reads so replica lag
 * cannot restore revoked privileges or suppress a requested assignment.
 *
 * The composite primary keys on the three pivot tables mean duplicate
 * assignments produce a unique-constraint violation rather than corrupting
 * state. We catch the dialect-specific shapes in `swallowDuplicate()` so
 * `assignRoleToUser(1, 5)` is idempotent — calling it twice is a no-op,
 * not an error.
 */

import type { PermissionRecord, RbacStore, RoleRecord } from './rbac'
import { databaseConnectionScope, db, lockRow, parseSqlDateTime, tableExists, tableHasColumn } from '@stacksjs/database/runtime'
// `isUniqueViolation` now lives in the cycle-free `@stacksjs/orm` package so
// every framework write path (auto-CRUD routes, commerce/cms) can share it —
// see stacksjs/stacks#1957. Re-exported here so existing consumers
// (register.ts, rbac-seed.ts, the tests) keep their './rbac-store-bqb'
// import paths unchanged. auth already statically imports @stacksjs/orm
// (register.ts imports User), so this adds no new dependency edge.
import { isUniqueViolation } from '@stacksjs/orm'
import { recordModelAudit } from '@stacksjs/orm/traits/audit'
import { identityAuditEnabled, withIdentityAudit } from './identity-audit'

export { isUniqueViolation }

/**
 * Swallow unique-constraint violations. Anything else is re-thrown so a
 * "connection lost" mid-INSERT doesn't get silently treated as
 * "already assigned".
 *
 * Exported for direct unit testing — the live pivot helpers below also use it.
 */
export function swallowDuplicate(err: unknown): void {
  if (!isUniqueViolation(err))
    throw err
}

// PostgreSQL and MySQL return a timestamp as a Date, which String() spelled
// in the host's zone ("Mon Oct 26 2026 22:52:45 GMT+0800"), and SQLite an
// offset-less literal that is UTC by convention. Both leave as ISO 8601 UTC
// so every driver reports the same instant (stacksjs/stacks#3009).
function timestamp(value: unknown): string | undefined {
  if (value == null)
    return undefined

  return parseSqlDateTime(value)?.toISOString() ?? String(value)
}

/**
 * Map a raw DB row to a typed record. Both `roles` and `permissions` share
 * the same shape, so one mapper covers both — the call site provides the
 * generic. Exported for unit testing.
 */
export function toRecord<T extends RoleRecord | PermissionRecord>(row: Record<string, unknown> | undefined): T | null {
  if (!row)
    return null

  return {
    id: Number(row.id),
    name: String(row.name),
    guard_name: String(row.guard_name),
    description: row.description == null ? undefined : String(row.description),
    created_at: timestamp(row.created_at),
    updated_at: timestamp(row.updated_at),
  } as T
}

/**
 * Insert a row, fetch it back, return the typed record. Avoids dialect-
 * specific `RETURNING` quirks (MySQL doesn't support it) and the
 * `LAST_INSERT_ID()` dance — at the cost of one extra SELECT per create,
 * which is a rare op.
 */
async function insertAndFetch(
  table: 'roles' | 'permissions',
  name: string,
  guardName: string,
  description?: string,
): Promise<RoleRecord | PermissionRecord> {
  return withIdentityAudit(async (audit) => {
    let inserted = false

    try {
      await (db.insertInto(table))
        .values({ name, guard_name: guardName, description: description ?? null })
        .execute()
      inserted = true
    }
    catch (err) {
      // Recover cleanly when two concurrent callers race to create the same
      // `(name, guard_name)` role or permission.
      swallowDuplicate(err)
    }

    const row = await (db.primary.selectFrom(table))
      .select(['id', 'name', 'guard_name', 'description', 'created_at', 'updated_at'])
      .where('name', '=', name)
      .where('guard_name', '=', guardName)
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst()

    const rec = toRecord<RoleRecord | PermissionRecord>(row)
    if (!rec) {
      // The INSERT succeeded above; if the read can't find the row something
      // is very wrong (cross-connection visibility, schema mismatch). Surface
      // it loudly instead of returning a fake record.
      throw new Error(`[rbac] insertAndFetch(${table}, ${name}, ${guardName}) succeeded but follow-up SELECT returned nothing`)
    }

    if (inserted && audit && row)
      await recordModelAudit(table === 'roles' ? 'Role' : 'Permission', rec.id, null, row)
    return rec
  })
}

/**
 * `bun-query-builder`'s built-in `insertOrIgnore` hardcodes
 * `ON CONFLICT DO NOTHING`, which works on SQLite + Postgres but is a
 * syntax error on MySQL. For the three pivot tables we go through a
 * SELECT-then-INSERT path that's portable, with `swallowDuplicate()` as a
 * defence-in-depth against the race between SELECT and INSERT.
 */
async function pivotAttach(
  table: 'user_roles' | 'user_permissions' | 'role_permissions',
  cols: Record<string, number | string>,
): Promise<void> {
  // Cheap existence check first — avoids most INSERTs in the steady state
  // where a user/role pair is already present (the common case once roles
  // are seeded).
  let q = db.primary.selectFrom(table).select('user_id' in cols ? 'user_id' : 'role_id')
  for (const [k, v] of Object.entries(cols))
    q = q.where(k as never, '=', v)
  const existing = await q.limit(1).executeTakeFirst()
  if (existing)
    return

  try {
    await (db.insertInto(table)).values(cols).execute()
  }
  catch (err) {
    swallowDuplicate(err)
  }
}

async function pivotDetach(
  table: 'user_roles' | 'user_permissions' | 'role_permissions',
  cols: Record<string, number | string>,
): Promise<void> {
  let q = db.deleteFrom(table)
  for (const [k, v] of Object.entries(cols))
    q = q.where(k as never, '=', v)
  await q.execute()
}

async function probeUserRolesScopeColumn(): Promise<boolean> {
  return await tableHasColumn('user_roles', 'scope_key', db.primary)
}

async function pivotDetachAll(
  table: 'user_roles' | 'user_permissions' | 'role_permissions',
  column: 'user_id' | 'role_id',
  value: number,
): Promise<void> {
  await (db.deleteFrom(table)).where(column, '=', value).execute()
}

async function pivotSync(
  table: 'user_roles' | 'user_permissions' | 'role_permissions',
  ownerColumn: 'user_id' | 'role_id',
  ownerId: number,
  targetColumn: 'role_id' | 'permission_id',
  targetIds: number[],
): Promise<void> {
  // Replace-all semantics: drop existing rows for the owner, then bulk
  // insert the new set. Wrapped in a transaction so a crash between
  // the DELETE and the INSERT (process killed mid-call, DB connection
  // dropped, etc.) doesn't leave the user with zero roles/permissions
  // — that's a privilege wipe (admin silently demoted to anonymous)
  // not a sync-in-progress state. See stacksjs/stacks#1860 H-7.
  //
  // Dedupe so the same id passed twice in `syncUserRoles` doesn't trip
  // the composite PK on the second row in a multi-row INSERT.
  const unique = Array.from(new Set(targetIds))

  await db.transaction(async (rawTrx) => {
    // bun-query-builder's transaction callback yields a `QueryBuilder<DB>`
    // whose chained methods are typed optional. Mirror the shape of the
    // top-level `db` proxy so the chains type-check identically.
    const trx = rawTrx as unknown as typeof db
    await (trx.deleteFrom(table)).where(ownerColumn, '=', ownerId).execute()
    if (unique.length === 0) return

    const rows = unique.map(id => ({ [ownerColumn]: ownerId, [targetColumn]: id }))

    try {
      await (trx.insertInto(table)).values(rows).execute()
    }
    catch (err) {
      // Concurrent sync race; fall back to one-by-one with idempotent attach
      // inside the same transaction so a partial-success still rolls back
      // cleanly if a later iteration throws.
      swallowDuplicate(err)

      for (const id of unique) {
        try {
          await (trx.insertInto(table)).values({ [ownerColumn]: ownerId, [targetColumn]: id }).execute()
        }
        catch (innerErr) {
          swallowDuplicate(innerErr)
        }
      }
    }
  })
}

interface RbacSchemaCache {
  scopeColumnPromise: Promise<boolean> | null
  roleTablesReady: boolean
  permissionTablesReady: boolean
  rolePermissionTablesReady: boolean
}

const rbacSchemaCacheByScope = new WeakMap<object, RbacSchemaCache>()

function getRbacSchemaCache(): RbacSchemaCache {
  const scope = databaseConnectionScope()
  let cache = rbacSchemaCacheByScope.get(scope)

  if (!cache) {
    cache = {
      scopeColumnPromise: null,
      roleTablesReady: false,
      permissionTablesReady: false,
      rolePermissionTablesReady: false,
    }
    rbacSchemaCacheByScope.set(scope, cache)
  }

  return cache
}

export function createBqbRbacStore(): RbacStore {
  // Cache schema readiness per database connection scope so repeated
  // `createBqbRbacStore()` calls do not re-run PRAGMA / information_schema
  // probes on every authorization check while still resetting automatically
  // when a new database connection (e.g. disposable test DB) is bound.
  const hasUserRolesScopeColumn = (): Promise<boolean> => {
    const cache = getRbacSchemaCache()

    if (!cache.scopeColumnPromise) {
      cache.scopeColumnPromise = probeUserRolesScopeColumn().then((exists) => {
        if (!exists)
          cache.scopeColumnPromise = null
        return exists
      }).catch((error) => {
        cache.scopeColumnPromise = null
        throw error
      })
    }
    return cache.scopeColumnPromise
  }

  const hasRoleTables = async (): Promise<boolean> => {
    const cache = getRbacSchemaCache()
    if (cache.roleTablesReady)
      return true

    const [hasRoles, hasUserRoles] = await Promise.all([
      tableExists('roles', db.primary),
      tableExists('user_roles', db.primary),
    ])

    if (hasRoles && hasUserRoles) {
      cache.roleTablesReady = true
      return true
    }

    return false
  }

  const hasPermissionTables = async (): Promise<boolean> => {
    const cache = getRbacSchemaCache()
    if (cache.permissionTablesReady)
      return true

    const [hasPerms, hasUserPerms] = await Promise.all([
      tableExists('permissions', db.primary),
      tableExists('user_permissions', db.primary),
    ])

    if (hasPerms && hasUserPerms) {
      cache.permissionTablesReady = true
      return true
    }

    return false
  }

  const hasRolePermissionTables = async (): Promise<boolean> => {
    const cache = getRbacSchemaCache()
    if (cache.rolePermissionTablesReady)
      return true

    const [hasPerms, hasRolePerms, hasRolesAndUsers] = await Promise.all([
      tableExists('permissions', db.primary),
      tableExists('role_permissions', db.primary),
      hasRoleTables(),
    ])

    if (hasPerms && hasRolePerms && hasRolesAndUsers) {
      cache.rolePermissionTablesReady = true
      return true
    }

    return false
  }

  const requireScopeColumn = async (): Promise<void> => {
    if (!await hasUserRolesScopeColumn()) {
      throw new Error(
        '[rbac] Scoped roles require the `user_roles.scope_key` column. Run database migrations before assigning or querying scoped roles.',
      )
    }
  }

  const findRolesByIds = async (ids: number[]): Promise<RoleRecord[]> => {
    const uniqueIds = Array.from(new Set(ids))
    if (uniqueIds.length === 0)
      return []

    const rows: Array<Record<string, unknown>> = await (db.primary.selectFrom('roles'))
      .select(['id', 'name', 'guard_name', 'description', 'created_at', 'updated_at'])
      .where('id', 'in', uniqueIds)
      .orderBy('id', 'asc')
      .execute()
    return rows.map(r => toRecord<RoleRecord>(r)!).filter(Boolean)
  }

  return {
    // ─── Roles ────────────────────────────────────────────────────────

    async findRoleByName(name: string, guardName: string = 'web'): Promise<RoleRecord | null> {
      const row = await (db.primary.selectFrom('roles'))
        .select(['id', 'name', 'guard_name', 'description', 'created_at', 'updated_at'])
        .where('name', '=', name)
        .where('guard_name', '=', guardName)
        .limit(1)
        .executeTakeFirst()
      return toRecord<RoleRecord>(row)
    },

    async findRoleById(id: number): Promise<RoleRecord | null> {
      const row = await (db.primary.selectFrom('roles'))
        .select(['id', 'name', 'guard_name', 'description', 'created_at', 'updated_at'])
        .where('id', '=', id)
        .limit(1)
        .executeTakeFirst()
      return toRecord<RoleRecord>(row)
    },

    findRolesByIds,

    async createRole(name: string, guardName: string = 'web', description?: string): Promise<RoleRecord> {
      return (await insertAndFetch('roles', name, guardName, description)) as RoleRecord
    },

    async deleteRole(id: number): Promise<void> {
      // Cascade-clean the pivots atomically so a deleted role never leaves
      // orphan rows in `user_roles` / `role_permissions`.
      const audit = identityAuditEnabled()
      await db.transaction(async (trx) => {
        const before = audit ? await lockRow(trx, 'roles', { id }) : undefined
        await trx.deleteFrom('user_roles').where('role_id', '=', id).execute()
        await trx.deleteFrom('role_permissions').where('role_id', '=', id).execute()
        await trx.deleteFrom('roles').where('id', '=', id).execute()
        if (before) await recordModelAudit('Role', id, before, null)
      })
    },

    async getAllRoles(guardName?: string): Promise<RoleRecord[]> {
      let q = (db.primary.selectFrom('roles')).select(['id', 'name', 'guard_name', 'description', 'created_at', 'updated_at'])
      if (guardName)
        q = q.where('guard_name', '=', guardName)
      const rows: Array<Record<string, unknown>> = await q.orderBy('id', 'asc').execute()
      return rows.map(r => toRecord<RoleRecord>(r)!).filter(Boolean)
    },

    // ─── Permissions ──────────────────────────────────────────────────

    async findPermissionByName(name: string, guardName: string = 'web'): Promise<PermissionRecord | null> {
      const row = await (db.primary.selectFrom('permissions'))
        .select(['id', 'name', 'guard_name', 'description', 'created_at', 'updated_at'])
        .where('name', '=', name)
        .where('guard_name', '=', guardName)
        .limit(1)
        .executeTakeFirst()
      return toRecord<PermissionRecord>(row)
    },

    async findPermissionById(id: number): Promise<PermissionRecord | null> {
      const row = await (db.primary.selectFrom('permissions'))
        .select(['id', 'name', 'guard_name', 'description', 'created_at', 'updated_at'])
        .where('id', '=', id)
        .limit(1)
        .executeTakeFirst()
      return toRecord<PermissionRecord>(row)
    },

    async createPermission(name: string, guardName: string = 'web', description?: string): Promise<PermissionRecord> {
      return (await insertAndFetch('permissions', name, guardName, description)) as PermissionRecord
    },

    async deletePermission(id: number): Promise<void> {
      const audit = identityAuditEnabled()
      await db.transaction(async (trx) => {
        const before = audit ? await lockRow(trx, 'permissions', { id }) : undefined
        await trx.deleteFrom('user_permissions').where('permission_id', '=', id).execute()
        await trx.deleteFrom('role_permissions').where('permission_id', '=', id).execute()
        await trx.deleteFrom('permissions').where('id', '=', id).execute()
        if (before) await recordModelAudit('Permission', id, before, null)
      })
    },

    async getAllPermissions(guardName?: string): Promise<PermissionRecord[]> {
      let q = (db.primary.selectFrom('permissions')).select(['id', 'name', 'guard_name', 'description', 'created_at', 'updated_at'])
      if (guardName)
        q = q.where('guard_name', '=', guardName)
      const rows: Array<Record<string, unknown>> = await q.orderBy('id', 'asc').execute()
      return rows.map(r => toRecord<PermissionRecord>(r)!).filter(Boolean)
    },

    // ─── User-Role pivot ──────────────────────────────────────────────

    async getUserRoles(userId: number): Promise<RoleRecord[]> {
      if (!await hasRoleTables())
        return []

      // INNER JOIN so deleted-but-still-referenced roles don't surface
      // as half-empty rows. `selectAllRelations` or aliased `selectAll`
      // would also work, but the explicit column list keeps the result
      // shape obvious.
      //
      // Two bqb API contracts to keep in mind:
      //   1. `innerJoin(table, onLeft, op, onRight)` is FOUR-arg —
      //      the `'='` is not optional. The prior 3-arg form silently
      //      compiled to `ON onLeft onRight undefined`, which SQLite
      //      rejects with `near "<table>": syntax error`.
      //   2. `.select(['a','b'])` (array) accumulates a multi-column
      //      SELECT in one call. Chained `.select('a').select('b')`
      //      REPLACES the SELECT clause each time — only the last
      //      column survives. Array form is the correct shape when
      //      you want >1 column.
      const hasScope = await hasUserRolesScopeColumn()
      const cols = [
        'roles.id as id',
        'roles.name as name',
        'roles.guard_name as guard_name',
        'roles.description as description',
        'roles.created_at as created_at',
        'roles.updated_at as updated_at',
        ...(hasScope ? ['user_roles.scope_key as scope_key'] : []),
      ]
      const rows: Array<Record<string, unknown>> = await (db.primary.selectFrom('roles'))
        .innerJoin('user_roles', 'user_roles.role_id', '=', 'roles.id')
        .select(cols)
        .where('user_roles.user_id', '=', userId)
        .orderBy('roles.id', 'asc')
        .execute()
      const filtered = hasScope
        ? rows.filter(r => r.scope_key == null || String(r.scope_key) === '')
        : rows
      return filtered.map(r => toRecord<RoleRecord>(r)!).filter(Boolean)
    },

    async assignRoleToUser(userId: number, roleId: number): Promise<void> {
      const hasScope = await hasUserRolesScopeColumn()
      if (!hasScope)
        return pivotAttach('user_roles', { user_id: userId, role_id: roleId })

      // Check both `scope_key = ''` and `scope_key IS NULL` for unscoped existence
      const existingRows: Array<Record<string, unknown>> = await db.primary.selectFrom('user_roles')
        .select(['user_id', 'scope_key'])
        .where('user_id', '=', userId)
        .where('role_id', '=', roleId)
        .execute()
      if (existingRows.some(r => r.scope_key == null || String(r.scope_key) === ''))
        return

      try {
        await db.insertInto('user_roles').values({ user_id: userId, role_id: roleId, scope_key: '' } as Record<string, unknown>).execute()
      }
      catch (err) {
        swallowDuplicate(err)
      }
    },

    async removeRoleFromUser(userId: number, roleId: number): Promise<void> {
      const hasScope = await hasUserRolesScopeColumn()
      if (!hasScope)
        return pivotDetach('user_roles', { user_id: userId, role_id: roleId })

      await db.deleteFrom('user_roles').where('user_id', '=', userId).where('role_id', '=', roleId).where('scope_key' as never, '=', '').execute()
      await db.deleteFrom('user_roles').where('user_id', '=', userId).where('role_id', '=', roleId).where('scope_key' as never, 'is', null).execute()
    },

    async removeAllRolesFromUser(userId: number): Promise<void> {
      const hasScope = await hasUserRolesScopeColumn()
      if (!hasScope)
        return pivotDetachAll('user_roles', 'user_id', userId)

      await db.deleteFrom('user_roles').where('user_id', '=', userId).where('scope_key' as never, '=', '').execute()
      await db.deleteFrom('user_roles').where('user_id', '=', userId).where('scope_key' as never, 'is', null).execute()
    },

    async syncUserRoles(userId: number, roleIds: number[]): Promise<void> {
      const hasScope = await hasUserRolesScopeColumn()
      if (!hasScope)
        return pivotSync('user_roles', 'user_id', userId, 'role_id', roleIds)

      const unique = Array.from(new Set(roleIds))
      await db.transaction(async (rawTrx) => {
        const trx = rawTrx as unknown as typeof db
        await trx.deleteFrom('user_roles').where('user_id', '=', userId).where('scope_key' as never, '=', '').execute()
        await trx.deleteFrom('user_roles').where('user_id', '=', userId).where('scope_key' as never, 'is', null).execute()
        if (unique.length === 0) return

        const rows = unique.map(id => ({ user_id: userId, role_id: id, scope_key: '' }))

        try {
          await trx.insertInto('user_roles').values(rows as unknown as Record<string, unknown>[]).execute()
        }
        catch (err) {
          swallowDuplicate(err)

          for (const id of unique) {
            try {
              await trx.insertInto('user_roles').values({ user_id: userId, role_id: id, scope_key: '' } as Record<string, unknown>).execute()
            }
            catch (innerErr) {
              swallowDuplicate(innerErr)
            }
          }
        }
      })
    },

    // ─── Scoped User-Role pivot (team / tenant) ───────────────────────

    async getScopedUserRoles(userId: number, scopeKey: string): Promise<RoleRecord[]> {
      await requireScopeColumn()
      const rows: Array<Record<string, unknown>> = await (db.primary.selectFrom('roles'))
        .innerJoin('user_roles', 'user_roles.role_id', '=', 'roles.id')
        .select([
          'roles.id as id',
          'roles.name as name',
          'roles.guard_name as guard_name',
          'roles.description as description',
          'roles.created_at as created_at',
          'roles.updated_at as updated_at',
        ])
        .where('user_roles.user_id', '=', userId)
        .where('user_roles.scope_key', '=', scopeKey)
        .orderBy('roles.id', 'asc')
        .execute()
      return rows.map(r => toRecord<RoleRecord>(r)!).filter(Boolean)
    },

    async assignScopedRoleToUser(userId: number, roleId: number, scopeKey: string): Promise<void> {
      await requireScopeColumn()
      await pivotAttach('user_roles', { user_id: userId, role_id: roleId, scope_key: scopeKey })
    },

    async removeScopedRoleFromUser(userId: number, roleId: number, scopeKey: string): Promise<void> {
      await requireScopeColumn()
      await pivotDetach('user_roles', { user_id: userId, role_id: roleId, scope_key: scopeKey })
    },

    async removeAllScopedRolesFromUser(userId: number, scopeKey: string): Promise<void> {
      await requireScopeColumn()
      await db.deleteFrom('user_roles')
        .where('user_id', '=', userId)
        .where('scope_key' as never, '=', scopeKey)
        .execute()
    },

    // ─── User-Permission pivot ────────────────────────────────────────

    async getUserPermissions(userId: number): Promise<PermissionRecord[]> {
      const [canDirect, canViaRoles] = await Promise.all([
        hasPermissionTables(),
        hasRolePermissionTables(),
      ])
      if (!canDirect && !canViaRoles)
        return []

      // Use two indexed INNER JOIN queries (direct grants + role-derived grants)
      // instead of a 5-table LEFT JOIN that causes cartesian row blowup.
      const hasScope = canViaRoles ? await hasUserRolesScopeColumn() : false
      const baseCols = [
        'permissions.id as id',
        'permissions.name as name',
        'permissions.guard_name as guard_name',
        'permissions.description as description',
        'permissions.created_at as created_at',
        'permissions.updated_at as updated_at',
      ]

      const [directRows, roleRows] = await Promise.all([
        canDirect
          ? (db.primary.selectFrom('permissions'))
              .innerJoin('user_permissions', 'user_permissions.permission_id', '=', 'permissions.id')
              .select(baseCols)
              .where('user_permissions.user_id', '=', userId)
              .execute() as Promise<Array<Record<string, unknown>>>
          : Promise.resolve([] as Array<Record<string, unknown>>),
        canViaRoles
          ? (db.primary.selectFrom('permissions'))
              .innerJoin('role_permissions', 'role_permissions.permission_id', '=', 'permissions.id')
              .innerJoin('user_roles', 'user_roles.role_id', '=', 'role_permissions.role_id')
              .innerJoin('roles', 'roles.id', '=', 'user_roles.role_id')
              .select(hasScope ? [...baseCols, 'user_roles.scope_key as role_scope_key'] : baseCols)
              .where('user_roles.user_id', '=', userId)
              .execute() as Promise<Array<Record<string, unknown>>>
          : Promise.resolve([] as Array<Record<string, unknown>>),
      ])

      const byId = new Map<number, PermissionRecord>()

      for (const row of directRows) {
        const record = toRecord<PermissionRecord>(row)

        if (record && !byId.has(record.id)) {
          byId.set(record.id, record)
        }
      }

      for (const row of roleRows) {
        if (hasScope && row.role_scope_key != null && String(row.role_scope_key) !== '')
          continue

        const record = toRecord<PermissionRecord>(row)

        if (record && !byId.has(record.id)) {
          byId.set(record.id, record)
        }
      }

      return Array.from(byId.values()).sort((a, b) => a.id - b.id)
    },

    async getUserDirectPermissions(userId: number): Promise<PermissionRecord[]> {
      if (!await hasPermissionTables())
        return []

      // See `getUserRoles` above for the bqb API contracts on
      // `innerJoin(..., '=', ...)` and array-form `.select([])`.
      const rows: Array<Record<string, unknown>> = await (db.primary.selectFrom('permissions'))
        .innerJoin('user_permissions', 'user_permissions.permission_id', '=', 'permissions.id')
        .select([
          'permissions.id as id',
          'permissions.name as name',
          'permissions.guard_name as guard_name',
          'permissions.description as description',
          'permissions.created_at as created_at',
          'permissions.updated_at as updated_at',
        ])
        .where('user_permissions.user_id', '=', userId)
        .orderBy('permissions.id', 'asc')
        .execute()
      return rows.map(r => toRecord<PermissionRecord>(r)!).filter(Boolean)
    },

    assignPermissionToUser(userId: number, permissionId: number): Promise<void> {
      return pivotAttach('user_permissions', { user_id: userId, permission_id: permissionId })
    },

    removePermissionFromUser(userId: number, permissionId: number): Promise<void> {
      return pivotDetach('user_permissions', { user_id: userId, permission_id: permissionId })
    },

    removeAllPermissionsFromUser(userId: number): Promise<void> {
      return pivotDetachAll('user_permissions', 'user_id', userId)
    },

    syncUserPermissions(userId: number, permissionIds: number[]): Promise<void> {
      return pivotSync('user_permissions', 'user_id', userId, 'permission_id', permissionIds)
    },

    // ─── Role-Permission pivot ────────────────────────────────────────

    async getRolePermissions(roleId: number): Promise<PermissionRecord[]> {
      // See `getUserRoles` above for the bqb API contracts on
      // `innerJoin(..., '=', ...)` and array-form `.select([])`.
      const rows: Array<Record<string, unknown>> = await (db.primary.selectFrom('permissions'))
        .innerJoin('role_permissions', 'role_permissions.permission_id', '=', 'permissions.id')
        .select([
          'permissions.id as id',
          'permissions.name as name',
          'permissions.guard_name as guard_name',
          'permissions.description as description',
          'permissions.created_at as created_at',
          'permissions.updated_at as updated_at',
        ])
        .where('role_permissions.role_id', '=', roleId)
        .orderBy('permissions.id', 'asc')
        .execute()
      return rows.map(r => toRecord<PermissionRecord>(r)!).filter(Boolean)
    },

    async getPermissionsForRoles(roleIds: number[]): Promise<PermissionRecord[]> {
      const uniqueIds = Array.from(new Set(roleIds))
      if (uniqueIds.length === 0)
        return []

      const rows: Array<Record<string, unknown>> = await (db.primary.selectFrom('permissions'))
        .innerJoin('role_permissions', 'role_permissions.permission_id', '=', 'permissions.id')
        .select([
          'permissions.id as id',
          'permissions.name as name',
          'permissions.guard_name as guard_name',
          'permissions.description as description',
          'permissions.created_at as created_at',
          'permissions.updated_at as updated_at',
        ])
        .where('role_permissions.role_id', 'in', uniqueIds)
        .orderBy('permissions.id', 'asc')
        .execute()
      const seen = new Set<number>()
      const out: PermissionRecord[] = []

      for (const row of rows) {
        const record = toRecord<PermissionRecord>(row)

        if (record && !seen.has(record.id)) {
          seen.add(record.id)
          out.push(record)
        }
      }

      return out
    },

    assignPermissionToRole(roleId: number, permissionId: number): Promise<void> {
      return pivotAttach('role_permissions', { role_id: roleId, permission_id: permissionId })
    },

    removePermissionFromRole(roleId: number, permissionId: number): Promise<void> {
      return pivotDetach('role_permissions', { role_id: roleId, permission_id: permissionId })
    },

    syncRolePermissions(roleId: number, permissionIds: number[]): Promise<void> {
      return pivotSync('role_permissions', 'role_id', roleId, 'permission_id', permissionIds)
    },
  }
}
