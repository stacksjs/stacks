/**
 * Calls the generated store and update handlers of a throwaway project's
 * models, and makes the same writes through the models, to check that both set
 * off the same things. The handlers are taken from route registration and
 * called directly, so route middleware does not run.
 * See ../generated-write-lifecycle.test.ts, which writes the project.
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import process from 'node:process'

const { route } = await import('@stacksjs/router')
const handlers = new Map<string, (request: Request) => Promise<Response>>()
for (const verb of ['post', 'put', 'patch'] as const) {
  const register = (route as any)[verb].bind(route)
  ;(route as any)[verb] = (path: string, handler: (request: Request) => Promise<Response>) => {
    handlers.set(`${verb.toUpperCase()} ${path}`, handler)
    return register(path, handler)
  }
}
const { Tenancy } = await import('../../src/tenancy')
const { observe } = await import('../../src/observers')
await import('../../src/routes')
const { db, migrateAuditChains, migrateTraitTables } = await import('@stacksjs/database')
const { listen, off } = await import('@stacksjs/events')
const { HttpError } = await import('@stacksjs/error-handling')
const model = async (name: string): Promise<any> => (await import(join(process.cwd(), 'app', 'Models', `${name}.ts`))).default

for (const [table, columns] of [
  ['gadgets', 'uuid TEXT, name TEXT, short_code TEXT, active INTEGER, meta TEXT, status TEXT DEFAULT \'draft\', internal TEXT, stamp TEXT'],
  ['tickets', 'label TEXT, status TEXT'],
  ['secrets', 'label TEXT, token TEXT'],
  ['versioneds', 'label TEXT, version INTEGER DEFAULT 1'],
  ['auditeds', 'label TEXT'],
  ['owneds', 'label TEXT, user_id INTEGER'],
  ['tenant_notes', 'label TEXT, tenant_id INTEGER'],
])
  await db.unsafe(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY AUTOINCREMENT, ${columns}, created_at TEXT, updated_at TEXT)`).execute()
assert.deepEqual(await migrateTraitTables(), { success: true })
assert.equal((await migrateAuditChains()).success, true)

async function call(key: string, body: unknown, options: { id?: number, user?: { id: number } } = {}): Promise<{ status: number, body: any }> {
  const handler = handlers.get(key)
  assert(handler, `${key} is registered: ${[...handlers.keys()].join(', ')}`)
  const request = new Request('http://localhost/', { method: key.split(' ')[0], body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
  const response = await handler(Object.assign(request, { params: options.id === undefined ? {} : { id: String(options.id) }, _authenticatedUser: options.user }))
  return { status: response.status, body: await response.json() }
}
const rows = async (sql: string): Promise<any[]> => [...await db.unsafe(sql).execute()]
const count = async (table: string): Promise<number> => Number((await rows(`SELECT COUNT(*) AS n FROM ${table}`))[0].n)

const VOLATILE = ['id', 'uuid', 'created_at', 'updated_at']
/** Every event a model dispatches, in order, with the values its payload holds. */
function hear(name: string): { take: () => Array<[string, Record<string, unknown>]>, names: () => string[] } {
  const seen: Array<[string, Record<string, unknown>]> = []
  for (const event of ['saving', 'creating', 'created', 'updating', 'updated', 'saved']) {
    listen(`${name}:${event}` as any, (payload: any) => {
      const values = Object.entries(payload._attributes ?? payload)
        .filter(([key, value]) => value !== null && !VOLATILE.includes(key))
      seen.push([event, Object.fromEntries(values)])
    })
  }
  return { take: () => seen.splice(0), names: () => seen.splice(0).map(([event]) => event) }
}
/** Run `during` with one more listener on `event`. */
async function listening<T>(event: string, handler: (payload: any) => unknown, during: () => Promise<T>): Promise<T> {
  listen(event as any, handler)
  try { return await during() }
  finally { off(event as any, handler) }
}

const CREATE = ['saving', 'creating', 'created', 'saved']
const UPDATE = ['saving', 'updating', 'updated', 'saved']

const Gadget = await model('Gadget')
const events = hear('gadget')
type Hook = (name: string, model: any, data?: any) => void
const setHook = (hook: Hook): void => { (globalThis as any).gadgetHook = hook }
const ran: string[] = []
const note: Hook = (name) => { ran.push(name) }
setHook(note)

