import type { PermissionRecord, RbacStore, RoleRecord } from '../src/rbac'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig, sqlDateTime } from '@stacksjs/database/runtime'
import { ormReady, User } from '@stacksjs/orm'
import { enhanceRequest, runWithRequest } from '@stacksjs/router'
import { makeHash } from '@stacksjs/security'
import { Auth } from '../src/authentication'
import {
  assignRole,
  createPermission,
  createRole,
  flushRbacCache,
  getUserPermissions,
  getUserRoles,
  givePermissionToRole,
  hasPermission,
  hasRole,
  removeAllRoles,
  removeRole,
  setRbacStore,
} from '../src/rbac'
import { createBqbRbacStore } from '../src/rbac-store-bqb'
import {
  createRememberToken,
  DatabaseRememberTokenStore,
  MemoryRememberTokenStore,
  verifyRememberCookie,
} from '../src/remember-me'
import {
  resolveSessionTouchIntervalMs,
  sessionLogin,
  sessionUser,
} from '../src/session-auth'
import { createBrowserSessionCredential, sessionCredentialIdentifier } from '../src/session-credential'

describe('Auth Round 4: session fixation, touch debounce, SQL scoped RBAC & remember-me schema', () => {
  let releaseLock: () => void
  let tempDir: string

  beforeAll(async () => {
    releaseLock = await acquireDbConfigLock()
    tempDir = mkdtempSync(join(tmpdir(), 'stacks-auth-r4-'))
    const dbPath = join(tempDir, 'auth.sqlite')
    await ensureDatabaseConfigLoaded()
    initializeDbConfig({
      app: { env: 'testing' },
      database: {
        default: 'sqlite',
        connections: {
          sqlite: { database: dbPath },
        },
        queryLogging: { enabled: false },
      },
    })
    await ormReady

    await db.unsafe(`CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password TEXT NOT NULL,
      password_changed_at TEXT,
      last_login_at TEXT,
      deleted_at TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`).execute()
    await db.unsafe(`CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      ip_address TEXT,
      user_agent TEXT,
      payload TEXT NOT NULL DEFAULT '{}',
      last_activity INTEGER NOT NULL,
      expires_at TEXT NOT NULL
    )`).execute()
    await db.unsafe(`CREATE TABLE IF NOT EXISTS auth_browser_sessions (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      ip_address TEXT,
      user_agent TEXT,
      payload TEXT NOT NULL DEFAULT '{}',
      last_activity INTEGER NOT NULL,
      expires_at TEXT NOT NULL
    )`).execute()
  })

  afterEach(() => {
    delete process.env.AUTH_SESSION_TOUCH_INTERVAL
    delete process.env.AUTH_SESSION_TOUCH_INTERVAL_MS
    Auth.useRememberTokenStore(new MemoryRememberTokenStore())
  })

  afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true })
    releaseLock()
  })

  describe('session fixation & sessionUser debounce/dedup', () => {
    it('revokes an existing session_id cookie on sessionLogin() before creating a new session', async () => {
      const pw = await makeHash('CorrectHorseBatteryStaple1!')
      await db.insertInto('users').values({
        name: 'Alice Fixation',
        email: 'fixation@example.test',
        password: pw,
      }).execute()
      const userRow = await db.primary.selectFrom('users').where('email', '=', 'fixation@example.test').select('id').executeTakeFirstOrThrow()

      const preLoginId = 'a'.repeat(64)
      await db.insertInto('sessions').values({
        id: preLoginId,
        user_id: Number(userRow.id),
        payload: '{}',
        last_activity: Math.floor(Date.now() / 1000),
        expires_at: sqlDateTime(new Date(Date.now() + 60 * 60 * 1000)),
      }).execute()

      const req = enhanceRequest(new Request('http://localhost/login', {
        method: 'POST',
        headers: { cookie: `session_id=${preLoginId}` },
      }) as any)

      const result = await runWithRequest(req, () =>
        sessionLogin('fixation@example.test', 'CorrectHorseBatteryStaple1!'),
      )

      expect(result.sessionId).not.toBe(preLoginId)
      const oldRow = await db.primary.selectFrom('sessions').where('id', '=', preLoginId).select('id').executeTakeFirst()
      expect(oldRow).toBeUndefined()
      const newRow = await db.primary.selectFrom('sessions').where('id', '=', result.sessionId).select('id').executeTakeFirst()
      expect(newRow?.id).toBe(result.sessionId)
    })

    it('debounces touchSessionActivity() within touchIntervalMs and updates once stale', async () => {
      const userRow = await db.primary.selectFrom('users').where('email', '=', 'fixation@example.test').select('id').executeTakeFirstOrThrow()
      const userId = Number(userRow.id)
      const nowSec = Math.floor(Date.now() / 1000)
      const recentActivity = nowSec - 10
      const bsRawId = createBrowserSessionCredential()
      const hashedId = sessionCredentialIdentifier(bsRawId)!

      await db.insertInto('auth_browser_sessions').values({
        id: hashedId,
        user_id: userId,
        payload: '{}',
        last_activity: recentActivity,
        expires_at: sqlDateTime(new Date(Date.now() + 60 * 60 * 1000)),
      }).execute()

      // Within 60s default debounce -> no UPDATE
      const resolved1 = await sessionUser(bsRawId)
      expect(resolved1?.id).toBe(userId)
      const afterRecent = await db.primary.selectFrom('auth_browser_sessions').where('id', '=', hashedId).select('last_activity').executeTakeFirstOrThrow()
      expect(Number(afterRecent.last_activity)).toBe(recentActivity)

      // Move last_activity to 90s ago -> exceeds 60s default -> UPDATE fires
      const staleActivity = nowSec - 90
      await db.updateTable('auth_browser_sessions').set({ last_activity: staleActivity }).where('id', '=', hashedId).execute()

      const resolved2 = await sessionUser(bsRawId)
      expect(resolved2?.id).toBe(userId)
      const afterStale = await db.primary.selectFrom('auth_browser_sessions').where('id', '=', hashedId).select('last_activity').executeTakeFirstOrThrow()
      expect(Number(afterStale.last_activity)).toBeGreaterThanOrEqual(nowSec)

      // Configurable via env
      process.env.AUTH_SESSION_TOUCH_INTERVAL = '120'
      expect(resolveSessionTouchIntervalMs()).toBe(120_000)
      process.env.AUTH_SESSION_TOUCH_INTERVAL_MS = '15000'
      expect(resolveSessionTouchIntervalMs()).toBe(15_000)
    })

    it('cleans up orphaned session using single User.find lookup when owner does not exist', async () => {
      const orphanId = 'c'.repeat(64)
      await db.insertInto('sessions').values({
        id: orphanId,
        user_id: 999_999,
        payload: '{}',
        last_activity: Math.floor(Date.now() / 1000),
        expires_at: sqlDateTime(new Date(Date.now() + 60 * 60 * 1000)),
      }).execute()

      const found = await sessionUser(orphanId)
      expect(found).toBeUndefined()
      const remaining = await db.primary.selectFrom('sessions').where('id', '=', orphanId).select('id').executeTakeFirst()
      expect(remaining).toBeUndefined()
    })
  })

  describe('SQL-backed scoped RBAC & batched N+1 elimination', () => {
    it('persists team/tenant-scoped roles in user_roles.scope_key and isolates them from global roles', async () => {
      await db.unsafe('DROP TABLE IF EXISTS role_permissions').execute()
      await db.unsafe('DROP TABLE IF EXISTS user_permissions').execute()
      await db.unsafe('DROP TABLE IF EXISTS user_roles').execute()
      await db.unsafe('DROP TABLE IF EXISTS permissions').execute()
      await db.unsafe('DROP TABLE IF EXISTS roles').execute()

      await db.unsafe(`CREATE TABLE roles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        guard_name TEXT NOT NULL DEFAULT 'web',
        description TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT,
        UNIQUE (name, guard_name)
      )`).execute()
      await db.unsafe(`CREATE TABLE permissions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        guard_name TEXT NOT NULL DEFAULT 'web',
        description TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT,
        UNIQUE (name, guard_name)
      )`).execute()
      await db.unsafe(`CREATE TABLE user_roles (
        user_id INTEGER NOT NULL,
        role_id INTEGER NOT NULL,
        scope_key TEXT NOT NULL DEFAULT '',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, role_id, scope_key)
      )`).execute()
      await db.unsafe(`CREATE TABLE user_permissions (
        user_id INTEGER NOT NULL,
        permission_id INTEGER NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, permission_id)
      )`).execute()
      await db.unsafe(`CREATE TABLE role_permissions (
        role_id INTEGER NOT NULL,
        permission_id INTEGER NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (role_id, permission_id)
      )`).execute()

      setRbacStore(createBqbRbacStore())
      await createRole('admin')
      await createRole('editor')
      await createPermission('posts.publish')
      await givePermissionToRole('admin', 'posts.publish')

      // Assign scoped role in team 10 and global role 'editor'
      await assignRole(7, 'admin', { teamId: 10 })
      await assignRole(7, 'editor')

      // Recreate store + flush cache to prove SQL persistence (not in-memory!)
      setRbacStore(createBqbRbacStore())
      flushRbacCache()

      expect(await hasRole(7, 'admin', { teamId: 10 })).toBe(true)
      expect(await hasRole(7, 'admin', { teamId: 20 })).toBe(false)
      expect(await hasRole(7, 'admin')).toBe(false)
      expect(await hasRole(7, 'editor')).toBe(true)
      expect(await hasPermission(7, 'posts.publish', { teamId: 10 })).toBe(true)
      expect(await hasPermission(7, 'posts.publish')).toBe(false)

      // Removing scoped role leaves global role untouched
      await removeRole(7, 'admin', { teamId: 10 })
      expect(await hasRole(7, 'admin', { teamId: 10 })).toBe(false)
      expect(await hasRole(7, 'editor')).toBe(true)

      // Assign two scopes and verify removeAllRoles only removes target scope
      await assignRole(7, 'admin', { tenantId: 'acme', teamId: 1 })
      await assignRole(7, 'admin', { tenantId: 'acme', teamId: 2 })
      await removeAllRoles(7, { tenantId: 'acme', teamId: 1 })
      expect(await hasRole(7, 'admin', { tenantId: 'acme', teamId: 1 })).toBe(false)
      expect(await hasRole(7, 'admin', { tenantId: 'acme', teamId: 2 })).toBe(true)
      expect(await hasRole(7, 'editor')).toBe(true)
    })

    it('falls back safely on legacy user_roles table without scope_key column', async () => {
      await db.unsafe('DROP TABLE IF EXISTS user_roles').execute()
      await db.unsafe(`CREATE TABLE user_roles (
        user_id INTEGER NOT NULL,
        role_id INTEGER NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, role_id)
      )`).execute()

      setRbacStore(createBqbRbacStore())
      flushRbacCache()

      await assignRole(9, 'admin', { teamId: 55 })
      expect(await hasRole(9, 'admin', { teamId: 55 })).toBe(true)
      expect(await hasRole(9, 'admin', { teamId: 56 })).toBe(false)
      await removeRole(9, 'admin', { teamId: 55 })
      expect(await hasRole(9, 'admin', { teamId: 55 })).toBe(false)
    })

    it('uses batched findRolesByIds and getPermissionsForRoles instead of N+1 loops', async () => {
      const roles: RoleRecord[] = [
        { id: 1, name: 'r1', guard_name: 'web' },
        { id: 2, name: 'r2', guard_name: 'web' },
        { id: 3, name: 'r3', guard_name: 'web' },
      ]
      const perms: PermissionRecord[] = [
        { id: 10, name: 'p1', guard_name: 'web' },
        { id: 11, name: 'p2', guard_name: 'web' },
      ]

      let singleRoleCalls = 0
      let batchRoleCalls = 0
      let singlePermCalls = 0
      let batchPermCalls = 0

      const mockStore: RbacStore = {
        async findRoleByName(name) { return roles.find(r => r.name === name) ?? null },
        async findRoleById(id) { singleRoleCalls++; return roles.find(r => r.id === id) ?? null },
        async findRolesByIds(ids) { batchRoleCalls++; return roles.filter(r => ids.includes(r.id)) },
        async createRole(name) { return { id: 99, name, guard_name: 'web' } },
        async deleteRole() {},
        async getAllRoles() { return roles },
        async findPermissionByName() { return null },
        async findPermissionById() { return null },
        async createPermission(name) { return { id: 99, name, guard_name: 'web' } },
        async deletePermission() {},
        async getAllPermissions() { return perms },
        async getUserRoles() { return roles },
        async assignRoleToUser() {},
        async removeRoleFromUser() {},
        async removeAllRolesFromUser() {},
        async syncUserRoles() {},
        async getUserDirectPermissions() { return [] },
        async assignPermissionToUser() {},
        async removePermissionFromUser() {},
        async removeAllPermissionsFromUser() {},
        async syncUserPermissions() {},
        async getRolePermissions() { singlePermCalls++; return perms },
        async getPermissionsForRoles() { batchPermCalls++; return perms },
        async assignPermissionToRole() {},
        async removePermissionFromRole() {},
        async syncRolePermissions() {},
      }

      setRbacStore(mockStore)
      await assignRole(12, 'r1', { teamId: 3 })
      await assignRole(12, 'r2', { teamId: 3 })
      await assignRole(12, 'r3', { teamId: 3 })

      const loadedRoles = await getUserRoles(12, { teamId: 3 })
      expect(loadedRoles).toHaveLength(3)
      expect(batchRoleCalls).toBe(1)
      expect(singleRoleCalls).toBe(0)

      const loadedPerms = await getUserPermissions(12, { teamId: 3 })
      expect(loadedPerms).toHaveLength(2)
      expect(batchPermCalls).toBe(1)
      expect(singlePermCalls).toBe(0)
    })
  })

  describe('DatabaseRememberTokenStore.ensureSchema & Auth.rotatedRememberCookie', () => {
    it('idempotently creates remember_tokens table and supports rotatedRememberCookie consumption per request', async () => {
      const store = new DatabaseRememberTokenStore('remember_tokens_r4')
      await store.ensureSchema()
      // Calling a second time is idempotent
      await store.ensureSchema()

      const userRow = await db.primary.selectFrom('users').where('email', '=', 'fixation@example.test').select('id').executeTakeFirstOrThrow()
      const userId = Number(userRow.id)
      const created = await createRememberToken(userId, { store })

      // Verify direct DB persistence & rotation
      const verifiedDirect = await verifyRememberCookie(created.cookie, store, { rotate: true })
      expect(verifiedDirect.valid).toBe(true)
      expect(Number(verifiedDirect.userId)).toBe(userId)
      expect(verifiedDirect.rotated?.cookie).toBeDefined()

      // Wire into Auth using the rotated cookie and verify per-request rotatedRememberCookie() & consumeRotatedRememberCookie()
      Auth.useRememberTokenStore(store)
      const req = enhanceRequest(new Request('http://localhost/dashboard', {
        headers: { cookie: verifiedDirect.rotated!.cookie },
      }) as any)

      await runWithRequest(req, async () => {
        const user = await Auth.user()
        expect(user?.id).toBe(userId)
        expect(Auth.viaRemember()).toBe(true)

        const peek = Auth.rotatedRememberCookie()
        expect(peek).toBeDefined()
        expect(peek).toContain('stacks_remember=')

        // Peek does not clear
        expect(Auth.rotatedRememberCookie()).toBe(peek)

        // Consume returns once and clears
        const consumed = Auth.consumeRotatedRememberCookie()
        expect(consumed).toBe(peek)
        expect(Auth.rotatedRememberCookie()).toBeUndefined()
      })

      // Ensure User model reference stays exercised
      expect(await User.find(userId)).toBeDefined()
    })
  })
})
