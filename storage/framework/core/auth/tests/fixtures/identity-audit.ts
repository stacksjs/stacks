import assert from 'node:assert/strict'
import { config, overridesReady } from '@stacksjs/config'
import { db, ensureDatabaseConfigLoaded, migrateAuditChains, migrateAuthTables, migrateRbacTables, migrateTraitTables, verifyAuditChain } from '@stacksjs/database'
import { runWithRequest } from '@stacksjs/router/request-context'
import { createApiKey, listApiKeys, revokeApiKey, rotateApiKey, suspendApiKey, updateApiKey } from '../../src/api-keys'
import { createPermission, createRole, deletePermission, deleteRole, findRole } from '../../src/rbac'
import { createToken, refreshToken, revokeTokenById } from '../../src/tokens'

await overridesReady
await ensureDatabaseConfigLoaded()
await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT)').execute()
await db.unsafe("INSERT INTO users (id, email) VALUES (42, 'audit@example.test')").execute()
assert((await migrateAuthTables()).success)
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
const owner = { type: 'Team', id: 92 }
const { key, plaintext } = await runWithRequest(request as Parameters<typeof runWithRequest>[0], () => createApiKey({ owner, name: 'Reports' }))
const apiAudit = await db.selectFrom('model_audits').selectAll().where('auditable_type', '=', 'ApiKey').executeTakeFirst()
assert.equal(apiAudit?.event, 'created')
assert.equal(String(apiAudit?.auditable_id), String(key.id))
assert.equal(apiAudit?.request_id, 'identity-request')
assert.equal(JSON.parse(String(apiAudit?.new_values)).name, 'Reports')
assert(!String(apiAudit?.new_values).includes(plaintext))
assert(!Object.hasOwn(JSON.parse(String(apiAudit?.new_values)), 'key_hash'))

await db.unsafe(`
  CREATE TRIGGER reject_key_audit BEFORE INSERT ON model_audits
  WHEN NEW.auditable_type = 'ApiKey'
  BEGIN SELECT RAISE(ABORT, 'audit is unavailable'); END
`).execute()
await assert.rejects(createApiKey({ owner, name: 'Rolled back' }), /audit is unavailable/)
await assert.rejects(rotateApiKey(key.id), /audit is unavailable/)
await assert.rejects(suspendApiKey(key.id), /audit is unavailable/)
await assert.rejects(updateApiKey(key.id, { name: 'Rolled back' }), /audit is unavailable/)
await assert.rejects(revokeApiKey(key.id), /audit is unavailable/)
const keys = await listApiKeys(owner)
assert.equal(keys.length, 1)
assert.equal(keys[0]?.name, 'Reports')
assert.equal(keys[0]?.suspendedAt, null)
assert.equal(keys[0]?.revokedAt, null)
await db.unsafe('DROP TRIGGER reject_key_audit').execute()
assert(await revokeApiKey(key.id))
assert((await listApiKeys(owner))[0]?.revokedAt)
assert.equal((await verifyAuditChain('model_audits')).status, 'ok')
const issued = await runWithRequest(request as Parameters<typeof runWithRequest>[0], () => createToken(42, 'Audit token'))
const tokenId = Number(issued.accessToken.id)
const tokenAudit = await db.selectFrom('model_audits').selectAll().where('auditable_type', '=', 'PersonalAccessToken').executeTakeFirst()
assert.equal(tokenAudit?.event, 'created')
assert.equal(String(tokenAudit?.auditable_id), String(tokenId))
assert.equal(tokenAudit?.request_id, 'identity-request')
assert.equal(JSON.parse(String(tokenAudit?.new_values)).name, 'Audit token')
assert(!String(tokenAudit?.new_values).includes(issued.plainTextToken))
assert(!Object.hasOwn(JSON.parse(String(tokenAudit?.new_values)), 'token'))

await db.unsafe(`
  CREATE TRIGGER reject_token_audit BEFORE INSERT ON model_audits
  WHEN NEW.auditable_type = 'PersonalAccessToken'
  BEGIN SELECT RAISE(ABORT, 'audit is unavailable'); END
`).execute()
await assert.rejects(createToken(42, 'Rolled back'), /audit is unavailable/)
await assert.rejects(revokeTokenById(tokenId), /audit is unavailable/)
const tokens = await db.selectFrom('oauth_access_tokens').select(['id', 'revoked']).execute()
assert.deepEqual(tokens.map(row => [Number(row.id), Number(row.revoked)]), [[tokenId, 0]])
await db.unsafe('DROP TRIGGER reject_token_audit').execute()
assert(issued.refreshToken)
const refreshed = await refreshToken(issued.refreshToken)
const refreshedId = Number(refreshed.accessToken.id)
await revokeTokenById(refreshedId)
await revokeTokenById(refreshedId)
const tokenEntries = await db.selectFrom('model_audits').select(['auditable_id', 'event']).where('auditable_type', '=', 'PersonalAccessToken').orderBy('id', 'asc').execute()
assert.deepEqual(tokenEntries.map(row => [Number(row.auditable_id), row.event]), [
  [tokenId, 'created'], [tokenId, 'updated'], [refreshedId, 'created'], [refreshedId, 'updated'],
])
assert.equal((await verifyAuditChain('model_audits')).status, 'ok')
console.log('identity audit OK')
