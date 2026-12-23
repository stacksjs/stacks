import type { PermissionRecord, RbacStore, RoleRecord } from '../src'
import { afterEach, describe, expect, it } from 'bun:test'
import { makeHash } from '@stacksjs/security'
import {
  AuthorizationException,
  AuthorizationResponse,
  clearPasswordConfirmation,
  clearRememberCookie,
  confirmPassword,
  createPasswordConfirmMiddleware,
  createPermission,
  createRememberToken,
  createRole,
  defineRolePermissions,
  extractRememberCookie,
  flushRbacCache,
  Gate,
  getPasswordConfirmedAt,
  givePermission,
  givePermissionToRole,
  hasAllPermissions,
  hasAllRoles,
  hasConfirmedPassword,
  hasFreshPermission,
  hasFreshRole,
  hasPermission,
  hasRole,
  matchesPermission,
  MemoryPasswordConfirmationStore,
  MemoryRememberTokenStore,
  notifyRbacInvalidated,
  onRbacCacheInvalidate,
  parseRememberCookie,
  Rbac,
  resetPasswordConfirmationStore,
  revokeRememberTokens,
  setRbacStore,
  syncPermissions,
  syncRoles,
  verifyRememberCookie,
} from '../src'

function createMemoryRbacStore(): RbacStore & { roles: Map<number, RoleRecord>, perms: Map<number, PermissionRecord> } {
  let nextRoleId = 1
  let nextPermId = 1
  const roles = new Map<number, RoleRecord>()
  const perms = new Map<number, PermissionRecord>()
  const userRoles = new Map<number, Set<number>>()
  const userPerms = new Map<number, Set<number>>()
  const rolePerms = new Map<number, Set<number>>()

  return {
    roles,
    perms,
    async findRoleByName(name, guardName = 'web') {
      for (const r of roles.values()) {
        if (r.name === name && r.guard_name === guardName) return r
      }
      return null
    },
    async findRoleById(id) { return roles.get(id) ?? null },
    async createRole(name, guardName = 'web', description) {
      const rec: RoleRecord = { id: nextRoleId++, name, guard_name: guardName, description }
      roles.set(rec.id, rec)
      return rec
    },
    async deleteRole(id) {
      roles.delete(id)
      rolePerms.delete(id)
      for (const s of userRoles.values()) s.delete(id)
    },
    async getAllRoles(guardName) {
      const list = [...roles.values()]
      return guardName ? list.filter(r => r.guard_name === guardName) : list
    },
    async findPermissionByName(name, guardName = 'web') {
      for (const p of perms.values()) {
        if (p.name === name && p.guard_name === guardName) return p
      }
      return null
    },
    async findPermissionById(id) { return perms.get(id) ?? null },
    async createPermission(name, guardName = 'web', description) {
      const rec: PermissionRecord = { id: nextPermId++, name, guard_name: guardName, description }
      perms.set(rec.id, rec)
      return rec
    },
    async deletePermission(id) {
      perms.delete(id)
      for (const s of userPerms.values()) s.delete(id)
      for (const s of rolePerms.values()) s.delete(id)
    },
    async getAllPermissions(guardName) {
      const list = [...perms.values()]
      return guardName ? list.filter(p => p.guard_name === guardName) : list
    },
    async getUserRoles(userId) {
      return [...(userRoles.get(userId) ?? [])].map(id => roles.get(id)).filter(Boolean) as RoleRecord[]
    },
    async assignRoleToUser(userId, roleId) {
      if (!userRoles.has(userId)) userRoles.set(userId, new Set())
      userRoles.get(userId)!.add(roleId)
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
      return [...(userPerms.get(userId) ?? [])].map(id => perms.get(id)).filter(Boolean) as PermissionRecord[]
    },
    async assignPermissionToUser(userId, permissionId) {
      if (!userPerms.has(userId)) userPerms.set(userId, new Set())
      userPerms.get(userId)!.add(permissionId)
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
      return [...(rolePerms.get(roleId) ?? [])].map(id => perms.get(id)).filter(Boolean) as PermissionRecord[]
    },
    async assignPermissionToRole(roleId, permissionId) {
      if (!rolePerms.has(roleId)) rolePerms.set(roleId, new Set())
      rolePerms.get(roleId)!.add(permissionId)
    },
    async removePermissionFromRole(roleId, permissionId) {
      rolePerms.get(roleId)?.delete(permissionId)
    },
    async syncRolePermissions(roleId, permissionIds) {
      rolePerms.set(roleId, new Set(permissionIds))
    },
  }
}

