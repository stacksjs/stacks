/**
 * Role-Based Access Control (RBAC)
 *
 * Provides a complete RBAC system with roles, permissions,
 * and helper functions for checking user access.
 *
 * @example
 * import { hasRole, hasPermission, assignRole } from '@stacksjs/auth'
 *
 * if (await hasRole(user, 'admin')) { ... }
 * await assignRole(userId, 'editor')
 */
import type { GateUser } from './gate'
import { config } from '@stacksjs/config'

// The signed-in user, as `Gate` receives it.
type UserModel = GateUser

export interface RoleRecord {
  id: number
  name: string
  guard_name: string
  description?: string
  created_at?: string
  updated_at?: string
}

export interface PermissionRecord {
  id: number
  name: string
  guard_name: string
  description?: string
  created_at?: string
  updated_at?: string
}

export type RbacEntity = 'permission' | 'role'

export class RbacEntityNotFoundError extends Error {
  constructor(
    public readonly entity: RbacEntity,
    public readonly value: string,
    public readonly guardName: string,
  ) {
    const label = entity === 'role' ? 'Role' : 'Permission'
    super(`${label} '${value}' not found.`)
    this.name = 'RbacEntityNotFoundError'
  }
}

export interface RolePermissionPivot {
  role_id: number
  permission_id: number
  created_at?: string
}

export interface UserRolePivot {
  user_id: number
  role_id: number
  created_at?: string
}

export interface UserPermissionPivot {
  user_id: number
  permission_id: number
  created_at?: string
}

/**
 * FIFO-bounded Map. Wraps Map with a hard size cap; on overflow, the
 * oldest entry (Map insertion order) is evicted. Used for the RBAC
 * per-user caches because the previous unbounded `Map<number, ...>`
 * grew without limit across the process lifetime — a long-running
 * server serving many distinct users would OOM eventually
 * (stacksjs/stacks#1860 M-5). Same shape as `BoundedMap` in
 * `@stacksjs/router/stacks-router.ts`.
 */
class BoundedMap<K, V> {
  private map = new Map<K, { value: V, expiresAt: number }>()

  constructor(private readonly max: number) {}

  get(key: K): V | undefined {
    const entry = this.map.get(key)
    if (!entry) return undefined
    if (entry.expiresAt <= Date.now()) {
      this.map.delete(key)
      return undefined
    }
    return entry.value
  }

  has(key: K): boolean {
    return this.get(key) !== undefined
  }

  set(key: K, value: V): this {
    const ttl = rbacCacheTtl()
    // A TTL of zero turns caching off: nothing is kept to go stale.
    if (ttl <= 0) return this
    if (this.map.has(key)) this.map.delete(key)
    this.map.set(key, { value, expiresAt: Date.now() + ttl })
    if (this.map.size > this.max) {
      const oldest = this.map.keys().next().value
      if (oldest !== undefined) this.map.delete(oldest)
    }
    return this
  }

  /** An invalidation: also tells every read in flight not to cache what it read. */
  delete(key: K): boolean {
    generation++
    return this.map.delete(key)
  }

  clear(): void {
    generation++
    this.map.clear()
  }
}

/**
 * Bumped by every invalidation.
 *
 * A read snapshots it before going to the store and caches what it got only
 * if it has not moved. Without this, a revoke that landed while a read was in
 * flight deleted an entry that was not there yet, and the read then cached
 * the permission the revoke had just removed - with no expiry, so
 * `hasPermission` said yes until something else touched that user.
 */
let generation = 0

/** How long a cached role or permission set is trusted, in milliseconds. */
function rbacCacheTtl(): number {
  const configured = Number(config.auth?.rbacCacheTtl)
  return Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_RBAC_CACHE_TTL_MS
}

/**
 * The cache is per process, so a revoke made by one worker is invisible to
 * the others until their entries expire. They never did; this bounds it.
 */
const DEFAULT_RBAC_CACHE_TTL_MS = 30_000

/**
 * Soft cap on per-user role/permission caches. 10k active users with
 * cached lookups covers any realistic small-to-mid app; larger
 * deployments should rely on the underlying store's own
 * indexing/caching anyway.
 */
