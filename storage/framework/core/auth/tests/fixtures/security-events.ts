import assert from 'node:assert/strict'

// The security event recorder (stacksjs/stacks#3608): what it writes, when it
// writes nothing, and what it does with the transaction a change was made in.
const database = process.env.DB_DATABASE_PATH
assert(database)

const { db, ensureDatabaseConfigLoaded, initializeDbConfig, closeDatabaseConnection } = await import('@stacksjs/database/runtime')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database } }, queryLogging: { enabled: false } } })
const { configureOrm, releaseOrm } = await import('bun-query-builder')
configureOrm({ database })
const { ormReady } = await import('@stacksjs/orm')
await ormReady
const { withTrailActor } = await import('@stacksjs/orm/traits/actor')
const { config } = await import('@stacksjs/config')
const { migrateAuditChains, verifyAuditChain } = await import('@stacksjs/database')
const { dispatch, listen } = await import('@stacksjs/events')
const { runWithRequest } = await import('@stacksjs/router')
const { ensureFrameworkAuthTables } = await import('../helpers/auth-schema')
const { announceSecurityEvent, registerSecurityEventRecorder, securityEventsEnabled, securityEventsSettled } = await import('../../src/security-events')

type Row = Record<string, unknown>

/** A request from behind the app's proxy, by user 9, as the router leaves it. */
function request(actor: number | null = 9): Request {
  const req = new Request('http://localhost/admin/roles', { headers: { 'user-agent': 'Fixture/1.0', 'x-forwarded-for': '203.0.113.7, 10.0.0.2' } }) as Request & Row
  req._requestId = 'req-3608'
  if (actor !== null) req._authenticatedUser = { id: actor }
  return req
}

async function rows(): Promise<Row[]> {
  await securityEventsSettled()
  return await db.unsafe('SELECT * FROM security_events ORDER BY chain_seq').execute() as Row[]
}

function shape(row: Row | undefined): Row {
  assert(row, 'a record was written')
  const { event, user_id, actor_id, ip_address, user_agent, request_id, details } = row
  return { event, user_id, actor_id, ip_address, user_agent, request_id, details: JSON.parse(String(details)) }
}

