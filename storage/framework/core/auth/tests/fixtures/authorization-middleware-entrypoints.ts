import assert from 'node:assert/strict'
import type { EnhancedRequest } from '@stacksjs/bun-router'
import type { RbacStore } from '@stacksjs/auth/rbac'
import { defineRouteModelBinding, enhanceRequest, runWithRequest } from '@stacksjs/router'

const root = `${import.meta.dir}/../../../../../..`
const modules = new Map()
for (const name of ['Team', 'EnsureEmailIsVerified', 'Can', 'Role', 'Permission']) {
  modules.set(name, (await import(`${root}/storage/framework/defaults/app/Middleware/${name}.ts`)).default)
}
const auth = await import('@stacksjs/auth')
const gate = await import('@stacksjs/auth/gate')
const rbac = await import('@stacksjs/auth/rbac')
const users = await import('@stacksjs/auth/middleware')
assert.equal(auth.Gate, gate.Gate)
assert.equal(auth.AuthorizationException, gate.AuthorizationException)
assert.equal(auth.setRbacStore, rbac.setRbacStore)
assert.equal(auth.authenticatedUser, users.authenticatedUser)

// A registered store exercises real RBAC lookups and caches. Unexpected store
// operations throw instead of silently supplying a permissive test default.
let privilegedUserId = 1
const reads = {
  async getUserRoles(id: number) {
    return [{ id, name: id === privilegedUserId ? 'admin' : 'viewer', guard_name: 'web' }]
  },
  async getUserDirectPermissions() { return [] },
  async getRolePermissions(id: number) {
    return id === privilegedUserId ? [{ id: 11, name: 'edit', guard_name: 'web' }] : []
  },
}
auth.setRbacStore(new Proxy(reads, {
  get(target, key) {
    assert(key in target, `Unexpected RBAC store operation: ${String(key)}`)
    return Reflect.get(target, key)
  },
}) as unknown as RbacStore)
auth.Gate.define('entrypoint-edit', (user, document: { ownerId: number }) => user?.id === document?.ownerId)
defineRouteModelBinding('document', value => ({ id: Number(value), ownerId: 1 }))

async function check(name: string, user: Record<string, unknown> | undefined, params: Record<string, string> = {}, status?: number, method = 'GET') {
  const req = enhanceRequest(new Request('https://example.test/protected', { method }) as EnhancedRequest)
  req._authenticatedUser = user as any
  req._middlewareParams = params
  req.params = { document: '17' }
  await runWithRequest(req, async () => {
    if (status) {
      await assert.rejects(async () => modules.get(name).handle(req), (error: { status?: number }) => error.status === status)
    }
    else {
      assert.equal(await modules.get(name).handle(req), undefined)
    }
  })
}