afterEach(() => {
  Gate.flush()
  flushRbacCache()
  resetPasswordConfirmationStore()
})

describe('Wildcard permission matching & defineRolePermissions edge cases', () => {
  it('enforces exact, prefix, colon, and inner wildcards while rejecting prefix collisions and empty segments', () => {
    expect(matchesPermission('*', 'anything.nested.here')).toBe(true)
    expect(matchesPermission('posts.*', 'posts.edit')).toBe(true)
    expect(matchesPermission('posts.*', 'posts.comments.delete')).toBe(true)
    expect(matchesPermission('posts:*', 'posts:edit')).toBe(true)
    expect(matchesPermission('*.read', 'posts.read')).toBe(true)
    expect(matchesPermission('admin.*.edit', 'admin.users.edit')).toBe(true)
    expect(matchesPermission('admin:*:read', 'admin:billing:read')).toBe(true)

    // Prefix collisions and separator mismatches must fail
    expect(matchesPermission('posts.*', 'posts')).toBe(false)
    expect(matchesPermission('posts.*', 'posts2.edit')).toBe(false)
    expect(matchesPermission('posts:*', 'posts.edit')).toBe(false)
    expect(matchesPermission('*.read', 'a.b.read')).toBe(false) // single-segment wildcard
    expect(matchesPermission('admin.*.edit', 'admin.a.b.edit')).toBe(false)

    // Empty segments and empty inputs must fail on BOTH fast path and general path
    expect(matchesPermission('', 'posts.edit')).toBe(false)
    expect(matchesPermission('posts.*', '')).toBe(false)
    expect(matchesPermission('posts.*', 'posts.')).toBe(false)
    expect(matchesPermission('posts.*', 'posts..')).toBe(false)
    expect(matchesPermission('posts.*', 'posts..edit')).toBe(false)
    expect(matchesPermission('posts.*', 'posts.edit.')).toBe(false)
    expect(matchesPermission('posts:*', 'posts::edit')).toBe(false)
    expect(matchesPermission('*.read', '.read')).toBe(false)
    expect(matchesPermission('admin.*.edit', 'admin..edit')).toBe(false)
  })

  it('defineRolePermissions resists prototype keys, returns frozen lists, and fails closed on empty canAll/null subjects', () => {
    const acl = defineRolePermissions({
      owner: ['*'],
      editor: ['posts.*', '*.read'],
      viewer: ['posts.read'],
    } as const)

    expect(acl.can({ role: 'editor' }, 'posts.publish')).toBe(true)
    expect(acl.can({ role: 'editor' }, 'comments.read')).toBe(true)
    expect(acl.can({ role: 'editor' }, 'comments.delete')).toBe(false)
    expect(acl.canAny({ role: 'viewer' }, ['posts.delete', 'posts.read'])).toBe(true)
    expect(acl.canAny({ role: 'viewer' }, [])).toBe(false)
    expect(acl.canAll({ role: 'owner' }, [])).toBe(false) // empty requirement fails closed
    expect(acl.can(null, 'posts.read')).toBe(false)
    expect(acl.can(undefined, 'posts.read')).toBe(false)

    // Prototype keys never leak Object.prototype properties
    expect(acl.forRole('__proto__' as any)).toEqual([])
    expect(acl.forRole('toString' as any)).toEqual([])
    expect(acl.roleCan('constructor' as any, 'anything')).toBe(false)
    expect(Object.isFrozen(acl.forRole('editor'))).toBe(true)
  })
})

