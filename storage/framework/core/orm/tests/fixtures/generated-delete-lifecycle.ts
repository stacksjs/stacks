/**
 * Calls the generated DELETE and bulk-delete handlers of a throwaway project's
 * models and checks what each delete set off. The handlers are taken from
 * route registration and called directly, so route middleware does not run.
 * See ../generated-delete-lifecycle.test.ts, which writes the project.
 */
import assert from 'node:assert/strict'
import process from 'node:process'

const { route } = await import('@stacksjs/router')
const handlers = new Map<string, (request: Request) => Promise<Response>>()
for (const verb of ['post', 'delete'] as const) {
  const register = (route as any)[verb].bind(route)
  ;(route as any)[verb] = (path: string, handler: (request: Request) => Promise<Response>) => {
    handlers.set(`${verb.toUpperCase()} ${path}`, handler)
    return register(path, handler)
  }
}
const { Tenancy } = await import('../../src/tenancy')
await import('../../src/routes')
const { db } = await import('@stacksjs/database')
const { listen } = await import('@stacksjs/events')

for (const [table, columns] of [
  ['shelves', 'label TEXT, deleted_at TEXT'],
  ['volumes', 'label TEXT, shelf_id INTEGER, deleted_at TEXT'],
  ['stickers', 'label TEXT'],
  ['tenant_rows', 'label TEXT, tenant_id INTEGER'],
])
  await db.unsafe(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY AUTOINCREMENT, ${columns}, created_at TEXT, updated_at TEXT)`).execute()

async function call(key: string, options: { id?: number, body?: unknown }): Promise<Response> {
  const handler = handlers.get(key)
  assert(handler, `${key} is registered: ${[...handlers.keys()].join(', ')}`)
  const request = new Request('http://localhost/', { method: key.split(' ')[0], body: options.body === undefined ? undefined : JSON.stringify(options.body), headers: { 'content-type': 'application/json' } })
  return handler(Object.assign(request, { params: options.id === undefined ? {} : { id: String(options.id) } }))
}
const rows = async (sql: string): Promise<any[]> => [...await db.unsafe(sql).execute()]

let refuse = false
const seen: string[] = []
for (const name of ['shelf', 'volume', 'sticker']) {
  listen(`${name}:deleting` as any, () => { if (refuse) return false })
  listen(`${name}:deleted` as any, (payload: any) => { seen.push(`${name}:${payload.label}`) })
}

// A soft-deleting model: the listeners hear it and its children go with it.
await db.unsafe(`INSERT INTO shelves (label) VALUES ('a'), ('b'), ('c')`).execute()
await db.unsafe(`INSERT INTO volumes (label, shelf_id) VALUES ('va', 1), ('vb', 2), ('vc', 3)`).execute()
let response = await call('DELETE /api/shelves/{id}', { id: 1 })
assert.equal(response.status, 204, await response.clone().text())
assert.deepEqual(seen.splice(0), ['volume:va', 'shelf:a'])
response = await call('POST /api/shelves/bulk-delete', { body: { ids: [2, 3] } })
assert.equal(response.status, 200, await response.clone().text())
assert.deepEqual(seen.splice(0), ['volume:vb', 'shelf:b', 'volume:vc', 'shelf:c'])
assert.equal((await rows('SELECT id FROM shelves WHERE deleted_at IS NULL')).length, 0)
assert.equal((await rows('SELECT id FROM volumes WHERE deleted_at IS NULL')).length, 0)

// A listener that refuses keeps the rows, and the caller is told.
await db.unsafe(`INSERT INTO stickers (label) VALUES ('s1'), ('s2')`).execute()
refuse = true
assert.equal((await call('DELETE /api/stickers/{id}', { id: 1 })).status, 409)
assert.equal((await call('POST /api/stickers/bulk-delete', { body: { ids: [1, 2] } })).status, 409)
assert.equal((await rows('SELECT id FROM stickers')).length, 2)
assert.deepEqual(seen, [])
refuse = false
assert.equal((await call('POST /api/stickers/bulk-delete', { body: { ids: [1, 2] } })).status, 200)
assert.deepEqual(seen.splice(0), ['sticker:s1', 'sticker:s2'])
assert.equal((await rows('SELECT id FROM stickers')).length, 0)

// A bulk delete stays inside the active tenant, as DELETE /{id} does.
await db.unsafe(`INSERT INTO tenant_rows (label, tenant_id) VALUES ('mine', 1), ('theirs', 2)`).execute()
response = await Tenancy.run(1, () => call('POST /api/tenant-rows/bulk-delete', { body: { ids: [1, 2] } }))
assert.equal(response.status, 200, await response.clone().text())
assert.deepEqual(await response.clone().json(), { message: 'Successfully deleted 1 tenant-rows' }, 'only the rows that went are counted')
assert.deepEqual((await rows('SELECT label FROM tenant_rows')).map(row => row.label), ['theirs'])
assert.equal((await call('POST /api/tenant-rows/bulk-delete', { body: { ids: [2] } })).status, 403, 'a required tenant is required here too')

console.log('generated delete lifecycle OK')
process.exit(0)