const RBAC_USER_CACHE_MAX = 10_000

/**
 * In-memory role/permission cache for performance.
 * Call `flushRbacCache()` after modifying roles/permissions.
 */
const cache = {
  userRoles: new BoundedMap<number, RoleRecord[]>(RBAC_USER_CACHE_MAX),
  userPermissions: new BoundedMap<number, PermissionRecord[]>(RBAC_USER_CACHE_MAX),
  rolePermissions: new BoundedMap<number, PermissionRecord[]>(RBAC_USER_CACHE_MAX),
  roles: new BoundedMap<string, RoleRecord>(RBAC_USER_CACHE_MAX),
  permissions: new BoundedMap<string, PermissionRecord>(RBAC_USER_CACHE_MAX),
}

/**
 * RBAC database adapter interface.
 * Implement this to connect RBAC to your database layer.
 */
export interface RbacStore {
  // Role operations
  findRoleByName(name: string, guardName?: string): Promise<RoleRecord | null>
  findRoleById(id: number): Promise<RoleRecord | null>
  createRole(name: string, guardName?: string, description?: string): Promise<RoleRecord>
  deleteRole(id: number): Promise<void>
  getAllRoles(guardName?: string): Promise<RoleRecord[]>

  // Permission operations
  findPermissionByName(name: string, guardName?: string): Promise<PermissionRecord | null>
  findPermissionById(id: number): Promise<PermissionRecord | null>
  createPermission(name: string, guardName?: string, description?: string): Promise<PermissionRecord>
  deletePermission(id: number): Promise<void>
  getAllPermissions(guardName?: string): Promise<PermissionRecord[]>

  // User-Role operations
  getUserRoles(userId: number): Promise<RoleRecord[]>
  assignRoleToUser(userId: number, roleId: number): Promise<void>
  removeRoleFromUser(userId: number, roleId: number): Promise<void>
  removeAllRolesFromUser(userId: number): Promise<void>
  syncUserRoles(userId: number, roleIds: number[]): Promise<void>

  // User-Permission operations (direct)
  /** Optional set-based fast path for direct and role-derived permissions. */
  getUserPermissions?(userId: number): Promise<PermissionRecord[]>
  getUserDirectPermissions(userId: number): Promise<PermissionRecord[]>
  assignPermissionToUser(userId: number, permissionId: number): Promise<void>
  removePermissionFromUser(userId: number, permissionId: number): Promise<void>
  removeAllPermissionsFromUser(userId: number): Promise<void>
  syncUserPermissions(userId: number, permissionIds: number[]): Promise<void>

  // Role-Permission operations
  getRolePermissions(roleId: number): Promise<PermissionRecord[]>
  assignPermissionToRole(roleId: number, permissionId: number): Promise<void>
  removePermissionFromRole(roleId: number, permissionId: number): Promise<void>
  syncRolePermissions(roleId: number, permissionIds: number[]): Promise<void>
}

let store: RbacStore | null = null

/**
 * Set the RBAC store implementation
 */
export function setRbacStore(rbacStore: RbacStore): void {
  store = rbacStore
  flushRbacCache()
}

/**
 * Get the current RBAC store, installing the database-backed default the
 * first time one is needed.
 *
 * Nothing in the framework called `setRbacStore()` outside of tests, so every
 * RBAC entry point threw "RBAC store not configured" on a fresh install —
 * including the shipped `buddy seed:roles` command, which could therefore
 * never succeed. Requiring each caller to wire the only real implementation
 * is a footgun, not a choice; an explicit `setRbacStore()` still wins, which
 * is what test suites use to swap in an in-memory double.
 *
 * Loaded through `require` rather than a top-level import so the query-builder
 * dependency stays out of the module graph for consumers that only import RBAC
 * types, and so an explicitly-set store never pays for it at all.
 */
function getStore(): RbacStore {
  if (!store) {
    // eslint-disable-next-line ts/no-require-imports
    const { createBqbRbacStore } = require('./rbac-store-bqb') as typeof import('./rbac-store-bqb')
    store = createBqbRbacStore()
  }
  return store
}