// The API and the model set off the same things, in the same order, with the
// same values, once each: first with listeners and hooks alone, then with a
// class observer as well.
const input = { name: 'Lamp', shortCode: 'ab', active: true, meta: { w: 1 } }
const observed: string[] = []
let gadget = 0
for (const watched of [false, true]) {
  const forget = watched
    ? observe(Gadget, Object.fromEntries([...new Set([...CREATE, ...UPDATE])].map(name => [name, (row: any) => { observed.push(`${name} ${row.name}`) }])))
    : () => {}

  const viaModel = Gadget.create(input)
  const expectedCreate = events.take()
  assert.deepEqual(expectedCreate.map(([event]) => event), CREATE)
  ran.splice(0)
  observed.splice(0)

  const { status, body } = await call('POST /api/gadgets', { ...input, internal: 'smuggled' })
  assert.equal(status, 201, JSON.stringify(body))
  assert.deepEqual(events.take(), expectedCreate)
  assert.deepEqual(ran.splice(0), ['beforeCreate', 'afterCreate'])
  assert.deepEqual(observed.splice(0), watched ? CREATE.map(name => `${name} Lamp`) : [])
  gadget = body.data.id
  const [stored] = await rows(`SELECT * FROM gadgets WHERE id = ${gadget}`)
  assert.equal(stored.internal, null, 'a guarded attribute stays out')
  assert.equal(stored.short_code, 'AB', 'the set: hook ran')
  assert.equal(stored.active, 1, 'the casts ran')
  assert.equal(stored.meta, '{"w":1}')
  assert.deepEqual(body.data, { ...stored, active: true, meta: { w: 1 } }, 'the response is the stored row, cast')

  Gadget.find(viaModel.id).update({ name: 'Desk', active: false, meta: { w: 2 } })
  const expectedUpdate = events.take()
  assert.deepEqual(expectedUpdate.map(([event]) => event), UPDATE)
  ran.splice(0)
  observed.splice(0)

  for (const verb of ['PUT', 'PATCH']) {
    await db.unsafe(`UPDATE gadgets SET name = 'Lamp', active = 1, meta = '{"w":1}' WHERE id = ${gadget}`).execute()
    const updated = await call(`${verb} /api/gadgets/{id}`, { name: 'Desk', active: false, meta: { w: 2 }, internal: 'smuggled' }, { id: gadget })
    assert.equal(updated.status, 200, JSON.stringify(updated.body))
    const seen = events.take()
    assert.deepEqual(seen.map(([event]) => event), UPDATE)
    assert.deepEqual(seen.map(([, row]) => [row.name, Boolean(row.active)]), expectedUpdate.map(([, row]) => [row.name, Boolean(row.active)]))
    assert.deepEqual(ran.splice(0), ['beforeUpdate', 'afterUpdate'])
    assert.deepEqual(observed.splice(0), watched ? UPDATE.map(name => `${name} Desk`) : [])
    const [after] = await rows(`SELECT * FROM gadgets WHERE id = ${gadget}`)
    assert.deepEqual([after.name, after.active, after.meta, after.internal], ['Desk', 0, '{"w":2}', null])
    assert.deepEqual(updated.body.data, { ...after, active: false, meta: { w: 2 } })
  }
  forget()
}

// The hooks are told what changed, and what they were before.
let told: unknown
setHook((name, row, data) => {
  if (name === 'beforeUpdate') told = [Object.keys(data), row.getOriginal('name'), row.isDirty('name'), row.isDirty('meta')]
})
await call('PATCH /api/gadgets/{id}', { name: 'Shelf', meta: { w: 2 } }, { id: gadget })
assert.deepEqual(told, [['name'], 'Desk', true, false])

// What a before-hook changes is what is stored and answered.
setHook((name, row, data) => {
  if (name === 'beforeCreate') row.stamp = 'made'
  if (name === 'beforeUpdate') {
    data.stamp = 'on data'
    row.set('status', 'on instance')
    row.meta = { w: 3 }
  }
})
let response = await call('POST /api/gadgets', { name: 'Stamped' })
assert.equal(response.body.data.stamp, 'made')
response = await call('PATCH /api/gadgets/{id}', { name: 'Stamped' }, { id: response.body.data.id })
assert.deepEqual([response.body.data.stamp, response.body.data.status, response.body.data.meta], ['on data', 'on instance', { w: 3 }])

