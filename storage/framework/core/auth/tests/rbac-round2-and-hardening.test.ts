import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  assignRole,
  createPermission,
  createRememberToken,
  createRole,
  defineRolePermissions,
  flushRbacCache,
  getPermissions,
  getRoles,
  givePermission,
  givePermissionToRole,
  hasAllPermissions,
  hasAnyPermission,
  hasFreshPermission,
  hasFreshRole,
  hasPermission,
  hasRole,
  matchesPermission,
  MemoryPasswordConfirmationStore,
  MemoryRememberTokenStore,
  notifyRbacInvalidated,
  onRbacCacheInvalidate,
  revokeRole,
  setRbacStore,
} from '../src/index'
import type { PermissionRecord, RbacStore, RoleRecord } from '../src/index'

function createMemoryRbacStore(): RbacStore & {
  _revokeDirectRaw: (userId: number, permId: number) => void
  _revokeRoleRaw: (userId: number, roleId: number) => void
} {
  let nextRoleId = 1
  let nextPermId = 1
  const roles = new Map<number, RoleRecord>()
  const perms = new Map<number, PermissionRecord>()
  const userRoles = new Map<number, Set<number>>()
  const userPerms = new Map<number, Set<number>>()
  const rolePerms = new Map<number, Set<number>>()

  return {
    _revokeDirectRaw(userId: number, permId: number) {
      userPerms.get(userId)?.delete(permId)
    },
    _revokeRoleRaw(userId: number, roleId: number) {
      userRoles.get(userId)?.delete(roleId)
    },
    async findRoleByName(name, guardName = 'web') {
      return [...roles.values()].find(r => r.name === name && r.guard_name === guardName) ?? null
    },
    async findRoleById(id) {
      return roles.get(id) ?? null
    },
    async createRole(name, guardName = 'web', description) {
      const rec: RoleRecord = { id: nextRoleId++, name, guard_name: guardName, description }
      roles.set(rec.id, rec)
      return rec
    },
    async deleteRole(id) {
      roles.delete(id)
      rolePerms.delete(id)
      for (const set of userRoles.values()) set.delete(id)
    },
    async getAllRoles(guardName) {
      const list = [...roles.values()]
      return guardName ? list.filter(r => r.guard_name === guardName) : list
    },
    async findPermissionByName(name, guardName = 'web') {
      return [...perms.values()].find(p => p.name === name && p.guard_name === guardName) ?? null
    },
    async findPermissionById(id) {
      return perms.get(id) ?? null
    },
    async createPermission(name, guardName = 'web', description) {
      const rec: PermissionRecord = { id: nextPermId++, name, guard_name: guardName, description }
      perms.set(rec.id, rec)
      return rec
    },
    async deletePermission(id) {
      perms.delete(id)
      for (const set of userPerms.values()) set.delete(id)
      for (const set of rolePerms.values()) set.delete(id)
    },
    async getAllPermissions(guardName) {
      const list = [...perms.values()]
      return guardName ? list.filter(p => p.guard_name === guardName) : list
    },
    async getUserRoles(userId) {
      const ids = userRoles.get(userId) ?? new Set()
      return [...ids].map(id => roles.get(id)!).filter(Boolean)
    },
    async assignRoleToUser(userId, roleId) {
      let set = userRoles.get(userId)
      if (!set) userRoles.set(userId, set = new Set())
      set.add(roleId)
    },
    async removeRoleFromUser(userId, roleId) {
      userRoles.get(userId)?.delete(roleId)
    },
    async removeAllRolesFromUser(userId) {
      userRoles.delete(userId)
    },
    async syncUserRoles(userId, roleIds) {
      userRoles.set(userId, new Set(roleIds))
    },
    async getUserDirectPermissions(userId) {
      const ids = userPerms.get(userId) ?? new Set()
      return [...ids].map(id => perms.get(id)!).filter(Boolean)
    },
    async assignPermissionToUser(userId, permissionId) {
      let set = userPerms.get(userId)
      if (!set) userPerms.set(userId, set = new Set())
      set.add(permissionId)
    },
    async removePermissionFromUser(userId, permissionId) {
      userPerms.get(userId)?.delete(permissionId)
    },
    async removeAllPermissionsFromUser(userId) {
      userPerms.delete(userId)
    },
    async syncUserPermissions(userId, permissionIds) {
      userPerms.set(userId, new Set(permissionIds))
    },
    async getRolePermissions(roleId) {
      const ids = rolePerms.get(roleId) ?? new Set()
      return [...ids].map(id => perms.get(id)!).filter(Boolean)
    },
    async assignPermissionToRole(roleId, permissionId) {
      let set = rolePerms.get(roleId)
      if (!set) rolePerms.set(roleId, set = new Set())
      set.add(permissionId)
    },
    async removePermissionFromRole(roleId, permissionId) {
      rolePerms.get(roleId)?.delete(permissionId)
    },
    async syncRolePermissions(roleId, permissionIds) {
      rolePerms.set(roleId, new Set(permissionIds))
    },
  }
}