/**
 * Flush the RBAC cache
 */
export function flushRbacCache(): void {
  cache.userRoles.clear()
  cache.userPermissions.clear()
  cache.rolePermissions.clear()
  cache.roles.clear()
  cache.permissions.clear()
}

// ─── Helper to get user ID ─────────────────────────────────────

function getUserId(user: UserModel | { id: number } | number): number {
  if (typeof user === 'number') {
    if (!Number.isFinite(user) || user <= 0)
      throw new TypeError('RBAC user id must be a positive number')
    return user
  }
  const raw = (user as { id?: unknown }).id

  /*
   * Coerce, then validate.
   *
   * This required `typeof id === 'number'`, which made RBAC unusable on
   * Postgres: `users.id` is BIGSERIAL and `bun:sql` returns it as a STRING, so
   * every call carrying a user loaded from the database threw - `hasRole`,
   * `hasAnyRole`, `hasPermission`, `assignRole`, `syncRoles`, all of them
   * (stacksjs/stacks#2562).
   *
   * The guard's original reason still holds and is preserved: an `undefined`
   * id must never collapse into a shared cache slot where every such user
   * would read the same roles (stacksjs/stacks#1860 M-6). That argument is
   * about nullish and nonsense ids, not about "125".
   *
   * Only number, string and bigint are coerced. `Number()` would happily turn
   * `true` into 1 and `['125']` into 125, and an id arriving as either of
   * those is a bug worth surfacing rather than silently authorising against
   * user 1.
   */
  if (typeof raw !== 'number' && typeof raw !== 'string' && typeof raw !== 'bigint')
    throw new TypeError(`RBAC user id must be a positive number, got ${typeof raw} (${String(raw)})`)

  const id = Number(raw)
  if (!Number.isInteger(id) || id <= 0)
    throw new TypeError(`RBAC user id must be a positive number, got ${typeof raw} (${String(raw)})`)

  // Above Number.MAX_SAFE_INTEGER two distinct BIGSERIAL ids can round to the
  // same double, which would share a cache slot - the exact failure #1860 M-6
  // exists to prevent, arriving by a different route.
  if (!Number.isSafeInteger(id))
    throw new TypeError(`RBAC user id exceeds the safe integer range, got ${String(raw)}`)

  return id
}

// ─── Role Management ────────────────────────────────────────────

/**
 * Create a new role
 */
export async function createRole(name: string, guardName: string = 'web', description?: string): Promise<RoleRecord> {
  const role = await getStore().createRole(name, guardName, description)
  cache.roles.set(`${name}:${guardName}`, role)
  return role
}

/**
 * Find a role by name
 */
export async function findRole(name: string, guardName: string = 'web'): Promise<RoleRecord | null> {
  const cacheKey = `${name}:${guardName}`
  const cachedRole = cache.roles.get(cacheKey)
  if (cachedRole) return cachedRole
  const observed = generation

  const role = await getStore().findRoleByName(name, guardName)
  if (role && observed === generation) cache.roles.set(cacheKey, role)
  return role
}

/**
 * Delete a role
 */
export async function deleteRole(name: string, guardName: string = 'web'): Promise<void> {
  const role = await findRole(name, guardName)
  if (role) {
    await getStore().deleteRole(role.id)
    cache.roles.delete(`${name}:${guardName}`)
    flushRbacCache()
  }
}

/**
 * Get all roles
 */
export async function getAllRoles(guardName?: string): Promise<RoleRecord[]> {
  return getStore().getAllRoles(guardName)
}

// ─── Permission Management ──────────────────────────────────────

/**
 * Create a new permission
 */
export async function createPermission(name: string, guardName: string = 'web', description?: string): Promise<PermissionRecord> {
  const permission = await getStore().createPermission(name, guardName, description)
  cache.permissions.set(`${name}:${guardName}`, permission)
  return permission
}

/**
 * Find a permission by name
 */