// So is what an after-hook writes to the row.
setHook((name, row) => { if (name === 'afterCreate') row.update({ name: `${row.id} later` }) })
response = await call('POST /api/gadgets', { name: 'First' })
assert.equal(response.body.data.name, `${response.body.data.id} later`)
setHook(note)
events.take()
ran.splice(0)

// A refusal stops the write, and says why: 409 for a listener or an observer
// that answers false, the error's own status, or a 500 for an error without one.
const refusals: Array<[string, number, (run: () => Promise<{ status: number, body: any }>, verb: 'creat' | 'updat') => Promise<{ status: number, body: any }>]> = [
  ['a listener answers false', 409, (run, verb) => listening(`gadget:${verb}ing`, () => false, run)],
  ['an asynchronous listener answers false', 409, (run, verb) => listening(`gadget:${verb}ing`, async () => false, run)],
  ['an observer answers false', 409, async (run, verb) => {
    const forget = observe(Gadget, { [`${verb}ing`]: () => false })
    try { return await run() }
    finally { forget() }
  }],
  ['a hook throws with a status', 403, async (run) => {
    setHook((name) => { if (name.startsWith('before')) throw new HttpError(403, 'Over quota') })
    return run()
  }],
  ['a hook throws', 500, async (run) => {
    setHook((name) => { if (name.startsWith('before')) throw new Error('broken hook') })
    return run()
  }],
]
for (const [why, status, refuse] of refusals) {
  const before = await rows('SELECT * FROM gadgets')
  const created = await refuse(() => call('POST /api/gadgets', input), 'creat')
  assert.equal(created.status, status, `create, ${why}: ${JSON.stringify(created.body)}`)
  const updated = await refuse(() => call('PATCH /api/gadgets/{id}', { name: 'Refused' }, { id: gadget }), 'updat')
  assert.equal(updated.status, status, `update, ${why}: ${JSON.stringify(updated.body)}`)
  setHook(note)
  if (status === 403) assert.deepEqual([created.body, updated.body], [{ error: 'Over quota' }, { error: 'Over quota' }])
  assert.deepEqual(await rows('SELECT * FROM gadgets'), before, `nothing is written when ${why}`)
  assert.equal(events.names().some(name => name.endsWith('ed')), false, `nothing is announced when ${why}`)
  assert.equal(ran.splice(0).some(name => name.startsWith('after')), false)
}

// A request the handler turns down never reaches the hooks.
assert.equal((await call('POST /api/gadgets', { internal: 'x' })).status, 422)
assert.equal((await call('PATCH /api/gadgets/{id}', { name: 'x' }, { id: 9999 })).status, 404)
assert.deepEqual([events.names(), ran], [[], []])

// The state machine's initial state is filled in, and an unknown one refused.
assert.equal((await call('POST /api/tickets', { label: 't' })).body.data.status, 'open')
assert.equal((await call('POST /api/tickets', { label: 't', status: 'lost' })).status, 422)
assert.equal(await count('tickets'), 1)

// Hooks read and change an encrypted attribute in plain text, and it is stored encrypted.
const tokens: unknown[] = []
response = await listening('secret:creating', (data) => { tokens.push(data.token); data.token = `${data.token}+` }, () => call('POST /api/secrets', { label: 's', token: 'one' }))
assert.equal(response.status, 201, JSON.stringify(response.body))
assert.equal(response.body.data.token, 'one+')
const secret = { id: response.body.data.id }
assert.match((await rows('SELECT token FROM secrets'))[0].token, /^enc:/)
response = await listening('secret:updating', (row) => { tokens.push(row.getOriginal('token'), row.get('token')); row.set('token', `${row.get('token')}+`) }, () =>
  listening('secret:updated', (payload) => { tokens.push(payload.token) }, () => call('PATCH /api/secrets/{id}', { token: 'two' }, secret)))
assert.equal(response.body.data.token, 'two+')
const [{ token: ciphertext }] = await rows('SELECT token FROM secrets')
assert.match(ciphertext, /^enc:/)
assert.deepEqual(tokens, ['one', 'one+', 'two', 'two+'])
await call('PATCH /api/secrets/{id}', { label: 'renamed' }, secret)
assert.equal((await rows('SELECT token FROM secrets'))[0].token, ciphertext, 'an untouched attribute is not written again')