describe('RBAC Round 2 — wildcard permissions, fresh checks, team/tenant scoping & cross-worker invalidation', () => {
  test('matchesPermission handles *, prefix wildcards, segment wildcards, and rejects prefix collisions', () => {
    expect(matchesPermission('*', 'posts.edit')).toBe(true)
    expect(matchesPermission('*', 'admin.users.ban')).toBe(true)
    expect(matchesPermission('posts.*', 'posts.edit')).toBe(true)
    expect(matchesPermission('posts.*', 'posts.comments.delete')).toBe(true)
    expect(matchesPermission('admin.users.*', 'admin.users.ban')).toBe(true)
    expect(matchesPermission('posts:*', 'posts:delete')).toBe(true)
    expect(matchesPermission('*.read', 'posts.read')).toBe(true)
    expect(matchesPermission('admin.*.read', 'admin.users.read')).toBe(true)
    expect(matchesPermission('posts.edit', 'posts.edit')).toBe(true)

    // Rejections
    expect(matchesPermission('posts.*', 'posts')).toBe(false)
    expect(matchesPermission('posts.*', 'posts2.edit')).toBe(false)
    expect(matchesPermission('admin.users.*', 'admin.roles.ban')).toBe(false)
    expect(matchesPermission('*.read', 'posts.write')).toBe(false)
    expect(matchesPermission('posts.edit', 'posts.*')).toBe(false)
    expect(matchesPermission('', 'posts.edit')).toBe(false)
    expect(matchesPermission('posts.*', '')).toBe(false)
  })

  test('defineRolePermissions supports wildcard grants in roleCan, can, canAny, and canAll', () => {
    const acl = defineRolePermissions({
      superadmin: ['*'],
      editor: ['posts.*', 'comments.moderate'],
      userManager: ['admin.users.*'],
      viewer: ['posts.read'],
    } as const)

    expect(acl.roleCan('superadmin', 'billing.invoices.refund')).toBe(true)
    expect(acl.roleCan('editor', 'posts.create')).toBe(true)
    expect(acl.roleCan('editor', 'posts.comments.delete')).toBe(true)
    expect(acl.roleCan('editor', 'users.delete')).toBe(false)
    expect(acl.can({ role: 'userManager' }, 'admin.users.ban')).toBe(true)
    expect(acl.can({ role: 'userManager' }, 'admin.roles.ban')).toBe(false)
    expect(acl.canAny({ role: 'editor' }, ['users.ban', 'posts.publish'])).toBe(true)
    expect(acl.canAll({ role: 'editor' }, ['posts.create', 'posts.edit', 'comments.moderate'])).toBe(true)
    expect(acl.canAll({ role: 'viewer' }, ['posts.read', 'posts.edit'])).toBe(false)
  })

  test('hasPermission / hasAnyPermission / hasAllPermissions match wildcard grants', async () => {
    setRbacStore(createMemoryRbacStore())
    await createRole('editor')
    await createRole('superadmin')
    await createPermission('posts.*')
    await createPermission('admin.users.*')
    await createPermission('*')
    await givePermissionToRole('editor', 'posts.*')
    await givePermissionToRole('superadmin', '*')

    await assignRole(10, 'editor')
    await givePermission(10, 'admin.users.*')
    await assignRole(20, 'superadmin')

    expect(await hasPermission(10, 'posts.edit')).toBe(true)
    expect(await hasPermission(10, 'posts.comments.delete')).toBe(true)
    expect(await hasPermission(10, 'admin.users.ban')).toBe(true)
    expect(await hasPermission(10, 'billing.charge')).toBe(false)
    expect(await hasAnyPermission(10, ['billing.charge', 'posts.publish'])).toBe(true)
    expect(await hasAllPermissions(10, ['posts.edit', 'admin.users.invite'])).toBe(true)
    expect(await hasAllPermissions(10, ['posts.edit', 'billing.charge'])).toBe(false)
    expect(await hasPermission(20, 'anything.at.all')).toBe(true)
  })

  test('hasFreshPermission bypasses cache to observe out-of-band revocations immediately', async () => {
    const store = createMemoryRbacStore()
    setRbacStore(store)
    const perm = await createPermission('invoices.*')
    await givePermission(7, 'invoices.*')

    // Prime cache
    expect(await hasPermission(7, 'invoices.refund')).toBe(true)

    // Revoke directly in backing store (simulating another worker)
    store._revokeDirectRaw(7, perm.id)

    // Cached check is still stale until invalidated
    expect(await hasPermission(7, 'invoices.refund')).toBe(true)
    // Fresh check bypasses cache and sees revocation immediately
    expect(await hasFreshPermission(7, 'invoices.refund')).toBe(false)
  })

  test('team and tenant scoped RBAC isolates roles and permissions across scopes and keeps global compat', async () => {
    setRbacStore(createMemoryRbacStore())
    await createRole('admin')
    await createRole('editor')
    await createPermission('posts.*')
    await createPermission('billing.manage')
    await givePermissionToRole('editor', 'posts.*')
    await givePermissionToRole('admin', 'billing.manage')

    // Assign scoped roles
    await assignRole(42, 'editor', { teamId: 1 })
    await assignRole(42, 'admin', { tenantId: 'acme', teamId: 2 })
    // Assign a global role on another user to verify global compatibility
    await assignRole(99, 'admin', 'web')

    expect(await hasRole(42, 'editor', { teamId: 1 })).toBe(true)
    expect(await hasFreshRole(42, 'editor', { teamId: 1 })).toBe(true)
    expect(await hasRole(42, 'editor', { teamId: 2 })).toBe(false)
    expect(await hasRole(42, 'editor')).toBe(false) // does not leak to global scope

    expect(await hasPermission(42, 'posts.edit', { teamId: 1 })).toBe(true)
    expect(await hasFreshPermission(42, 'posts.edit', { teamId: 1 })).toBe(true)
    expect(await hasPermission(42, 'posts.edit', { teamId: 2 })).toBe(false)
    expect(await hasPermission(42, 'billing.manage', { tenantId: 'acme', teamId: 2 })).toBe(true)
    expect(await hasPermission(42, 'billing.manage', { tenantId: 'other', teamId: 2 })).toBe(false)

    expect((await getRoles(42, { teamId: 1 })).map(r => r.name)).toEqual(['editor'])
    expect((await getPermissions(42, { teamId: 1 })).map(p => p.name)).toEqual(['posts.*'])
    expect(await getRoles(42, { teamId: 999 })).toEqual([])

    // Revoke scoped role without touching other scopes
    await revokeRole(42, 'editor', { teamId: 1 })
    expect(await hasRole(42, 'editor', { teamId: 1 })).toBe(false)
    expect(await hasRole(42, 'admin', { tenantId: 'acme', teamId: 2 })).toBe(true)

    // Unscoped/global user remains untouched
    expect(await hasRole(99, 'admin')).toBe(true)
    expect(await hasPermission(99, 'billing.manage')).toBe(true)
  })

  test('onRbacCacheInvalidate and notifyRbacInvalidated coordinate cross-worker invalidation without loops', async () => {
    const store = createMemoryRbacStore()
    setRbacStore(store)
    const perm = await createPermission('reports.export')
    await createRole('analyst')
    await givePermissionToRole('analyst', 'reports.export')

    const events: Array<number | undefined> = []
    const unsubscribe = onRbacCacheInvalidate(userId => events.push(userId))

    try {
      await assignRole(55, 'analyst')
      expect(events).toEqual([55])

      // Prime user 55 cache
      expect(await hasPermission(55, 'reports.export')).toBe(true)

      // Out-of-band revocation on sibling worker
      store._revokeRoleRaw(55, (await getRoles(55))[0]!.id)
      expect(await hasPermission(55, 'reports.export')).toBe(true) // still cached

      // Peer notification clears local cache WITHOUT re-emitting to listeners
      notifyRbacInvalidated(55)
      expect(events).toEqual([55]) // no broadcast loop!
      expect(await hasPermission(55, 'reports.export')).toBe(false)

      // Global flush emits undefined
      flushRbacCache()
      expect(events).toEqual([55, undefined])

      // Peer global invalidation clears silently
      notifyRbacInvalidated()
      expect(events).toEqual([55, undefined])
    }
    finally {
      unsubscribe()
    }

    // After unsubscribe, no further events fire
    await givePermission(55, perm.name)
    expect(events).toEqual([55, undefined])
  })
})