export async function findPermission(name: string, guardName: string = 'web'): Promise<PermissionRecord | null> {
  const cacheKey = `${name}:${guardName}`
  const cachedPermission = cache.permissions.get(cacheKey)
  if (cachedPermission) return cachedPermission
  const observed = generation

  const permission = await getStore().findPermissionByName(name, guardName)
  if (permission && observed === generation) cache.permissions.set(cacheKey, permission)
  return permission
}

/**
 * Delete a permission
 */
export async function deletePermission(name: string, guardName: string = 'web'): Promise<void> {
  const permission = await findPermission(name, guardName)
  if (permission) {
    await getStore().deletePermission(permission.id)
    cache.permissions.delete(`${name}:${guardName}`)
    flushRbacCache()
  }
}

/**
 * Get all permissions
 */
export async function getAllPermissions(guardName?: string): Promise<PermissionRecord[]> {
  return getStore().getAllPermissions(guardName)
}

// ─── User-Role Operations ───────────────────────────────────────

/**
 * Get all roles for a user
 */
export async function getUserRoles(user: UserModel | { id: number } | number): Promise<RoleRecord[]> {
  const userId = getUserId(user)

  const cached = cache.userRoles.get(userId)
  if (cached) return cached

  const observed = generation
  const roles = await getStore().getUserRoles(userId)
  if (observed === generation) cache.userRoles.set(userId, roles)
  return roles
}

/**
 * Assign a role to a user
 */
export async function assignRole(user: UserModel | { id: number } | number, roleName: string, guardName: string = 'web'): Promise<void> {
  const userId = getUserId(user)
  const role = await findRole(roleName, guardName)
  if (!role) throw new RbacEntityNotFoundError('role', roleName, guardName)

  await getStore().assignRoleToUser(userId, role.id)
  cache.userRoles.delete(userId)
  cache.userPermissions.delete(userId)
}

/**
 * Remove a role from a user
 */
export async function removeRole(user: UserModel | { id: number } | number, roleName: string, guardName: string = 'web'): Promise<void> {
  const userId = getUserId(user)
  const role = await findRole(roleName, guardName)
  if (!role) return

  await getStore().removeRoleFromUser(userId, role.id)
  cache.userRoles.delete(userId)
  cache.userPermissions.delete(userId)
}

/**
 * Remove all roles from a user
 */
export async function removeAllRoles(user: UserModel | { id: number } | number): Promise<void> {
  const userId = getUserId(user)
  await getStore().removeAllRolesFromUser(userId)
  cache.userRoles.delete(userId)
  cache.userPermissions.delete(userId)
}

/**
 * Sync roles for a user within one guard.
 *
 * Roles belonging to other guards are preserved. The previous implementation
 * resolved the requested names within `guardName`, then replaced the complete
 * pivot set, which silently removed assignments from every other guard.
 */
export async function syncRoles(user: UserModel | { id: number } | number, roleNames: string[], guardName: string = 'web'): Promise<void> {
  const userId = getUserId(user)
  // Bypass the process-local cache so roles assigned on another guard by a
  // sibling worker within the 30s cache window are never silently wiped.
  const currentRoles = await getStore().getUserRoles(userId)
  const preservedRoleIds = currentRoles
    .filter(role => role.guard_name !== guardName)
    .map(role => role.id)
  const roleIds: number[] = []

  for (const name of new Set(roleNames)) {
    const role = await findRole(name, guardName)
    if (!role) throw new RbacEntityNotFoundError('role', name, guardName)
    roleIds.push(role.id)
  }

  await getStore().syncUserRoles(userId, [...preservedRoleIds, ...roleIds])
  cache.userRoles.delete(userId)
  cache.userPermissions.delete(userId)
}

/**
 * Check if a user has a specific role
 */
export async function hasRole(user: UserModel | { id: number } | number, roleName: string, guardName: string = 'web'): Promise<boolean> {
  const roles = await getUserRoles(user)
  return roles.some(r => r.name === roleName && r.guard_name === guardName)
}

/**
 * Check a role against the store without the process-local RBAC cache.
 * Use for privileged operations that must observe revocation by another
 * worker immediately. Store errors propagate rather than granting access.
 */