describe('RBAC multi-guard, scoped roles, cache invalidation, and ID validation edge cases', () => {
  it('isolates guards on syncRoles/syncPermissions, isolates tenant/team scopes, and coordinates cache invalidation', async () => {
    const store = createMemoryRbacStore()
    setRbacStore(store)

    await createRole('admin', 'web')
    await createRole('editor', 'web')
    await createRole('api-admin', 'api')
    await createPermission('posts.*', 'web')
    await createPermission('billing.read', 'web')
    await createPermission('tokens.manage', 'api')

    await givePermissionToRole('admin', 'posts.*', 'web')
    await givePermissionToRole('api-admin', 'tokens.manage', 'api')

    await Rbac.assignRole(1, 'admin', 'web')
    await Rbac.assignRole(1, 'api-admin', 'api')
    await givePermission(1, 'billing.read', 'web')
    await givePermission(1, 'tokens.manage', 'api')

    // Syncing `web` roles preserves `api` roles; syncing `web` permissions preserves `api` permissions
    await syncRoles(1, ['editor'], 'web')
    expect(await hasRole(1, 'editor', 'web')).toBe(true)
    expect(await hasRole(1, 'admin', 'web')).toBe(false)
    expect(await hasRole(1, 'api-admin', 'api')).toBe(true)

    await syncPermissions(1, [], 'web')
    expect(await hasPermission(1, 'billing.read', 'web')).toBe(false)
    expect(await hasPermission(1, 'tokens.manage', 'api')).toBe(true)

    // Scoped tenant/team roles do not bleed across tenants or into unscoped checks
    await Rbac.assignRole(2, 'admin', { guardName: 'web', tenantId: 'acme', teamId: 10 })
    expect(await hasRole(2, 'admin', { guardName: 'web', tenantId: 'acme', teamId: 10 })).toBe(true)
    expect(await hasPermission(2, 'posts.delete', { guardName: 'web', tenantId: 'acme', teamId: 10 })).toBe(true)
    expect(await hasRole(2, 'admin', { guardName: 'web', tenantId: 'other', teamId: 10 })).toBe(false)
    expect(await hasRole(2, 'admin', 'web')).toBe(false)

    // Cache invalidation listener fires on local mutations, NOT on external notifyRbacInvalidated
    const events: Array<number | undefined> = []
    const unsub = onRbacCacheInvalidate(uid => events.push(uid))
    try {
      // Prime cache for user 1
      expect(await hasRole(1, 'editor', 'web')).toBe(true)
      // Simulate external revocation directly in backing store without local mutation
      await store.removeAllRolesFromUser(1)
      // Cached check still sees stale true until notified; fresh check sees false immediately
      expect(await hasFreshRole(1, 'editor', 'web')).toBe(false)
      expect(await hasFreshPermission(1, 'posts.edit', 'web')).toBe(false)

      const countBeforeNotify = events.length
      notifyRbacInvalidated(1)
      expect(events.length).toBe(countBeforeNotify) // no feedback loop
      expect(await hasRole(1, 'editor', 'web')).toBe(false)
    }
    finally {
      unsub()
    }

    // Fail-closed empty sets & user ID coercion/validation
    expect(await hasAllRoles(1, [])).toBe(false)
    expect(await hasAllPermissions(1, [])).toBe(false)
    // Postgres BIGSERIAL string & bigint IDs work
    await Rbac.assignRole({ id: '42' as any }, 'editor', 'web')
    expect(await hasRole({ id: 42n as any }, 'editor', 'web')).toBe(true)
    // Invalid user IDs throw TypeError rather than colliding on cache slots
    for (const badUser of [0, -5, Number.NaN, { id: undefined }, { id: true }, { id: ['1'] }, { id: Number.MAX_SAFE_INTEGER + 1 }]) {
      await expect(hasRole(badUser as any, 'editor')).rejects.toThrow(TypeError)
    }
  })
})

