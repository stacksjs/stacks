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
import type { StacksEvents } from '@stacksjs/events'
import type { GateUser } from './gate'
import type { AppPermissions, AppRoles, AuthGuardRegistry } from './index'
import type { SecurityEventName } from './security-events'
import { config } from '@stacksjs/config'
import { matchesPermission } from './permissions'

/** Role name with autocomplete from augmented `AppRoles`. */
// eslint-disable-next-line ts/ban-types -- `(string & {})` keeps literal autocomplete while accepting dynamic roles
export type RoleName = Extract<keyof AppRoles, string> | (string & {})

/** Permission name with autocomplete from augmented `AppPermissions`. */
// eslint-disable-next-line ts/ban-types -- `(string & {})` keeps literal autocomplete while accepting dynamic permissions
export type PermissionName = Extract<keyof AppPermissions, string> | (string & {})

/** RBAC guard name with autocomplete from built-in and registered guards. */
// eslint-disable-next-line ts/ban-types -- `(string & {})` keeps literal autocomplete while accepting dynamic guards
export type RbacGuardName = 'web' | 'api' | 'admin' | Extract<keyof AuthGuardRegistry, string> | (string & {})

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

export interface RbacScope {
  teamId?: string | number
  tenantId?: string | number
}

export interface RbacCheckOptions extends RbacScope {
  guardName?: RbacGuardName
}

export type RbacGuardOrOptions = RbacGuardName | RbacCheckOptions

export type RbacCacheInvalidationListener = (userId?: number) => void

function parseGuardAndScope(guardOrOptions?: RbacGuardOrOptions): { guardName: string, scopeKey: string | null } {
  if (guardOrOptions === undefined)
    return { guardName: 'web', scopeKey: null }
  if (typeof guardOrOptions === 'string')
    return { guardName: guardOrOptions, scopeKey: null }

  const guardName = guardOrOptions.guardName ?? 'web'
  const scopeKey = normalizeScopeKey(guardOrOptions)
  return { guardName, scopeKey }
}

const INVALID_SCOPE_VALUE_RE = /[|:\0\r\n]/

function normalizeScopeKey(scope?: RbacScope): string | null {
  if (!scope)
    return null

  const hasTenant = scope.tenantId !== undefined && scope.tenantId !== null && String(scope.tenantId).trim() !== ''
  const hasTeam = scope.teamId !== undefined && scope.teamId !== null && String(scope.teamId).trim() !== ''
  if (!hasTenant && !hasTeam)
    return null

  const parts: string[] = []

  if (hasTenant) {
    const tenantVal = String(scope.tenantId).trim()
    if (INVALID_SCOPE_VALUE_RE.test(tenantVal))
      throw new RangeError('[rbac] Invalid scope tenantId: must not contain delimiters (|, :, or control characters).')

    parts.push(`tenant:${tenantVal}`)
  }

  if (hasTeam) {
    const teamVal = String(scope.teamId).trim()
    if (INVALID_SCOPE_VALUE_RE.test(teamVal))
      throw new RangeError('[rbac] Invalid scope teamId: must not contain delimiters (|, :, or control characters).')

    parts.push(`team:${teamVal}`)
  }

  return parts.join('|')
}

function userCacheKey(userId: number, scopeKey: string | null): string {
  return scopeKey ? `${userId}:${scopeKey}` : String(userId)
}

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

  /** Delete all entries matching `predicate` and bump `generation`. */
  deleteMatching(predicate: (key: K) => boolean): void {
    generation++
    for (const key of this.map.keys()) {
      if (predicate(key))
        this.map.delete(key)
    }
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
  userRoles: new BoundedMap<string, RoleRecord[]>(RBAC_USER_CACHE_MAX),
  userPermissions: new BoundedMap<string, PermissionRecord[]>(RBAC_USER_CACHE_MAX),
  rolePermissions: new BoundedMap<number, PermissionRecord[]>(RBAC_USER_CACHE_MAX),
  roles: new BoundedMap<string, RoleRecord>(RBAC_USER_CACHE_MAX),
  permissions: new BoundedMap<string, PermissionRecord>(RBAC_USER_CACHE_MAX),
}

const invalidationListeners = new Set<RbacCacheInvalidationListener>()

/**
 * Fallback per-store scoped role assignments for stores that do not natively
 * implement `assignScopedRoleToUser` / `getScopedUserRoles`. Keyed weakly by
 * `RbacStore` so swapping stores automatically resets scoped state.
 */
const scopedRoleAssignments = new WeakMap<RbacStore, Map<string, Set<number>>>()

function getScopedMap(rbacStore: RbacStore): Map<string, Set<number>> {
  let map = scopedRoleAssignments.get(rbacStore)

  if (!map) {
    map = new Map<string, Set<number>>()
    scopedRoleAssignments.set(rbacStore, map)
  }

  return map
}

function emitCacheInvalidation(userId?: number): void {
  for (const listener of invalidationListeners) {
    try {
      listener(userId)
    }
    catch {
      // Cross-worker invalidation hooks must never break local RBAC mutations.
    }
  }
}

