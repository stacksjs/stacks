/**
 * Boots the real ORM route generator in a throwaway project holding one
 * `notes` model, seeds the table, and prints what `GET /api/notes?search=`
 * answers for each term in argv. Used by `model-api-search.test.ts`.
 */
import process from 'node:process'
import { getDatabase, releaseOrm } from '@stacksjs/query-builder'
import { route } from '@stacksjs/router'

await import('../../src/routes')

const database = getDatabase()
database.run('CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT, body TEXT, created_at TEXT, updated_at TEXT)')
database.run(`INSERT INTO notes (id, title, body) VALUES (1, 'hello world', 'x'), (2, 'other', 'hello'), (3, '50% off', 'y'), (4, '500 off', 'z'), (5, 'o''th', 'q')`)

const entry = (route.routes as Array<{ path: string, method: string, handler: (req: Request) => unknown }>)
  .find(r => r.path === '/api/notes' && r.method === 'GET')!
const results: Record<string, unknown> = {}
for (const term of process.argv.slice(2)) {
  const response = await entry.handler(new Request(`http://localhost/api/notes?search=${encodeURIComponent(term)}`)) as Response
  const body = await response.json() as { data?: Array<{ id: number }> }
  results[term] = { status: response.status, ids: (body.data ?? []).map(row => row.id).sort() }
}
console.log(JSON.stringify({ results }))
releaseOrm()
process.exit(0)