describe('Gate deny precedence, after-hook lockdown, and policy bypass prevention', () => {
  it('enforces Gate.before() deny, Gate.after() lockdown override, and blocks reserved/prototype policy members & spoofed responses', async () => {
    const user = { id: 1, email: 'ada@example.com' } as any
    class Document {
      constructor(public ownerId: number) {}
    }
    class DocumentPolicy {
      before(_u: any, ability: string) {
        if (ability === 'force-deny') return false
        return null
      }

      view(u: any, doc: Document) {
        return u?.id === doc.ownerId
      }

      allow() {
        return AuthorizationResponse.allow('should never be callable as ability')
      }

      secret() {
        return AuthorizationResponse.denyAsNotFound('Hidden', 'E_HIDDEN')
      }
    }

    Gate.policy('Document', DocumentPolicy)
    Gate.define('edit-site', () => true)
    Gate.define('bad-return', () => ({ id: 1 }) as any)
    Gate.define('spoof-response', () => ({ isAllowed: true, message: 'fake' }) as any)

    const doc = new Document(1)
    expect(await Gate.allows('view', user, doc)).toBe(true)
    // Policy `before()` deny takes precedence over everything in policy
    expect(await Gate.allows('force-deny', user, doc)).toBe(false)
    // Reserved policy helpers & Object.prototype methods cannot be called as abilities
    expect(await Gate.allows('allow', user, doc)).toBe(false)
    expect(await Gate.allows('constructor', user, doc)).toBe(false)
    expect(await Gate.allows('toString', user, doc)).toBe(false)
    expect((await Gate.inspectFor('Document', 'allow', user, doc))?.denied()).toBe(true)

    // Returning a non-boolean or duck-typed fake AuthorizationResponse throws TypeError
    await expect(Gate.allows('bad-return', user)).rejects.toThrow(TypeError)
    await expect(Gate.allows('spoof-response', user)).rejects.toThrow(TypeError)

    // AuthorizationException preserves custom 404 status and code
    try {
      await Gate.authorize('secret', user, doc)
      expect.unreachable()
    }
    catch (err) {
      expect(err).toBeInstanceOf(AuthorizationException)
      expect((err as AuthorizationException).status).toBe(404)
      expect((err as AuthorizationException).code).toBe('E_HIDDEN')
    }

    // Gate.all([]) fails closed
    expect(await Gate.all([], user)).toBe(false)

    // Gate.before() returning true allows even undefined abilities, BUT Gate.after() returning false overrides it (kill-switch)
    Gate.before(() => true)
    expect(await Gate.allows('anything', user)).toBe(true)

    Gate.after(() => false)
    expect(await Gate.allows('anything', user)).toBe(false)
    expect(await Gate.allows('view', user, doc)).toBe(false)
    expect((await Gate.inspectFor('Document', 'view', user, doc))?.isAllowed).toBe(false)
  })
})