try {
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email VARCHAR(255), password TEXT, created_at TIMESTAMP, updated_at TIMESTAMP)').execute()

  // An app that has not migrated since upgrading still signs in, and is told once.
  config.auth.securityEvents = true
  announceSecurityEvent('user:logged-in', { id: 1, email: 'ada@example.com' })
  announceSecurityEvent('user:logged-out', { id: 1 })
  await securityEventsSettled()

  await ensureFrameworkAuthTables()
  assert((await migrateAuditChains()).success)

  // Off without a profile, as before; the app's own answer wins over one.
  config.compliance.profile = false
  config.auth.securityEvents = undefined
  assert.equal(securityEventsEnabled(), false)
  config.compliance.profile = 'soc2'
  assert.equal(securityEventsEnabled(), true)
  config.auth.securityEvents = false
  assert.equal(securityEventsEnabled(), false)
  config.compliance.profile = false
  config.auth.securityEvents = true
  assert.equal(securityEventsEnabled(), true)

  // Announcing registers the recorder; registering again does not record twice.
  await runWithRequest(request() as never, async () => {
    announceSecurityEvent('user:role-assigned', { id: 1, role: 'admin', guard: 'web' })
  })
  registerSecurityEventRecorder()
  registerSecurityEventRecorder()
  let recorded = await rows()
  assert.equal(recorded.length, 1)
  assert.deepEqual(shape(recorded[0]), {
    event: 'user:role-assigned',
    user_id: '1',
    actor_id: '9',
    ip_address: '203.0.113.7',
    user_agent: 'Fixture/1.0',
    request_id: 'req-3608',
    details: { role: 'admin', guard: 'web' },
  })
  assert(recorded[0]!.created_at, 'a record has a time')

  // An event dispatched by anything, an app's own action included, is recorded.
  await runWithRequest(request() as never, async () => {
    dispatch('user:two-factor-enabled', { id: 1, email: 'ada@example.com' })
  })
  recorded = await rows()
  assert.equal(recorded.length, 2)
  // The account's own address is in `users`; the record does not copy it.
  assert.deepEqual(shape(recorded[1]).details, {})

  // A refused sign-in keeps the address that was typed, and nobody acted.
  await runWithRequest(request(null) as never, async () => {
    announceSecurityEvent('user:login-failed', { id: null, email: 'nobody@example.com', reason: 'invalid-credentials' })
  })
  recorded = await rows()
  assert.deepEqual(shape(recorded[2]), {
    event: 'user:login-failed',
    user_id: null,
    actor_id: null,
    ip_address: '203.0.113.7',
    user_agent: 'Fixture/1.0',
    request_id: 'req-3608',
    details: { email: 'nobody@example.com', reason: 'invalid-credentials' },
  })

  // Signing in is the account acting for itself.
  await runWithRequest(request(null) as never, async () => {
    announceSecurityEvent('user:logged-in', { id: 1, email: 'ada@example.com' })
  })
  recorded = await rows()
  assert.equal(shape(recorded[3]).actor_id, '1')

  // Outside a request: a command or a job names who it acts for.
  await withTrailActor(5, async () => {
    announceSecurityEvent('role:permission-granted', { role: 'admin', permission: 'posts.delete', guard: 'web' })
  })
  announceSecurityEvent('api-key:created', { keyId: 3, name: 'ci', owner: { type: 'User', id: 1 } })
  announceSecurityEvent('api-key:revoked', { keyId: 4, name: 'deploys', owner: { type: 'Team', id: 7 } })
  recorded = await rows()
  assert.deepEqual(shape(recorded[4]), {
    event: 'role:permission-granted',
    user_id: null,
    actor_id: '5',
    ip_address: null,
    user_agent: null,
    request_id: null,
    details: { role: 'admin', permission: 'posts.delete', guard: 'web' },
  })
  // A key a user owns is about that user; a team's key is about no one account.
  assert.deepEqual([shape(recorded[5]).user_id, shape(recorded[6]).user_id], ['1', null])
  assert.deepEqual(shape(recorded[6]).details, { keyId: 4, name: 'deploys', owner: { type: 'Team', id: 7 } })

  // A change rolled back never happened, so nobody hears of it; a refused
  // sign-in did, whatever the transaction around it does.
  const heard: string[] = []
  listen('user:role-removed', () => { heard.push('user:role-removed') })
  listen('user:login-failed', () => { heard.push('user:login-failed') })
  await assert.rejects(db.transaction(async () => {
    announceSecurityEvent('user:role-removed', { id: 1, role: 'admin', guard: 'web' })
    announceSecurityEvent('user:login-failed', { id: 1, email: 'ada@example.com', reason: 'locked' })
    throw new Error('rolled back')
  }), /rolled back/)
  assert.deepEqual(heard, ['user:login-failed'])
  recorded = await rows()
  assert.deepEqual(recorded.slice(7).map(row => row.event), ['user:login-failed'])

  // An app that dispatches inside a transaction of its own gets the same answer.
  await assert.rejects(db.transaction(async () => {
    dispatch('user:role-assigned', { id: 1, role: 'editor', guard: 'web' })
    dispatch('user:login-failed', { id: 1, email: 'ada@example.com', reason: 'invalid-credentials' })
    throw new Error('rolled back')
  }), /rolled back/)
  recorded = await rows()
  assert.deepEqual(recorded.slice(7).map(row => row.event), ['user:login-failed', 'user:login-failed'])

  // A committed change is recorded once the transaction commits, not before.
  await db.transaction(async () => {
    announceSecurityEvent('user:permission-granted', { id: 1, permission: 'posts.delete', guard: 'web' })
    await securityEventsSettled()
    const during = await db.unsafe(`SELECT COUNT(*) AS n FROM security_events WHERE event = 'user:permission-granted'`).execute() as Row[]
    assert.equal(Number(during[0]!.n), 0)
  })
  recorded = await rows()
  assert.deepEqual(recorded.slice(9).map(row => row.event), ['user:permission-granted'])

  // Turned off, nothing is written.
  config.auth.securityEvents = false
  announceSecurityEvent('user:logged-out', { id: 1 })
  assert.equal((await rows()).length, 10)
  config.auth.securityEvents = true

  // Every record is a link in the chain.
  const report = await verifyAuditChain('security_events')
  assert.deepEqual([report.status, report.checked, report.outside], ['ok', 10, 0])

  console.log('security events OK')
}
finally {
  // A failed check can leave a record half written; close after it.
  await securityEventsSettled()
  await releaseOrm()
  await closeDatabaseConnection()
}