export async function hasFreshRole(user: UserModel | { id: number } | number, roleName: string, guardName: string = 'web'): Promise<boolean> {
  const roles = await getStore().getUserRoles(getUserId(user))
  return roles.some(role => role.name === roleName && role.guard_name === guardName)
}

/**
 * Check if a user has any of the given roles
 */
export async function hasAnyRole(user: UserModel | { id: number } | number, roleNames: string[], guardName: string = 'web'): Promise<boolean> {
  const roles = await getUserRoles(user)
  return roleNames.some(name => roles.some(r => r.name === name && r.guard_name === guardName))
}

/**
 * Check if a user has all of the given roles
 */
export async function hasAllRoles(user: UserModel | { id: number } | number, roleNames: string[], guardName: string = 'web'): Promise<boolean> {
  if (roleNames.length === 0) return false
  const roles = await getUserRoles(user)
  return roleNames.every(name => roles.some(r => r.name === name && r.guard_name === guardName))
}

// ─── User-Permission Operations ─────────────────────────────────

/**
 * Get all permissions for a user (direct + via roles)
 */
export async function getUserPermissions(user: UserModel | { id: number } | number): Promise<PermissionRecord[]> {
  const userId = getUserId(user)

  const cached = cache.userPermissions.get(userId)
  if (cached) return cached

  const observed = generation
  const rbacStore = getStore()
  if ('getUserPermissions' in rbacStore && rbacStore.getUserPermissions) {
    const permissions = await rbacStore.getUserPermissions(userId)
    if (observed === generation) cache.userPermissions.set(userId, permissions)
    return permissions
  }

  const directPermissions = await rbacStore.getUserDirectPermissions(userId)
  const roles = await getUserRoles(user)

  const rolePermissions: PermissionRecord[] = []
  for (const role of roles) {
    const perms = await getRolePermissions(role.id)
    rolePermissions.push(...perms)
  }

  // Deduplicate by permission id
  const seen = new Set<number>()
  const allPermissions: PermissionRecord[] = []

  for (const perm of [...directPermissions, ...rolePermissions]) {
    if (!seen.has(perm.id)) {
      seen.add(perm.id)
      allPermissions.push(perm)
    }
  }

  if (observed === generation) cache.userPermissions.set(userId, allPermissions)
  return allPermissions
}

/**
 * Get the permissions given to a user directly, not through a role.
 *
 * An access review lists these apart from roles: a permission granted to one
 * person is the exception a reviewer is there to question. Read from the
 * store each time, not the cache, so the review sees what the database holds.
 */
export async function getUserDirectPermissions(user: UserModel | { id: number } | number): Promise<PermissionRecord[]> {
  return getStore().getUserDirectPermissions(getUserId(user))
}

/**
 * Give a direct permission to a user
 */
export async function givePermission(user: UserModel | { id: number } | number, permissionName: string, guardName: string = 'web'): Promise<void> {
  const userId = getUserId(user)
  const permission = await findPermission(permissionName, guardName)
  if (!permission) throw new RbacEntityNotFoundError('permission', permissionName, guardName)

  await getStore().assignPermissionToUser(userId, permission.id)
  cache.userPermissions.delete(userId)
}

/**
 * Revoke a direct permission from a user
 */
export async function revokePermission(user: UserModel | { id: number } | number, permissionName: string, guardName: string = 'web'): Promise<void> {
  const userId = getUserId(user)
  const permission = await findPermission(permissionName, guardName)
  if (!permission) return

  await getStore().removePermissionFromUser(userId, permission.id)
  cache.userPermissions.delete(userId)
}

/**
 * Revoke all direct permissions from a user
 */
export async function revokeAllPermissions(user: UserModel | { id: number } | number): Promise<void> {
  const userId = getUserId(user)
  await getStore().removeAllPermissionsFromUser(userId)
  cache.userPermissions.delete(userId)
}

/**
 * Sync direct permissions for a user within one guard.
 *
 * Direct permissions belonging to other guards are preserved.
 */