describe('Password confirmation TTL, expiry, LRU eviction, and middleware edge cases', () => {
  it('verifies hashes, enforces exact TTL expiry, fails closed on NaN/zero timeout, and applies LRU eviction', async () => {
    let now = 2_000_000
    const store = new MemoryPasswordConfirmationStore({ maxEntries: 2, now: () => now })
    const hash = await makeHash('CorrectHorseBatteryStaple')
    const user = { id: 101, password: hash }

    // Wrong password, missing user, or missing password hash all fail safely
    expect(await confirmPassword(user, 'wrong-password', { store, now: () => now })).toBe(false)
    expect(await confirmPassword(null, 'CorrectHorseBatteryStaple', { store, now: () => now })).toBe(false)
    expect(await confirmPassword({ id: 101, password: null }, 'CorrectHorseBatteryStaple', { store, now: () => now })).toBe(false)
    await expect(confirmPassword({ password: hash }, 'CorrectHorseBatteryStaple', { store, now: () => now }))
      .rejects.toThrow(/requires a user id/)

    // Valid password records confirmation timestamp
    expect(await confirmPassword(user, 'CorrectHorseBatteryStaple', { store, timeoutSeconds: 60, now: () => now })).toBe(true)
    expect(await getPasswordConfirmedAt(101, { store, now: () => now })).toBe(2_000_000)

    // Still valid right at boundary (59_999ms and 60_000ms), wait: store expires at `expiresAtMs <= now`
    now += 59_999
    expect(await hasConfirmedPassword(101, 60, { store, now: () => now })).toBe(true)

    // NaN or <= 0 timeout fails closed and deletes entry
    expect(await hasConfirmedPassword(101, Number.NaN, { store, now: () => now })).toBe(false)
    expect(await getPasswordConfirmedAt(101, { store, now: () => now })).toBeNull()

    // Re-confirm and test expiry past window
    now = 3_000_000
    await confirmPassword(user, 'CorrectHorseBatteryStaple', { store, timeoutSeconds: 10, now: () => now })
    now += 10_000
    expect(await hasConfirmedPassword(101, 10, { store, now: () => now })).toBe(false)

    // LRU eviction: reading 'a' refreshes it so inserting 'c' evicts 'b' instead of 'a'
    store.set('a', now, 60)
    store.set('b', now, 60)
    expect(store.get('a', now)).toBe(now) // 'a' becomes MRU
    store.set('c', now, 60) // 'b' evicted
    expect(store.get('a', now)).toBe(now)
    expect(store.get('b', now)).toBeNull()
    expect(store.get('c', now)).toBe(now)

    expect(() => new MemoryPasswordConfirmationStore({ maxEntries: 0 })).toThrow(RangeError)

    await clearPasswordConfirmation('a', { store })
    expect(store.get('a', now)).toBeNull()
  })

  it('middleware returns 423 JSON for API/XHR requests, 302 redirect for HTML, and passes through when confirmed', async () => {
    let now = 5_000_000
    const store = new MemoryPasswordConfirmationStore({ now: () => now })
    const mw = createPasswordConfirmMiddleware({
      timeoutSeconds: 120,
      redirectTo: '/auth/confirm',
      store,
      now: () => now,
      resolveKey: req => req.headers.get('x-user-id'),
    })

    // Unconfirmed API request -> 423 Locked + Cache-Control: no-store
    const apiRes = await mw(
      new Request('https://app.test/api/billing/delete', { headers: { 'x-user-id': '7' } }),
      () => new Response('allowed'),
    )
    expect(apiRes.status).toBe(423)
    expect(apiRes.headers.get('cache-control')).toBe('no-store')
    expect(await apiRes.json()).toEqual({ message: 'Password confirmation required.' })

    // Unconfirmed HTML request -> 302 redirect
    const htmlRes = await mw(
      new Request('https://app.test/settings/danger', { headers: { 'x-user-id': '7', 'Accept': 'text/html' } }),
      () => new Response('allowed'),
    )
    expect(htmlRes.status).toBe(302)
    expect(htmlRes.headers.get('location')).toBe('/auth/confirm?redirect=%2Fsettings%2Fdanger')
    expect(htmlRes.headers.get('cache-control')).toBe('no-store')

    // Confirmed request passes through to handler
    store.set('7', now, 120)
    const okRes = await mw(
      new Request('https://app.test/api/billing/delete', { headers: { 'x-user-id': '7' } }),
      () => new Response('deleted', { status: 200 }),
    )
    expect(okRes.status).toBe(200)
    expect(await okRes.text()).toBe('deleted')
  })
})