describe('Bounded memory stores (MemoryPasswordConfirmationStore & MemoryRememberTokenStore)', () => {
  test('MemoryPasswordConfirmationStore honors TTL expiry, prunes expired entries, and enforces maxEntries cap', () => {
    let clock = 1_000_000
    const store = new MemoryPasswordConfirmationStore({ maxEntries: 3, now: () => clock })

    store.set('u1', clock, 10) // expires at 1_010_000
    store.set('u2', clock, 30) // expires at 1_030_000
    store.set('u3', clock, 30) // expires at 1_030_000
    expect(store.size).toBe(3)

    // Advance past u1's TTL
    clock += 15_000
    expect(store.get('u1')).toBeNull()
    expect(store.size).toBe(2)

    // Add u4 and u5 -> exceeds maxEntries=3, evicts LRU oldest (u2, since u3 was inserted later)
    store.set('u4', clock, 30)
    // Touch u2 so u3 becomes LRU oldest
    expect(store.get('u2')).toBe(1_000_000)
    store.set('u5', clock, 30)
    expect(store.size).toBe(3)
    expect(store.get('u3')).toBeNull() // evicted
    expect(store.get('u2')).toBe(1_000_000)
    expect(store.get('u4')).toBe(clock)
    expect(store.get('u5')).toBe(clock)
  })

  test('MemoryRememberTokenStore prunes expired records on write/read and enforces maxEntries cap', async () => {
    let clock = 2_000_000
    const store = new MemoryRememberTokenStore({ maxEntries: 3, now: () => clock })

    const t1 = await createRememberToken(1, { store, maxAge: 10, now: clock })
    const t2 = await createRememberToken(2, { store, maxAge: 100, now: clock })
    const t3 = await createRememberToken(3, { store, maxAge: 100, now: clock })
    expect(store.size).toBe(3)

    // Advance past t1 expiry -> read prunes t1
    clock += 15_000
    expect(store.findBySelector(t1.selector)).toBeNull()
    expect(store.size).toBe(2)

    // Fill past maxEntries=3 -> oldest unexpired (t2) is evicted
    const t4 = await createRememberToken(4, { store, maxAge: 100, now: clock })
    const t5 = await createRememberToken(5, { store, maxAge: 100, now: clock })
    expect(store.size).toBe(3)
    expect(store.findBySelector(t2.selector)).toBeNull()
    expect(store.findBySelector(t3.selector)).not.toBeNull()
    expect(store.findBySelector(t4.selector)).not.toBeNull()
    expect(store.findBySelector(t5.selector)).not.toBeNull()
  })
})

describe('Auth Action Hardening (CSRF rotation & MagicLink no-store headers)', () => {
  const ACTIONS_DIR = resolve(import.meta.dir, '../../../defaults/app/Actions/Auth')
  const csrfRotatedActions = [
    'LoginAction.ts',
    'RegisterAction.ts',
    'VerifyTwoFactorLoginAction.ts',
    'MagicLinkConsumeAction.ts',
    'LogoutAction.ts',
  ]

  test.each(csrfRotatedActions)('%s imports and appends rotated X-CSRF-Token cookie via createCsrfCookie', (file) => {
    const source = readFileSync(resolve(ACTIONS_DIR, file), 'utf8')
    expect(source).toContain('createCsrfCookie')
    expect(source).toContain("append('Set-Cookie', createCsrfCookie(")
  })

  test('MagicLinkConsumeAction sets Cache-Control: private, no-store and Pragma: no-cache', () => {
    const source = readFileSync(resolve(ACTIONS_DIR, 'MagicLinkConsumeAction.ts'), 'utf8')
    expect(source).toContain("'Cache-Control': 'private, no-store'")
    expect(source).toContain("'Pragma': 'no-cache'")
  })
})
