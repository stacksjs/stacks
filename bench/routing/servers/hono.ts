/**
 * Hono under test, if it is installed.
 *
 * The benchmark package pins Hono and its lockfile. If dependencies have not
 * been installed, the runner records it as skipped. Validation goes through Hono's own `validator()`
 * seam with a hand-written check, rather than `@hono/zod-validator`, so no
 * second package is needed — worth knowing when reading scenario 3, since a
 * pair of `typeof` tests is cheaper than a compiled schema.
 */

import process from 'node:process'

const port = Number(process.env.BENCH_PORT ?? 3999)
const hostname = '127.0.0.1'
const withDb = process.env.BENCH_DB === '1'
const scenario = process.env.BENCH_SCENARIO
const serves = (id: string) => !scenario || scenario === id

let Hono: any

try {
  ;({ Hono } = await import('hono') as any)
}
catch {
  console.error('[bench] hono is not installed, run `bun install --cwd bench/routing --frozen-lockfile`')
  process.exit(78)
}

const app = new Hono()

if (serves('static-json'))
  app.get('/bench/json', (c: any) => c.json({ hello: 'world' }))
if (serves('path-param'))
  app.get('/bench/users/:id', (c: any) => c.json({ id: c.req.param('id') }))

if (serves('post-validate')) {
  const { validator } = await import('hono/validator') as any
  app.post(
    '/bench/echo',
    validator('json', (value: any, c: any) => {
      if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.name !== 'string' || typeof value.count !== 'number')
        return c.json({ errors: {} }, 422)

      return value
    }),
    (c: any) => {
      const body = c.req.valid('json')
      return c.json({ name: body.name, count: body.count })
    },
  )
}

if (withDb && serves('db-roundtrip')) {
  const { Database } = await import('bun:sqlite')
  const db = new Database(process.env.BENCH_DB_FILE!, { readonly: true })
  const selectItem = db.prepare('SELECT id, name FROM bench_items WHERE id = ? LIMIT 1')
  app.get('/bench/db', (c: any) => {
    const row = selectItem.get(1) as { id: number, name: string }
    return c.json({ id: row.id, name: row.name })
  })
}

const server = Bun.serve({ port, hostname, fetch: app.fetch })
if (process.env.BENCH_READY_HANDSHAKE === '1')
  console.log(`{"port":${server.port},"rssBytes":${process.memoryUsage().rss}}`)
else
  console.error(`[bench] hono listening on ${server.port}`)