export async function syncPermissions(user: UserModel | { id: number } | number, permissionNames: string[], guardName: string = 'web'): Promise<void> {
  const userId = getUserId(user)
  const currentPermissions = await getStore().getUserDirectPermissions(userId)
  const preservedPermissionIds = currentPermissions
    .filter(permission => permission.guard_name !== guardName)
    .map(permission => permission.id)
  const permissionIds: number[] = []

  for (const name of new Set(permissionNames)) {
    const perm = await findPermission(name, guardName)
    if (!perm) throw new RbacEntityNotFoundError('permission', name, guardName)
    permissionIds.push(perm.id)
  }

  await getStore().syncUserPermissions(userId, [...preservedPermissionIds, ...permissionIds])
  cache.userPermissions.delete(userId)
}

/**
 * Check if a user has a specific permission (direct or via role)
 */
export async function hasPermission(user: UserModel | { id: number } | number, permissionName: string, guardName: string = 'web'): Promise<boolean> {
  const permissions = await getUserPermissions(user)
  return permissions.some(p => p.name === permissionName && p.guard_name === guardName)
}

/**
 * Check if a user has any of the given permissions
 */
export async function hasAnyPermission(user: UserModel | { id: number } | number, permissionNames: string[], guardName: string = 'web'): Promise<boolean> {
  const permissions = await getUserPermissions(user)
  return permissionNames.some(name => permissions.some(p => p.name === name && p.guard_name === guardName))
}

/**
 * Check if a user has all of the given permissions
 */
export async function hasAllPermissions(user: UserModel | { id: number } | number, permissionNames: string[], guardName: string = 'web'): Promise<boolean> {
  if (permissionNames.length === 0) return false
  const permissions = await getUserPermissions(user)
  return permissionNames.every(name => permissions.some(p => p.name === name && p.guard_name === guardName))
}

// ─── Role-Permission Operations ─────────────────────────────────

/**
 * Get all permissions for a role
 */
export async function getRolePermissions(roleId: number): Promise<PermissionRecord[]> {
  const cached = cache.rolePermissions.get(roleId)
  if (cached) return cached

  const observed = generation
  const permissions = await getStore().getRolePermissions(roleId)
  if (observed === generation) cache.rolePermissions.set(roleId, permissions)
  return permissions
}

/**
 * Assign a permission to a role
 */
export async function givePermissionToRole(roleName: string, permissionName: string, guardName: string = 'web'): Promise<void> {
  const role = await findRole(roleName, guardName)
  if (!role) throw new RbacEntityNotFoundError('role', roleName, guardName)

  const permission = await findPermission(permissionName, guardName)
  if (!permission) throw new RbacEntityNotFoundError('permission', permissionName, guardName)

  await getStore().assignPermissionToRole(role.id, permission.id)
  cache.rolePermissions.delete(role.id)
  // Flush user permission cache since role permissions changed
  cache.userPermissions.clear()
}

/**
 * Remove a permission from a role
 */
export async function revokePermissionFromRole(roleName: string, permissionName: string, guardName: string = 'web'): Promise<void> {
  const role = await findRole(roleName, guardName)
  if (!role) return

  const permission = await findPermission(permissionName, guardName)
  if (!permission) return

  await getStore().removePermissionFromRole(role.id, permission.id)
  cache.rolePermissions.delete(role.id)
  cache.userPermissions.clear()
}

/**
 * Sync permissions for a role
 */
export async function syncRolePermissions(roleName: string, permissionNames: string[], guardName: string = 'web'): Promise<void> {
  const role = await findRole(roleName, guardName)
  if (!role) throw new RbacEntityNotFoundError('role', roleName, guardName)

  const permissionIds: number[] = []
  for (const name of permissionNames) {
    const perm = await findPermission(name, guardName)
    if (!perm) throw new RbacEntityNotFoundError('permission', name, guardName)
    permissionIds.push(perm.id)
  }

  await getStore().syncRolePermissions(role.id, permissionIds)
  cache.rolePermissions.delete(role.id)
  cache.userPermissions.clear()
}

// ─── Authorizable Mixin (add to user objects) ───────────────────

