import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'

// Outbox.relay() on Postgres claims a whole batch at once and then delivers it
// one message at a time. With OUTBOX_FAKE the statements run on SQLite, which
// has RETURNING but no SKIP LOCKED.
const { ensureDatabaseConfigLoaded, initializeDbConfig, resetDatabaseConnection } = await import('@stacksjs/database')
await ensureDatabaseConfigLoaded()
const { db: live, Outbox } = await import('@stacksjs/database/runtime')

const sqlite = process.env.OUTBOX_FAKE ? new Database(':memory:') : undefined
if (sqlite)
  initializeDbConfig({ app: { env: 'test' }, database: { default: 'postgres', connections: { postgres: { host: '127.0.0.1', port: 1, name: 'none', username: 'none', password: '' } }, queryLogging: { enabled: false } } } as never)

const db: any = sqlite
  ? {
      unsafe: (sql: string, params: unknown[] = []) => ({
        execute: async () => {
          const statement = sql.replace(/\$\d+/g, '?').replace(/FOR UPDATE SKIP LOCKED/, '').replace(/ADD COLUMN IF NOT EXISTS/, 'ADD COLUMN')
          if (/^\s*ALTER/.test(statement)) return []
          // Rows come back in an order of the database's choosing.
          if (/RETURNING/.test(statement)) return sqlite.query(statement).all(...params as never[]).reverse()
          if (/^\s*SELECT/.test(statement)) return sqlite.query(statement).all(...params as never[])
          return { count: sqlite.query(statement).run(...params as never[]).changes }
        },
      }),
    }
  : live

try {
  await Outbox.ensureTable(db)
  const start = Date.now()
  // One try each: a message claimed with a batch but never reached has not used
  // its try, so the relay that takes it over still delivers it.
  for (let i = 0; i < 4; i++)
    await Outbox.record({ topic: 'orders', payload: { n: i }, maxAttempts: 1, availableAt: new Date(start - 10_000 + i * 1000) } as never, db)

  const LEASE = 400
  const delivered: Array<[string, number]> = []
  let other: Promise<unknown> | undefined
  const relay = (name: string, work: number) => Outbox.relay({
    db,
    leaseTimeoutMs: LEASE,
    handler: async (message: { payload: unknown }) => {
      const { n } = message.payload as { n: number }
      delivered.push([name, n])
      // While the second message is out, the batch's first lease has run out
      // and another relay comes by.
      if (name === 'first' && n === 1)
        other = relay('second', 0)
      await Bun.sleep(work)
    },
  } as never)

  const first = await relay('first', 300) as { claimed: number, published: number }
  const second = await other as { published: number }
  assert.deepEqual(delivered.filter(([name]) => name === 'first').map(([, n]) => n).slice(0, 2), [0, 1], 'messages go out in order')
  assert.deepEqual(delivered.map(([, n]) => n).sort(), [0, 1, 2, 3], 'each message is delivered once')
  assert.equal(first.published + second.published, 4)
  const rows = await db.unsafe('SELECT attempts, status FROM outbox_messages').execute() as Array<{ attempts: number, status: string }>
  assert.deepEqual(rows.map(row => [Number(row.attempts), row.status]), Array.from({ length: 4 }, () => [1, 'published']))
  console.log('outbox lease OK')
}
finally {
  if (!sqlite) resetDatabaseConnection()
}
