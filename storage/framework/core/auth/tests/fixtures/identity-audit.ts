import assert from 'node:assert/strict'
import { config, overridesReady } from '@stacksjs/config'
import { db, ensureDatabaseConfigLoaded, migrateAuditChains, migrateRbacTables, migrateTraitTables, verifyAuditChain } from '@stacksjs/database'
import { runWithRequest } from '@stacksjs/router/request-context'
import { createPermission, createRole, deletePermission, deleteRole, findRole } from '../../src/rbac'

await overridesReady
await ensureDatabaseConfigLoaded()
assert((await migrateRbacTables()).success)
assert((await migrateTraitTables()).success)
assert((await migrateAuditChains()).success)

await createRole('untracked')
assert.equal((await verifyAuditChain('model_audits')).checked, 0)

config.set('compliance.profile', 'soc2')
const request = Object.assign(new Request('https://audit.test/admin/roles', {
  headers: { 'user-agent': 'IdentityAudit/1.0' },
}), { _authenticatedUser: { id: 42 }, _requestId: 'identity-request', ip: () => '203.0.113.15' })

const role = await runWithRequest(request as Parameters<typeof runWithRequest>[0], () => createRole('billing'))
const entry = await db.selectFrom('model_audits').selectAll().where('auditable_type', '=', 'Role').executeTakeFirst()
assert.equal(entry?.event, 'created')
assert.equal(String(entry?.auditable_id), String(role.id))
assert.equal(Number(entry?.user_id), 42)
assert.equal(entry?.ip_address, '203.0.113.15')
assert.equal(entry?.user_agent, 'IdentityAudit/1.0')
assert.equal(entry?.request_id, 'identity-request')
assert.equal(JSON.parse(String(entry?.new_values)).name, 'billing')

await db.unsafe(`
  CREATE TRIGGER reject_role_audit BEFORE INSERT ON model_audits
  WHEN NEW.auditable_type = 'Role'
  BEGIN SELECT RAISE(ABORT, 'audit is unavailable'); END
`).execute()
await assert.rejects(createRole('rolled-back'), /audit is unavailable/)
assert.equal(await findRole('rolled-back'), null)
await assert.rejects(deleteRole('billing'), /audit is unavailable/)
const persistedRole = await db.selectFrom('roles').select('id').where('name', '=', 'billing').executeTakeFirst()
assert.equal(Number(persistedRole?.id), role.id)
await db.unsafe('DROP TRIGGER reject_role_audit').execute()

await deleteRole('billing')
await createPermission('invoice.read')
await deletePermission('invoice.read')
const entries = await db.selectFrom('model_audits').select(['auditable_type', 'event']).orderBy('id', 'asc').execute()
assert.deepEqual(entries, [
  { auditable_type: 'Role', event: 'created' },
  { auditable_type: 'Role', event: 'deleted' },
  { auditable_type: 'Permission', event: 'created' },
  { auditable_type: 'Permission', event: 'deleted' },
])
assert.equal((await verifyAuditChain('model_audits')).status, 'ok')
console.log('identity audit OK')