// A versioned model: one round of events and observers, and a stale write sets off none.
const Versioned = await model('Versioned')
const versionEvents = hear('versioned')
const versionObserved: string[] = []
let refuse = false
const forgetVersioned = observe(Versioned, Object.fromEntries([...new Set([...CREATE, ...UPDATE])].map(name => [name, () => { versionObserved.push(name); return !(refuse && name === 'updating') }])))
response = await call('POST /api/versioneds', { label: 'v' })
assert.equal(response.body.data.version, 1)
assert.deepEqual([versionEvents.names(), versionObserved.splice(0)], [CREATE, CREATE])
const versioned = { id: response.body.data.id }
response = await call('PATCH /api/versioneds/{id}', { label: 'v2', version: 1 }, versioned)
assert.equal(response.body.data.version, 2)
assert.deepEqual([versionEvents.names(), versionObserved.splice(0)], [UPDATE, UPDATE])
assert.equal((await call('PATCH /api/versioneds/{id}', { label: 'v3', version: 1 }, versioned)).status, 409)
assert.deepEqual([versionEvents.names(), versionObserved.splice(0)], [[], []])
refuse = true
assert.equal((await call('PATCH /api/versioneds/{id}', { label: 'v3' }, versioned)).status, 409)
assert.deepEqual(await rows('SELECT label, version FROM versioneds'), [{ label: 'v2', version: 2 }])
forgetVersioned()

// The audit trail records each write once, and takes the write with it when it cannot.
response = await call('POST /api/auditeds', { label: 'a' })
assert.equal(response.status, 201, JSON.stringify(response.body))
await call('PATCH /api/auditeds/{id}', { label: 'b' }, { id: response.body.data.id })
const trail = await rows('SELECT event, old_values, new_values FROM model_audits ORDER BY id')
assert.deepEqual(trail.map(entry => entry.event), ['created', 'updated'])
assert.equal(JSON.parse(trail[1].old_values).label, 'a')
assert.equal(JSON.parse(trail[1].new_values).label, 'b')
await db.unsafe('ALTER TABLE model_audits RENAME TO model_audits_away').execute()
assert.equal((await call('POST /api/auditeds', { label: 'c' })).status, 500)
assert.equal((await call('PATCH /api/auditeds/{id}', { label: 'c' }, { id: response.body.data.id })).status, 500)
assert.deepEqual(await rows('SELECT label FROM auditeds'), [{ label: 'b' }])

// Row scoping still decides first, and the statement carries it past the hooks.
const ownedEvents = hear('owned')
const [mine, theirs] = [{ id: 1 }, { id: 2 }]
assert.equal((await call('POST /api/owneds', { label: 'o' })).status, 401)
response = await call('POST /api/owneds', { label: 'o', user_id: 2 }, { user: mine })
assert.equal(response.body.data?.user_id, 1, JSON.stringify(response.body))
ownedEvents.take()
const owned = response.body.data.id
assert.equal((await call('PATCH /api/owneds/{id}', { label: 'taken' }, { id: owned, user: theirs })).status, 404)
assert.deepEqual(ownedEvents.names(), [])
response = await listening('owned:updating', async () => { await db.unsafe('UPDATE owneds SET user_id = 2').execute() }, () =>
  call('PATCH /api/owneds/{id}', { label: 'late' }, { id: owned, user: mine }))
assert.equal(response.status, 404, 'a row that changed hands during the hooks is not written')
assert.deepEqual(ownedEvents.names(), ['saving', 'updating'])
assert.deepEqual(await rows('SELECT label, user_id FROM owneds'), [{ label: 'o', user_id: 2 }])

const noteEvents = hear('tenantnote')
assert.equal((await call('POST /api/tenant-notes', { label: 'n' })).status, 403)
response = await Tenancy.run(1, () => call('POST /api/tenant-notes', { label: 'n' }))
assert.equal(response.body.data?.tenant_id, 1, JSON.stringify(response.body))
assert.deepEqual(noteEvents.names(), CREATE)
const noteId = { id: response.body.data.id }
assert.equal((await Tenancy.run(2, () => call('PATCH /api/tenant-notes/{id}', { label: 'x' }, noteId))).status, 404)
assert.deepEqual(noteEvents.names(), [])
assert.equal((await Tenancy.run(1, () => call('PATCH /api/tenant-notes/{id}', { label: 'x' }, noteId))).status, 200)
assert.deepEqual(noteEvents.names(), UPDATE)

console.log('generated write lifecycle OK')
process.exit(0)