describe('Remember-me token verification, rotation, theft revocation, and tampering edge cases', () => {
  it('rotates tokens on use, prevents replay of consumed tokens, expires on TTL, and revokes all user sessions on tampering', async () => {
    let now = 10_000_000
    const store = new MemoryRememberTokenStore({ now: () => now })

    await expect(createRememberToken(1, { maxAge: 0 })).rejects.toThrow(TypeError)
    await expect(createRememberToken(1, { maxAge: Number.NaN })).rejects.toThrow(TypeError)

    const tokenA = await createRememberToken(42, { store, maxAge: 3600, now })
    const tokenB = await createRememberToken(42, { store, maxAge: 3600, now })
    const otherUserToken = await createRememberToken(99, { store, maxAge: 3600, now })

    // Plaintext validator is never stored verbatim
    expect(tokenA.record.validatorHash).not.toBe(tokenA.validator)
    expect(tokenA.record.validatorHash).toHaveLength(64)

    // Valid verification rotates token and consumes the old one
    const res1 = await verifyRememberCookie(tokenA.cookie, store, { now })
    expect(res1.valid).toBe(true)
    expect(res1.userId).toBe(42)
    expect(res1.rotated).toBeDefined()
    expect(res1.rotated!.selector).not.toBe(tokenA.selector)
    expect(res1.rotated!.validator).not.toBe(tokenA.validator)

    // Replay of old consumed tokenA is rejected as not_found
    expect(await verifyRememberCookie(tokenA.cookie, store, { now })).toEqual({
      valid: false,
      reason: 'not_found',
    })

    // Tampering validator on rotated token triggers theft detection: revokes ALL tokens for user 42 (including tokenB), leaves user 99 intact
    const tamperedValidator = `${res1.rotated!.record.userId}|${res1.rotated!.selector}|${'0'.repeat(64)}`
    expect(await verifyRememberCookie(tamperedValidator, store, { now })).toEqual({
      valid: false,
      reason: 'mismatch',
    })
    expect(await verifyRememberCookie(tokenB.cookie, store, { now })).toEqual({
      valid: false,
      reason: 'not_found',
    })
    // Other user's token is untouched
    const otherRes = await verifyRememberCookie(otherUserToken.cookie, store, { now, rotate: false })
    expect(otherRes.valid).toBe(true)
    expect(otherRes.rotated).toBeUndefined()

    // User ID tampering with valid selector + valid validator also triggers mismatch & revokes
    const tokenC = await createRememberToken(55, { store, maxAge: 60, now })
    const tokenD = await createRememberToken(55, { store, maxAge: 60, now })
    const wrongUserCookie = `999|${tokenC.selector}|${tokenC.validator}`
    expect(await verifyRememberCookie(wrongUserCookie, store, { now, revokeAllOnMismatch: false })).toEqual({
      valid: false,
      reason: 'mismatch',
    })
    // revokeAllOnMismatch: false preserved tokenD
    expect((await verifyRememberCookie(tokenD.cookie, store, { now, rotate: false })).valid).toBe(true)

    // Expiry check at exact boundary (`now >= expiresAt`)
    const expiring = await createRememberToken(77, { store, maxAge: 30, now })
    now += 30_000
    expect(await verifyRememberCookie(expiring.cookie, store, { now })).toEqual({
      valid: false,
      reason: 'expired',
    })

    // revokeRememberTokens clears all tokens for user
    const t1 = await createRememberToken(88, { store, maxAge: 60, now })
    await revokeRememberTokens(88, store)
    expect(await verifyRememberCookie(t1.cookie, store, { now })).toEqual({ valid: false, reason: 'not_found' })
  })

  it('parses cookies from headers, rejects malformed shapes, and builds clearing Set-Cookie headers', () => {
    expect(parseRememberCookie('other=1; stacks_remember=42%7Cabcdef12%7C12345678; theme=dark')).toEqual({
      userId: '42',
      selector: 'abcdef12',
      validator: '12345678',
    })
    expect(parseRememberCookie('')).toBeNull()
    expect(parseRememberCookie('42|onlytwo')).toBeNull()
    expect(parseRememberCookie('42|not-hex!|1234')).toBeNull()
    expect(parseRememberCookie('42|abcd|%E0%A4%A')).toBeNull() // invalid URI escape
    expect(parseRememberCookie('|abcd|1234')).toBeNull()

    const req = new Request('https://app.test/', { headers: { Cookie: 'a=1; stacks_remember=7|aa|bb' } })
    expect(extractRememberCookie(req)).toBe('stacks_remember=7|aa|bb')
    expect(extractRememberCookie(new Request('https://app.test/'))).toBeUndefined()

    const cleared = clearRememberCookie({ cookieName: 'custom_rem', domain: 'example.com', secure: true, sameSite: 'Strict' })
    expect(cleared).toContain('custom_rem=;')
    expect(cleared).toContain('Max-Age=0')
    expect(cleared).toContain('HttpOnly')
    expect(cleared).toContain('SameSite=Strict')
    expect(cleared).toContain('Domain=example.com')
    expect(cleared).toContain('Secure')
  })
})