function clearLocalUserCache(userId: number): void {
  const exact = String(userId)
  const prefix = `${userId}:`
  cache.userRoles.deleteMatching(k => k === exact || k.startsWith(prefix))
  cache.userPermissions.deleteMatching(k => k === exact || k.startsWith(prefix))
}

function flushLocalRbacCache(): void {
  cache.userRoles.clear()
  cache.userPermissions.clear()
  cache.rolePermissions.clear()
  cache.roles.clear()
  cache.permissions.clear()
}

function invalidateUserCache(userId: number): void {
  clearLocalUserCache(userId)
  emitCacheInvalidation(userId)
}

/**
 * Register a callback invoked whenever RBAC mutations invalidate local caches
 * (receiving `userId` for user-scoped mutations or `undefined` for global flushes).
 * Returns an unsubscribe function.
 *
 * Pair with {@link notifyRbacInvalidated} over Redis pub/sub or cluster IPC to
 * keep RBAC caches coherent across workers.
 */
export function onRbacCacheInvalidate(cb: RbacCacheInvalidationListener): () => void {
  invalidationListeners.add(cb)
  return () => {
    invalidationListeners.delete(cb)
  }
}

/**
 * Apply an external cache invalidation notification (e.g. received from another
 * worker via Redis pub/sub). Clears local caches for `userId` (or all entries
 * when omitted) WITHOUT re-emitting to `onRbacCacheInvalidate` listeners.
 */
export function notifyRbacInvalidated(userId?: number): void {
  if (userId === undefined)
    flushLocalRbacCache()
  else
    clearLocalUserCache(userId)
}

/**
 * RBAC database adapter interface.
 * Implement this to connect RBAC to your database layer.
 */
export interface RbacStore {
  // Role operations
  findRoleByName(name: string, guardName?: string): Promise<RoleRecord | null>
  findRoleById(id: number): Promise<RoleRecord | null>
  /** Optional batched role lookup by IDs to avoid N+1 queries. */
  findRolesByIds?(ids: number[]): Promise<RoleRecord[]>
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