// The team middleware reads memberships, as the dashboard does: user 1 owns
// team 8, user 3 is a member of it, user 4 a viewer, user 2 belongs to no team.
const { db, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database/runtime')
const teamsDb = `${(await import('node:os')).tmpdir()}/stacks-entrypoints-${process.pid}.sqlite`
await ensureDatabaseConfigLoaded()
initializeDbConfig({ database: { default: 'sqlite', connections: { sqlite: { database: teamsDb } } } })
await db.unsafe('CREATE TABLE IF NOT EXISTS team_members (id INTEGER PRIMARY KEY AUTOINCREMENT, team_id INTEGER, user_id INTEGER, role TEXT, status TEXT)').execute()
await db.unsafe('DELETE FROM team_members').execute()
await db.unsafe('INSERT INTO team_members (team_id, user_id, role, status) VALUES (8, 1, \'owner\', \'active\'), (8, 3, \'member\', \'active\'), (8, 4, \'viewer\', \'active\')').execute()
try {
  await check('Team', undefined, {}, 401)
  await check('Team', { id: 2 }, {}, 403)
  await check('Team', { id: 1 }, { team: 'owner' })
  await check('Team', { id: 3 }, { team: 'owner' }, 403)

  // Read-only roles are opt-in: a viewer writes until the app says otherwise.
  await check('Team', { id: 4 }, {}, undefined, 'POST')
  const { config } = await import('@stacksjs/config')
  const authConfig = config.auth as { teams?: Record<string, unknown> }
  const teams = authConfig.teams
  // `owner` and a name that is no team role are ignored.
  authConfig.teams = { ...teams, readOnly: ['Viewer', 'owner', 'nobody'] }
  try {
    assert.deepEqual(auth.readOnlyTeamRoles(), ['viewer'])
    for (const method of ['GET', 'HEAD', 'OPTIONS'])
      await check('Team', { id: 4 }, {}, undefined, method)
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      await check('Team', { id: 4 }, {}, 403, method)
      await check('Team', { id: 3 }, {}, undefined, method)
      await check('Team', { id: 1 }, {}, undefined, method)
    }
    // A route that names the role decides for itself, either way.
    await check('Team', { id: 4 }, { team: 'member, viewer' }, undefined, 'POST')
    await check('Team', { id: 4 }, { team: 'member' }, 403, 'POST')
  }
  finally {
    authConfig.teams = teams
  }
}
finally {
  for (const suffix of ['', '-wal', '-shm'])
    (await import('node:fs')).rmSync(`${teamsDb}${suffix}`, { force: true })
}
await check('EnsureEmailIsVerified', undefined, {}, 401)
await check('EnsureEmailIsVerified', { id: 1 }, {}, 403)
await check('EnsureEmailIsVerified', { id: 1, email_verified_at: '2026-09-08 00:00:00' })
for (const [name, key, value] of [['Role', 'role', 'admin'], ['Permission', 'permission', 'edit']] as const) {
  await check(name, undefined, {}, 500)
  await check(name, undefined, { [key]: value }, 401)
  await check(name, { id: 1 }, { [key]: value })
  await check(name, { id: 2 }, { [key]: value }, 403)
}
// Warm middleware must still use each request's requirements and the current
// root RBAC store/cache, including changes to inherited permissions.
for (const privileged of [2, 1]) {
  privilegedUserId = privileged
  auth.flushRbacCache()
  const other = privileged === 1 ? 2 : 1
  await Promise.all([
    check('Role', { id: privileged }, { role: 'missing, admin' }),
    check('Role', { id: other }, { role: 'admin' }, 403),
    check('Role', { id: privileged }, { role: 'viewer' }, 403),
    check('Permission', { id: privileged }, { permission: 'missing, edit' }),
    check('Permission', { id: other }, { permission: 'edit' }, 403),
    check('Permission', { id: privileged }, { permission: 'publish' }, 403),
  ])
}

// Replacing the store must invalidate earlier grants. This store grants only
// a direct permission, so Role must refuse while Permission still allows.
const replacement = {
  async getUserRoles() { return [] },
  async getUserDirectPermissions() { return [{ id: 12, name: 'publish', guard_name: 'web' }] },
  async getRolePermissions() { return [] },
}
auth.setRbacStore(new Proxy(replacement, {
  get(target, key) {
    assert(key in target, `Unexpected RBAC store operation: ${String(key)}`)
    return Reflect.get(target, key)
  },
}) as unknown as RbacStore)
await check('Role', { id: 1 }, { role: 'admin' }, 403)
await check('Permission', { id: 1 }, { permission: 'edit' }, 403)
await check('Permission', { id: 1 }, { permission: 'publish' })

await check('Can', { id: 1 }, { can: 'entrypoint-edit,document' })
await check('Can', { id: 2 }, { can: 'entrypoint-edit,document' }, 403)
await check('Can', undefined, { can: 'entrypoint-edit,document' }, 403)
await check('Can', { id: 1 }, { can: 'entrypoint-unregistered' }, 403)
console.log('PASS shared gate/RBAC state, model binding and five authorization middleware contracts')
