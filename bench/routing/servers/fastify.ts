import process from 'node:process'

const port = Number(process.env.BENCH_PORT ?? 3999)
const hostname = '127.0.0.1'
const withDb = process.env.BENCH_DB === '1'
const scenario = process.env.BENCH_SCENARIO
const serves = (id: string) => !scenario || scenario === id

let fastify: any

try {
  ;({ default: fastify } = await import('fastify') as any)
}
catch {
  console.error('[bench] fastify is not installed, run `bun install --cwd bench/routing --frozen-lockfile`')
  process.exit(78)
}

const app = fastify({ logger: false })
if (serves('static-json'))
  app.get('/bench/json', () => ({ hello: 'world' }))
if (serves('path-param'))
  app.get('/bench/users/:id', (request: any) => ({ id: request.params.id }))

if (serves('post-validate')) {
  app.post('/bench/echo', {
    schema: {
      body: {
        type: 'object',
        required: ['name', 'count'],
        properties: { name: { type: 'string' }, count: { type: 'number' } },
      },
    },
  }, (request: any) => ({ name: request.body.name, count: request.body.count }))
}

if (withDb && serves('db-roundtrip')) {
  const { Database } = await import('bun:sqlite')
  const db = new Database(process.env.BENCH_DB_FILE!, { readonly: true })
  const selectItem = db.prepare('SELECT id, name FROM bench_items WHERE id = ? LIMIT 1')
  app.get('/bench/db', () => {
    const row = selectItem.get(1) as { id: number, name: string }
    return { id: row.id, name: row.name }
  })
}

await app.listen({ port, host: hostname })
const address = app.server.address()
if (!address || typeof address === 'string')
  throw new Error('Fastify did not expose its listening port')

if (process.env.BENCH_READY_HANDSHAKE === '1')
  console.log(`{"port":${address.port},"rssBytes":${process.memoryUsage().rss}}`)
else
  console.error(`[bench] fastify listening on ${address.port}`)