export interface RbacMethods {
  hasRole(roleName: string, guardName?: string): Promise<boolean>
  hasAnyRole(roleNames: string[], guardName?: string): Promise<boolean>
  hasAllRoles(roleNames: string[], guardName?: string): Promise<boolean>
  hasPermission(permissionName: string, guardName?: string): Promise<boolean>
  hasAnyPermission(permissionNames: string[], guardName?: string): Promise<boolean>
  hasAllPermissions(permissionNames: string[], guardName?: string): Promise<boolean>
  getRoles(): Promise<RoleRecord[]>
  getPermissions(): Promise<PermissionRecord[]>
  assignRole(roleName: string, guardName?: string): Promise<void>
  removeRole(roleName: string, guardName?: string): Promise<void>
  syncRoles(roleNames: string[], guardName?: string): Promise<void>
  givePermission(permissionName: string, guardName?: string): Promise<void>
  revokePermission(permissionName: string, guardName?: string): Promise<void>
  syncPermissions(permissionNames: string[], guardName?: string): Promise<void>
}

/**
 * Add RBAC methods to a user object
 *
 * @example
 * const user = withRbac(authenticatedUser)
 * if (await user.hasRole('admin')) { ... }
 * await user.assignRole('editor')
 */
export function withRbac<T extends UserModel | { id: number }>(user: T): T & RbacMethods {
  const userId = getUserId(user)

  const methods: RbacMethods = {
    hasRole: (roleName: string, guardName?: string) => hasRole(userId, roleName, guardName),
    hasAnyRole: (roleNames: string[], guardName?: string) => hasAnyRole(userId, roleNames, guardName),
    hasAllRoles: (roleNames: string[], guardName?: string) => hasAllRoles(userId, roleNames, guardName),
    hasPermission: (permissionName: string, guardName?: string) => hasPermission(userId, permissionName, guardName),
    hasAnyPermission: (permissionNames: string[], guardName?: string) => hasAnyPermission(userId, permissionNames, guardName),
    hasAllPermissions: (permissionNames: string[], guardName?: string) => hasAllPermissions(userId, permissionNames, guardName),
    getRoles: () => getUserRoles(userId),
    getPermissions: () => getUserPermissions(userId),
    assignRole: (roleName: string, guardName?: string) => assignRole(userId, roleName, guardName),
    removeRole: (roleName: string, guardName?: string) => removeRole(userId, roleName, guardName),
    syncRoles: (roleNames: string[], guardName?: string) => syncRoles(userId, roleNames, guardName),
    givePermission: (permissionName: string, guardName?: string) => givePermission(userId, permissionName, guardName),
    revokePermission: (permissionName: string, guardName?: string) => revokePermission(userId, permissionName, guardName),
    syncPermissions: (permissionNames: string[], guardName?: string) => syncPermissions(userId, permissionNames, guardName),
  }
  // Cast: Object.assign cannot infer the precise intersection when T is a
  // generic union, but at runtime the merge is well-defined.
  return Object.assign(user as object, methods) as T & RbacMethods
}

/**
 * RBAC facade for convenient access
 */
export const Rbac = {
  // Store
  setStore: setRbacStore,
  flushCache: flushRbacCache,

  // Role management
  createRole,
  findRole,
  deleteRole,
  getAllRoles,

  // Permission management
  createPermission,
  findPermission,
  deletePermission,
  getAllPermissions,

  // User-Role
  getUserRoles,
  assignRole,
  removeRole,
  removeAllRoles,
  syncRoles,
  hasRole,
  hasFreshRole,
  hasAnyRole,
  hasAllRoles,

  // User-Permission
  getUserPermissions,
  getUserDirectPermissions,
  givePermission,
  revokePermission,
  revokeAllPermissions,
  syncPermissions,
  hasPermission,
  hasAnyPermission,
  hasAllPermissions,

  // Role-Permission
  getRolePermissions,
  givePermissionToRole,
  revokePermissionFromRole,
  syncRolePermissions,

  // Mixin
  withRbac,
}

export default Rbac
