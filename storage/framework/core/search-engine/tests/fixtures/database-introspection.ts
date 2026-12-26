import assert from 'node:assert/strict'

// The database driver finds a table's columns itself when nobody lists them.
// See ../database-introspection.test.ts.
const { overridesReady } = await import('@stacksjs/config')
await overridesReady
const { db, ensureDatabaseConfigLoaded, getDatabaseDialect, initializeDbConfig } = await import('@stacksjs/database')
await ensureDatabaseConfigLoaded()
const dialect = process.env.DB_CONNECTION!
initializeDbConfig({ app: { env: 'test' }, database: {
  default: dialect,
  connections: {
    [dialect]: dialect === 'sqlite'
      ? { database: process.env.DB_DATABASE_PATH }
      : { name: process.env.DB_DATABASE, host: process.env.DB_HOST, port: Number(process.env.DB_PORT), username: process.env.DB_USERNAME, password: process.env.DB_PASSWORD, ssl: process.env.DB_SSL === 'true' },
  },
  queryLogging: { enabled: false },
} } as never)
assert.equal(getDatabaseDialect(), dialect)
await db.unsafe('CREATE TABLE introspected_docs (id INTEGER PRIMARY KEY, title VARCHAR(80), body TEXT, views INTEGER, api_token VARCHAR(80))').execute()
await db.unsafe(`INSERT INTO introspected_docs (id, title, body, views, api_token) VALUES (1, 'Harbour lights', 'about boats', 3, 'secret'), (2, 'Mountains', 'about harbour walks', 5, 'harbour')`).execute()

const { default: driver } = await import('../../src/drivers/database')
const result = await driver.search('introspected_docs', { query: 'harbour' })
const hits = (result.hits as Array<Record<string, unknown>>).map(hit => ({ ...hit, id: Number(hit.id) }))
assert.deepEqual(hits.map(hit => hit.id).sort(), [1, 2], 'text columns are found and searched')
assert.equal(hits.find(hit => hit.id === 1)!.title, 'Harbour lights', 'the row comes back with its columns')
assert.ok(hits.every(hit => !('api_token' in hit)), 'a sensitive column is not returned')
assert.equal((await driver.search('introspected_docs', { query: 'secret' })).hits.length, 0, 'nor searched')
console.log('database introspection OK')
process.exit(0)