  // Optional team/tenant-scoped User-Role operations
  getScopedUserRoles?(userId: number, scopeKey: string): Promise<RoleRecord[]>
  assignScopedRoleToUser?(userId: number, roleId: number, scopeKey: string): Promise<void>
  removeScopedRoleFromUser?(userId: number, roleId: number, scopeKey: string): Promise<void>
  removeAllScopedRolesFromUser?(userId: number, scopeKey: string): Promise<void>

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
  /** Optional batched permission lookup across multiple role IDs to avoid N+1 queries. */
  getPermissionsForRoles?(roleIds: number[]): Promise<PermissionRecord[]>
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
  flushLocalRbacCache()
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
  flushLocalRbacCache()
  emitCacheInvalidation(undefined)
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
export async function createRole(name: RoleName, guardName: RbacGuardName = 'web', description?: string): Promise<RoleRecord> {
  const role = await getStore().createRole(name, guardName, description)
  cache.roles.set(`${name}:${guardName}`, role)
  return role
}

/**
 * Find a role by name
 */
export async function findRole(name: RoleName, guardName: RbacGuardName = 'web'): Promise<RoleRecord | null> {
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
export async function deleteRole(name: RoleName, guardName: RbacGuardName = 'web'): Promise<void> {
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
export async function getAllRoles(guardName?: RbacGuardName): Promise<RoleRecord[]> {
  return getStore().getAllRoles(guardName)
}

// ─── Permission Management ──────────────────────────────────────

/**
 * Create a new permission
 */
export async function createPermission(name: PermissionName, guardName: RbacGuardName = 'web', description?: string): Promise<PermissionRecord> {
  const permission = await getStore().createPermission(name, guardName, description)
  cache.permissions.set(`${name}:${guardName}`, permission)
  return permission
}

/**
 * Find a permission by name
 */
export async function findPermission(name: PermissionName, guardName: RbacGuardName = 'web'): Promise<PermissionRecord | null> {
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
export async function deletePermission(name: PermissionName, guardName: RbacGuardName = 'web'): Promise<void> {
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
export async function getAllPermissions(guardName?: RbacGuardName): Promise<PermissionRecord[]> {
  return getStore().getAllPermissions(guardName)
}

// ─── Security Events ────────────────────────────────────────────

/**
 * Announce a role or permission change for the security log
 * (stacksjs/stacks#3608). Only a change: granting what is already held, or
 * revoking what is not, announces nothing. Required rather than imported, for
 * the reason `getStore()` requires its store: a module that only checks roles
 * never loads the event and database runtime an announcement needs.
 */
function announce<K extends SecurityEventName>(event: K, payload: StacksEvents[K]): void {
  // eslint-disable-next-line ts/no-require-imports
  const { announceSecurityEvent } = require('./security-events') as typeof import('./security-events')
  announceSecurityEvent(event, payload)
}

/** The scope a role is held in, for its event, when it is not held everywhere. */
function scoped(scopeKey: string | null): { scope?: string } {
  return scopeKey ? { scope: scopeKey } : {}
}

// ─── Scoped Store Helpers ───────────────────────────────────────

/**
 * Whether the user holds a role in a scope. A store without scoped queries
 * keeps scoped grants in memory, so that case reads the map and loads no role.
 */
async function storeUserHoldsRole(rbacStore: RbacStore, userId: number, roleId: number, scopeKey: string | null): Promise<boolean> {
  if (scopeKey && typeof rbacStore.getScopedUserRoles !== 'function')
    return getScopedMap(rbacStore).get(userCacheKey(userId, scopeKey))?.has(roleId) ?? false

  return (await readStoreUserRoles(rbacStore, userId, scopeKey)).some(held => held.id === roleId)
}

async function readStoreUserRoles(rbacStore: RbacStore, userId: number, scopeKey: string | null): Promise<RoleRecord[]> {
  if (!scopeKey)
    return rbacStore.getUserRoles(userId)

  if ('getScopedUserRoles' in rbacStore && typeof rbacStore.getScopedUserRoles === 'function')
    return rbacStore.getScopedUserRoles(userId, scopeKey)

  const scoped = getScopedMap(rbacStore).get(userCacheKey(userId, scopeKey))
  if (!scoped || scoped.size === 0)
    return []

  const roleIds = Array.from(scoped)
  if ('findRolesByIds' in rbacStore && typeof rbacStore.findRolesByIds === 'function')
    return rbacStore.findRolesByIds(roleIds)

  const fetched = await Promise.all(roleIds.map(roleId => rbacStore.findRoleById(roleId)))
  return fetched.filter((role): role is RoleRecord => role !== null)
}

async function assignStoreUserRole(rbacStore: RbacStore, userId: number, roleId: number, scopeKey: string | null): Promise<void> {
  if (!scopeKey) {
    await rbacStore.assignRoleToUser(userId, roleId)
    return
  }

  if ('assignScopedRoleToUser' in rbacStore && typeof rbacStore.assignScopedRoleToUser === 'function') {
    await rbacStore.assignScopedRoleToUser(userId, roleId, scopeKey)
    return
  }

  const map = getScopedMap(rbacStore)
  const key = userCacheKey(userId, scopeKey)
  let ids = map.get(key)

  if (!ids) {
    ids = new Set<number>()
    map.set(key, ids)
  }

  ids.add(roleId)
}

async function removeStoreUserRole(rbacStore: RbacStore, userId: number, roleId: number, scopeKey: string | null): Promise<void> {
  if (!scopeKey) {
    await rbacStore.removeRoleFromUser(userId, roleId)
    return
  }

  if ('removeScopedRoleFromUser' in rbacStore && typeof rbacStore.removeScopedRoleFromUser === 'function') {
    await rbacStore.removeScopedRoleFromUser(userId, roleId, scopeKey)
    return
  }

  const map = getScopedMap(rbacStore)
  const key = userCacheKey(userId, scopeKey)
  const ids = map.get(key)

  if (ids) {
    ids.delete(roleId)
    if (ids.size === 0)
      map.delete(key)
  }
}

async function removeAllStoreUserRoles(rbacStore: RbacStore, userId: number, scopeKey: string | null): Promise<void> {
  if (!scopeKey) {
    await rbacStore.removeAllRolesFromUser(userId)
    return
  }

  if ('removeAllScopedRolesFromUser' in rbacStore && typeof rbacStore.removeAllScopedRolesFromUser === 'function') {
    await rbacStore.removeAllScopedRolesFromUser(userId, scopeKey)
    return
  }

  getScopedMap(rbacStore).delete(userCacheKey(userId, scopeKey))
}

async function readFreshUserPermissions(rbacStore: RbacStore, userId: number, scopeKey: string | null): Promise<PermissionRecord[]> {
  if (!scopeKey && 'getUserPermissions' in rbacStore && rbacStore.getUserPermissions)
    return rbacStore.getUserPermissions(userId)

  const roles = await readStoreUserRoles(rbacStore, userId, scopeKey)
  let rolePermissions: PermissionRecord[] = []

  if (roles.length > 0) {
    if ('getPermissionsForRoles' in rbacStore && typeof rbacStore.getPermissionsForRoles === 'function') {
      rolePermissions = await rbacStore.getPermissionsForRoles(roles.map(r => r.id))
    }
    else {
      const perRole = await Promise.all(roles.map(role => rbacStore.getRolePermissions(role.id)))
      for (const perms of perRole)
        rolePermissions.push(...perms)
    }
  }

  const directPermissions = scopeKey ? [] : await rbacStore.getUserDirectPermissions(userId)

  const seen = new Set<number>()
  const allPermissions: PermissionRecord[] = []

  for (const perm of [...directPermissions, ...rolePermissions]) {
    if (!seen.has(perm.id)) {
      seen.add(perm.id)
      allPermissions.push(perm)
    }
  }

  return allPermissions
}

// ─── User-Role Operations ───────────────────────────────────────

/**
 * Get all roles for a user (optionally scoped to a team and/or tenant)
 */
export async function getUserRoles(user: UserModel | { id: number } | number, scope?: RbacScope): Promise<RoleRecord[]> {
  const userId = getUserId(user)
  const scopeKey = normalizeScopeKey(scope)
  const cacheKey = userCacheKey(userId, scopeKey)

  const cached = cache.userRoles.get(cacheKey)
  if (cached) return cached

  const observed = generation
  const roles = await readStoreUserRoles(getStore(), userId, scopeKey)
  if (observed === generation) cache.userRoles.set(cacheKey, roles)
  return roles
}

/** Alias for {@link getUserRoles}. */
export const getRoles: typeof getUserRoles = getUserRoles

/**
 * Assign a role to a user (optionally scoped to a team and/or tenant)
 */
export async function assignRole(
  user: UserModel | { id: number } | number,
  roleName: RoleName,
  guardOrOptions: RbacGuardOrOptions = 'web',
): Promise<void> {
  const userId = getUserId(user)
  const { guardName, scopeKey } = parseGuardAndScope(guardOrOptions)
  const role = await findRole(roleName, guardName)
  if (!role) throw new RbacEntityNotFoundError('role', roleName, guardName)

  const rbacStore = getStore()
  const held = await storeUserHoldsRole(rbacStore, userId, role.id, scopeKey)
  await assignStoreUserRole(rbacStore, userId, role.id, scopeKey)
  invalidateUserCache(userId)
  if (!held)
    announce('user:role-assigned', { id: userId, role: role.name, guard: guardName, ...scoped(scopeKey) })
}

/**
 * Remove a role from a user (optionally scoped to a team and/or tenant)
 */
export async function removeRole(
  user: UserModel | { id: number } | number,
  roleName: RoleName,
  guardOrOptions: RbacGuardOrOptions = 'web',
): Promise<void> {
  const userId = getUserId(user)
  const { guardName, scopeKey } = parseGuardAndScope(guardOrOptions)
  const role = await findRole(roleName, guardName)
  if (!role) return

  const rbacStore = getStore()
  const held = await storeUserHoldsRole(rbacStore, userId, role.id, scopeKey)
  await removeStoreUserRole(rbacStore, userId, role.id, scopeKey)
  invalidateUserCache(userId)
  if (held)
    announce('user:role-removed', { id: userId, role: role.name, guard: guardName, ...scoped(scopeKey) })
}

/** Alias for {@link removeRole}. */
export const revokeRole: typeof removeRole = removeRole

/**
 * Remove all roles from a user (optionally limited to a team and/or tenant scope)
 */
export async function removeAllRoles(user: UserModel | { id: number } | number, scope?: RbacScope): Promise<void> {
  const userId = getUserId(user)
  const scopeKey = normalizeScopeKey(scope)
  const rbacStore = getStore()
  const held = await readStoreUserRoles(rbacStore, userId, scopeKey)
  await removeAllStoreUserRoles(rbacStore, userId, scopeKey)
  invalidateUserCache(userId)
  for (const role of held)
    announce('user:role-removed', { id: userId, role: role.name, guard: role.guard_name, ...scoped(scopeKey) })
}

/**
 * Sync roles for a user within one guard.
 *
 * Roles belonging to other guards are preserved. The previous implementation
 * resolved the requested names within `guardName`, then replaced the complete
 * pivot set, which silently removed assignments from every other guard.
 */
export async function syncRoles(user: UserModel | { id: number } | number, roleNames: readonly RoleName[], guardName: RbacGuardName = 'web'): Promise<void> {
  const userId = getUserId(user)
  // Bypass the process-local cache so roles assigned on another guard by a
  // sibling worker within the 30s cache window are never silently wiped.
  const currentRoles = await getStore().getUserRoles(userId)
  const preservedRoleIds = currentRoles
    .filter(role => role.guard_name !== guardName)
    .map(role => role.id)
  const wanted: RoleRecord[] = []

  for (const name of new Set(roleNames)) {
    const role = await findRole(name, guardName)
    if (!role) throw new RbacEntityNotFoundError('role', name, guardName)

    wanted.push(role)
  }

  await getStore().syncUserRoles(userId, [...preservedRoleIds, ...wanted.map(role => role.id)])
  invalidateUserCache(userId)

  const before = currentRoles.filter(role => role.guard_name === guardName)
  for (const role of wanted.filter(role => !before.some(held => held.id === role.id)))
    announce('user:role-assigned', { id: userId, role: role.name, guard: guardName })
  for (const role of before.filter(held => !wanted.some(role => role.id === held.id)))
    announce('user:role-removed', { id: userId, role: role.name, guard: guardName })
}

/**
 * Check if a user has a specific role (optionally scoped to a team and/or tenant)
 */
export async function hasRole(
  user: UserModel | { id: number } | number,
  roleName: RoleName,
  guardOrOptions: RbacGuardOrOptions = 'web',
): Promise<boolean> {
  const { guardName, scopeKey } = parseGuardAndScope(guardOrOptions)
  const roles = await getUserRoles(user, scopeKey ? (guardOrOptions as RbacScope) : undefined)
  return roles.some(r => r.name === roleName && r.guard_name === guardName)
}

/**
 * Check a role against the store without the process-local RBAC cache.
 * Use for privileged operations that must observe revocation by another
 * worker immediately. Store errors propagate rather than granting access.
 */
export async function hasFreshRole(
  user: UserModel | { id: number } | number,
  roleName: RoleName,
  guardOrOptions: RbacGuardOrOptions = 'web',
): Promise<boolean> {
  const { guardName, scopeKey } = parseGuardAndScope(guardOrOptions)
  const roles = await readStoreUserRoles(getStore(), getUserId(user), scopeKey)
  return roles.some(role => role.name === roleName && role.guard_name === guardName)
}

/**
 * Check if a user has any of the given roles (optionally scoped to a team and/or tenant)
 */
export async function hasAnyRole(
  user: UserModel | { id: number } | number,
  roleNames: readonly RoleName[],
  guardOrOptions: RbacGuardOrOptions = 'web',
): Promise<boolean> {
  const { guardName, scopeKey } = parseGuardAndScope(guardOrOptions)
  const roles = await getUserRoles(user, scopeKey ? (guardOrOptions as RbacScope) : undefined)
  return roleNames.some(name => roles.some(r => r.name === name && r.guard_name === guardName))
}

/**
 * Check if a user has all of the given roles (optionally scoped to a team and/or tenant)
 */
export async function hasAllRoles(
  user: UserModel | { id: number } | number,
  roleNames: readonly RoleName[],
  guardOrOptions: RbacGuardOrOptions = 'web',
): Promise<boolean> {
  if (roleNames.length === 0) return false

  const { guardName, scopeKey } = parseGuardAndScope(guardOrOptions)
  const roles = await getUserRoles(user, scopeKey ? (guardOrOptions as RbacScope) : undefined)
  return roleNames.every(name => roles.some(r => r.name === name && r.guard_name === guardName))
}

// ─── User-Permission Operations ─────────────────────────────────

/**
 * Get all permissions for a user (direct + via roles; or role-derived permissions within a team/tenant scope)
 */
export async function getUserPermissions(user: UserModel | { id: number } | number, scope?: RbacScope): Promise<PermissionRecord[]> {
  const userId = getUserId(user)
  const scopeKey = normalizeScopeKey(scope)
  const cacheKey = userCacheKey(userId, scopeKey)

  const cached = cache.userPermissions.get(cacheKey)
  if (cached) return cached

  const observed = generation
  const rbacStore = getStore()

  if (!scopeKey && 'getUserPermissions' in rbacStore && rbacStore.getUserPermissions) {
    const permissions = await rbacStore.getUserPermissions(userId)
    if (observed === generation) cache.userPermissions.set(cacheKey, permissions)
    return permissions
  }

  const directPermissions = scopeKey ? [] : await rbacStore.getUserDirectPermissions(userId)
  const roles = await getUserRoles(user, scope)

  const rolePermissions: PermissionRecord[] = []
  const uncachedRoleIds: number[] = []

  for (const role of roles) {
    const cachedRolePerms = cache.rolePermissions.get(role.id)

    if (cachedRolePerms) {
      rolePermissions.push(...cachedRolePerms)
    }
    else {
      uncachedRoleIds.push(role.id)
    }
  }

  if (uncachedRoleIds.length > 0) {
    if ('getPermissionsForRoles' in rbacStore && typeof rbacStore.getPermissionsForRoles === 'function') {
      const batched = await rbacStore.getPermissionsForRoles(uncachedRoleIds)
      rolePermissions.push(...batched)
    }
    else {
      const perRole = await Promise.all(uncachedRoleIds.map(roleId => getRolePermissions(roleId)))
      for (const perms of perRole)
        rolePermissions.push(...perms)
    }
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

  if (observed === generation) cache.userPermissions.set(cacheKey, allPermissions)
  return allPermissions
}

/** Alias for {@link getUserPermissions}. */
export const getPermissions: typeof getUserPermissions = getUserPermissions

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
export async function givePermission(user: UserModel | { id: number } | number, permissionName: PermissionName, guardName: RbacGuardName = 'web'): Promise<void> {
  const userId = getUserId(user)
  const permission = await findPermission(permissionName, guardName)
  if (!permission) throw new RbacEntityNotFoundError('permission', permissionName, guardName)

  const rbacStore = getStore()
  const held = (await rbacStore.getUserDirectPermissions(userId)).some(p => p.id === permission.id)
  await rbacStore.assignPermissionToUser(userId, permission.id)
  invalidateUserCache(userId)
  if (!held)
    announce('user:permission-granted', { id: userId, permission: permission.name, guard: guardName })
}

/**
 * Revoke a direct permission from a user
 */
export async function revokePermission(user: UserModel | { id: number } | number, permissionName: PermissionName, guardName: RbacGuardName = 'web'): Promise<void> {
  const userId = getUserId(user)
  const permission = await findPermission(permissionName, guardName)
  if (!permission) return

  const rbacStore = getStore()
  const held = (await rbacStore.getUserDirectPermissions(userId)).some(p => p.id === permission.id)
  await rbacStore.removePermissionFromUser(userId, permission.id)
  invalidateUserCache(userId)
  if (held)
    announce('user:permission-revoked', { id: userId, permission: permission.name, guard: guardName })
}

/**
 * Revoke all direct permissions from a user
 */
export async function revokeAllPermissions(user: UserModel | { id: number } | number): Promise<void> {
  const userId = getUserId(user)
  const rbacStore = getStore()
  const held = await rbacStore.getUserDirectPermissions(userId)
  await rbacStore.removeAllPermissionsFromUser(userId)
  invalidateUserCache(userId)
  for (const permission of held)
    announce('user:permission-revoked', { id: userId, permission: permission.name, guard: permission.guard_name })
}

/**
 * Sync direct permissions for a user within one guard.
 *
 * Direct permissions belonging to other guards are preserved.
 */
export async function syncPermissions(user: UserModel | { id: number } | number, permissionNames: readonly PermissionName[], guardName: RbacGuardName = 'web'): Promise<void> {
  const userId = getUserId(user)
  const currentPermissions = await getStore().getUserDirectPermissions(userId)
  const preservedPermissionIds = currentPermissions
    .filter(permission => permission.guard_name !== guardName)
    .map(permission => permission.id)
  const wanted: PermissionRecord[] = []

  for (const name of new Set(permissionNames)) {
    const perm = await findPermission(name, guardName)
    if (!perm) throw new RbacEntityNotFoundError('permission', name, guardName)

    wanted.push(perm)
  }

  await getStore().syncUserPermissions(userId, [...preservedPermissionIds, ...wanted.map(permission => permission.id)])
  invalidateUserCache(userId)

  const before = currentPermissions.filter(permission => permission.guard_name === guardName)
  for (const permission of wanted.filter(permission => !before.some(held => held.id === permission.id)))
    announce('user:permission-granted', { id: userId, permission: permission.name, guard: guardName })
  for (const permission of before.filter(held => !wanted.some(permission => permission.id === held.id)))
    announce('user:permission-revoked', { id: userId, permission: permission.name, guard: guardName })
}

/**
 * Check if a user has a specific permission (direct or via role; supports wildcards and optional team/tenant scope)
 */
export async function hasPermission(
  user: UserModel | { id: number } | number,
  permissionName: PermissionName,
  guardOrOptions: RbacGuardOrOptions = 'web',
): Promise<boolean> {
  const { guardName, scopeKey } = parseGuardAndScope(guardOrOptions)
  const permissions = await getUserPermissions(user, scopeKey ? (guardOrOptions as RbacScope) : undefined)
  return permissions.some(p => p.guard_name === guardName && matchesPermission(p.name, permissionName))
}

/**
 * Check a permission against the store without the process-local RBAC cache.
 * Mirrors {@link hasFreshRole} for privileged operations that must observe
 * revocations immediately. Supports wildcard matching and optional team/tenant scope.
 * Store errors propagate rather than granting access.
 */
export async function hasFreshPermission(
  user: UserModel | { id: number } | number,
  permissionName: PermissionName,
  guardOrOptions: RbacGuardOrOptions = 'web',
): Promise<boolean> {
  const { guardName, scopeKey } = parseGuardAndScope(guardOrOptions)
  const permissions = await readFreshUserPermissions(getStore(), getUserId(user), scopeKey)
  return permissions.some(p => p.guard_name === guardName && matchesPermission(p.name, permissionName))
}

/**
 * Check if a user has any of the given permissions (supports wildcards and optional team/tenant scope)
 */
export async function hasAnyPermission(
  user: UserModel | { id: number } | number,
  permissionNames: readonly PermissionName[],
  guardOrOptions: RbacGuardOrOptions = 'web',
): Promise<boolean> {
  const { guardName, scopeKey } = parseGuardAndScope(guardOrOptions)
  const permissions = await getUserPermissions(user, scopeKey ? (guardOrOptions as RbacScope) : undefined)
  return permissionNames.some(name => permissions.some(p => p.guard_name === guardName && matchesPermission(p.name, name)))
}

/**
 * Check if a user has all of the given permissions (supports wildcards and optional team/tenant scope)
 */
export async function hasAllPermissions(
  user: UserModel | { id: number } | number,
  permissionNames: readonly PermissionName[],
  guardOrOptions: RbacGuardOrOptions = 'web',
): Promise<boolean> {
  if (permissionNames.length === 0) return false

  const { guardName, scopeKey } = parseGuardAndScope(guardOrOptions)
  const permissions = await getUserPermissions(user, scopeKey ? (guardOrOptions as RbacScope) : undefined)
  return permissionNames.every(name => permissions.some(p => p.guard_name === guardName && matchesPermission(p.name, name)))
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
export async function givePermissionToRole(roleName: RoleName, permissionName: PermissionName, guardName: RbacGuardName = 'web'): Promise<void> {
  const role = await findRole(roleName, guardName)
  if (!role) throw new RbacEntityNotFoundError('role', roleName, guardName)

  const permission = await findPermission(permissionName, guardName)
  if (!permission) throw new RbacEntityNotFoundError('permission', permissionName, guardName)

  const held = (await getStore().getRolePermissions(role.id)).some(p => p.id === permission.id)
  await getStore().assignPermissionToRole(role.id, permission.id)
  cache.rolePermissions.delete(role.id)
  // Flush user permission cache since role permissions changed
  cache.userPermissions.clear()
  emitCacheInvalidation(undefined)
  if (!held)
    announce('role:permission-granted', { role: role.name, permission: permission.name, guard: guardName })
}

/**
 * Remove a permission from a role
 */
export async function revokePermissionFromRole(roleName: RoleName, permissionName: PermissionName, guardName: RbacGuardName = 'web'): Promise<void> {
  const role = await findRole(roleName, guardName)
  if (!role) return

  const permission = await findPermission(permissionName, guardName)
  if (!permission) return

  const held = (await getStore().getRolePermissions(role.id)).some(p => p.id === permission.id)
  await getStore().removePermissionFromRole(role.id, permission.id)
  cache.rolePermissions.delete(role.id)
  cache.userPermissions.clear()
  emitCacheInvalidation(undefined)
  if (held)
    announce('role:permission-revoked', { role: role.name, permission: permission.name, guard: guardName })
}

/**
 * Sync permissions for a role
 */
export async function syncRolePermissions(roleName: RoleName, permissionNames: readonly PermissionName[], guardName: RbacGuardName = 'web'): Promise<void> {
  const role = await findRole(roleName, guardName)
  if (!role) throw new RbacEntityNotFoundError('role', roleName, guardName)

  const permissions: PermissionRecord[] = []

  for (const name of permissionNames) {
    const perm = await findPermission(name, guardName)
    if (!perm) throw new RbacEntityNotFoundError('permission', name, guardName)

    permissions.push(perm)
  }

  const before = await getStore().getRolePermissions(role.id)
  await getStore().syncRolePermissions(role.id, permissions.map(permission => permission.id))
  cache.rolePermissions.delete(role.id)
  cache.userPermissions.clear()
  emitCacheInvalidation(undefined)

  const wanted = permissions.filter((permission, index) => permissions.findIndex(other => other.id === permission.id) === index)
  for (const permission of wanted.filter(permission => !before.some(held => held.id === permission.id)))
    announce('role:permission-granted', { role: role.name, permission: permission.name, guard: guardName })
  for (const permission of before.filter(held => !wanted.some(permission => permission.id === held.id)))
    announce('role:permission-revoked', { role: role.name, permission: permission.name, guard: permission.guard_name })
}

// ─── Authorizable Mixin (add to user objects) ───────────────────

export interface RbacMethods {
  hasRole(roleName: RoleName, guardOrOptions?: RbacGuardOrOptions): Promise<boolean>
  hasFreshRole(roleName: RoleName, guardOrOptions?: RbacGuardOrOptions): Promise<boolean>
  hasAnyRole(roleNames: readonly RoleName[], guardOrOptions?: RbacGuardOrOptions): Promise<boolean>
  hasAllRoles(roleNames: readonly RoleName[], guardOrOptions?: RbacGuardOrOptions): Promise<boolean>
  hasPermission(permissionName: PermissionName, guardOrOptions?: RbacGuardOrOptions): Promise<boolean>
  hasFreshPermission(permissionName: PermissionName, guardOrOptions?: RbacGuardOrOptions): Promise<boolean>
  hasAnyPermission(permissionNames: readonly PermissionName[], guardOrOptions?: RbacGuardOrOptions): Promise<boolean>
  hasAllPermissions(permissionNames: readonly PermissionName[], guardOrOptions?: RbacGuardOrOptions): Promise<boolean>
  getRoles(scope?: RbacScope): Promise<RoleRecord[]>
  getPermissions(scope?: RbacScope): Promise<PermissionRecord[]>
  assignRole(roleName: RoleName, guardOrOptions?: RbacGuardOrOptions): Promise<void>
  removeRole(roleName: RoleName, guardOrOptions?: RbacGuardOrOptions): Promise<void>
  revokeRole(roleName: RoleName, guardOrOptions?: RbacGuardOrOptions): Promise<void>
  syncRoles(roleNames: readonly RoleName[], guardName?: RbacGuardName): Promise<void>
  givePermission(permissionName: PermissionName, guardName?: RbacGuardName): Promise<void>
  revokePermission(permissionName: PermissionName, guardName?: RbacGuardName): Promise<void>
  syncPermissions(permissionNames: readonly PermissionName[], guardName?: RbacGuardName): Promise<void>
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
    hasRole: (roleName: RoleName, guardOrOptions?: RbacGuardOrOptions) => hasRole(userId, roleName, guardOrOptions),
    hasFreshRole: (roleName: RoleName, guardOrOptions?: RbacGuardOrOptions) => hasFreshRole(userId, roleName, guardOrOptions),
    hasAnyRole: (roleNames: readonly RoleName[], guardOrOptions?: RbacGuardOrOptions) => hasAnyRole(userId, roleNames, guardOrOptions),
    hasAllRoles: (roleNames: readonly RoleName[], guardOrOptions?: RbacGuardOrOptions) => hasAllRoles(userId, roleNames, guardOrOptions),
    hasPermission: (permissionName: PermissionName, guardOrOptions?: RbacGuardOrOptions) => hasPermission(userId, permissionName, guardOrOptions),
    hasFreshPermission: (permissionName: PermissionName, guardOrOptions?: RbacGuardOrOptions) => hasFreshPermission(userId, permissionName, guardOrOptions),
    hasAnyPermission: (permissionNames: readonly PermissionName[], guardOrOptions?: RbacGuardOrOptions) => hasAnyPermission(userId, permissionNames, guardOrOptions),
    hasAllPermissions: (permissionNames: readonly PermissionName[], guardOrOptions?: RbacGuardOrOptions) => hasAllPermissions(userId, permissionNames, guardOrOptions),
    getRoles: (scope?: RbacScope) => getUserRoles(userId, scope),
    getPermissions: (scope?: RbacScope) => getUserPermissions(userId, scope),
    assignRole: (roleName: RoleName, guardOrOptions?: RbacGuardOrOptions) => assignRole(userId, roleName, guardOrOptions),
    removeRole: (roleName: RoleName, guardOrOptions?: RbacGuardOrOptions) => removeRole(userId, roleName, guardOrOptions),
    revokeRole: (roleName: RoleName, guardOrOptions?: RbacGuardOrOptions) => revokeRole(userId, roleName, guardOrOptions),
    syncRoles: (roleNames: readonly RoleName[], guardName?: RbacGuardName) => syncRoles(userId, roleNames, guardName),
    givePermission: (permissionName: PermissionName, guardName?: RbacGuardName) => givePermission(userId, permissionName, guardName),
    revokePermission: (permissionName: PermissionName, guardName?: RbacGuardName) => revokePermission(userId, permissionName, guardName),
    syncPermissions: (permissionNames: readonly PermissionName[], guardName?: RbacGuardName) => syncPermissions(userId, permissionNames, guardName),
  }
  // Cast: Object.assign cannot infer the precise intersection when T is a
  // generic union, but at runtime the merge is well-defined.
  return Object.assign(user as object, methods) as T & RbacMethods
}

export interface RbacFacade {
  setStore: typeof setRbacStore
  flushCache: typeof flushRbacCache
  onCacheInvalidate: typeof onRbacCacheInvalidate
  notifyInvalidated: typeof notifyRbacInvalidated
  matchesPermission: typeof matchesPermission
  createRole: typeof createRole
  findRole: typeof findRole
  deleteRole: typeof deleteRole
  getAllRoles: typeof getAllRoles
  createPermission: typeof createPermission
  findPermission: typeof findPermission
  deletePermission: typeof deletePermission
  getAllPermissions: typeof getAllPermissions
  getUserRoles: typeof getUserRoles
  getRoles: typeof getRoles
  assignRole: typeof assignRole
  removeRole: typeof removeRole
  revokeRole: typeof revokeRole
  removeAllRoles: typeof removeAllRoles
  syncRoles: typeof syncRoles
  hasRole: typeof hasRole
  hasFreshRole: typeof hasFreshRole
  hasAnyRole: typeof hasAnyRole
  hasAllRoles: typeof hasAllRoles
  getUserPermissions: typeof getUserPermissions
  getPermissions: typeof getPermissions
  getUserDirectPermissions: typeof getUserDirectPermissions
  givePermission: typeof givePermission
  revokePermission: typeof revokePermission
  revokeAllPermissions: typeof revokeAllPermissions
  syncPermissions: typeof syncPermissions
  hasPermission: typeof hasPermission
  hasFreshPermission: typeof hasFreshPermission
  hasAnyPermission: typeof hasAnyPermission
  hasAllPermissions: typeof hasAllPermissions
  getRolePermissions: typeof getRolePermissions
  givePermissionToRole: typeof givePermissionToRole
  revokePermissionFromRole: typeof revokePermissionFromRole
  syncRolePermissions: typeof syncRolePermissions
  withRbac: typeof withRbac
}

/**
 * RBAC facade for convenient access
 */
export const Rbac: RbacFacade = {
  // Store & cache coordination
  setStore: setRbacStore,
  flushCache: flushRbacCache,
  onCacheInvalidate: onRbacCacheInvalidate,
  notifyInvalidated: notifyRbacInvalidated,
  matchesPermission,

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
  getRoles,
  assignRole,
  removeRole,
  revokeRole,
  removeAllRoles,
  syncRoles,
  hasRole,
  hasFreshRole,
  hasAnyRole,
  hasAllRoles,

  // User-Permission
  getUserPermissions,
  getPermissions,
  getUserDirectPermissions,
  givePermission,
  revokePermission,
  revokeAllPermissions,
  syncPermissions,
  hasPermission,
  hasFreshPermission,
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
