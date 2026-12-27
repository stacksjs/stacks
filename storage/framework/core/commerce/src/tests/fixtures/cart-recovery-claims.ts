/**
 * Announcing an abandoned cart once rests on one UPDATE that compares two
 * columns, copies one to the other and is judged by its row count. SQLite
 * keeps those columns as text, so this runs it where they are real timestamps,
 * and on MySQL where `updated_at` moves by itself.
 */

import assert from 'node:assert/strict'
import { basename, dirname, join } from 'node:path'
import process from 'node:process'

const dialect = process.env.DB_CONNECTION
assert(dialect === 'sqlite' || dialect === 'postgres' || dialect === 'mysql')
const configPath = process.env.STACKS_CART_RECOVERY_CONFIG
assert(configPath && basename(dirname(configPath)).startsWith('stacks-cart-recovery-'))
if (dialect === 'sqlite') {
  assert.equal(dirname(process.env.DB_DATABASE_PATH!), dirname(configPath))
}
else {
  assert.equal(process.env.DB_DATABASE_PATH, ':memory:')
  assert(process.env.DB_DATABASE?.startsWith('stacks_cart_recovery_'))
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(process.env.DB_HOST!))
}

const { overridesReady } = await import('@stacksjs/config')
await overridesReady
const { db, ensureDatabaseConfigLoaded, initializeDbConfig, resetDatabaseConnection } = await import('@stacksjs/database')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: {
  default: dialect,
  connections: dialect === 'sqlite' ? { sqlite: { database: process.env.DB_DATABASE_PATH } } : {
    [dialect]: { name: process.env.DB_DATABASE, host: process.env.DB_HOST, port: Number(process.env.DB_PORT), username: process.env.DB_USERNAME, password: process.env.DB_PASSWORD },
  },
  queryLogging: { enabled: false },
} })

const { buildMigrationPlan, generateSql, loadModels } = await import('bun-query-builder')
const { formatDate } = await import('@stacksjs/orm')
const { CartRecoveryNotMigratedError, dispatchAbandonedCartRecovery } = await import('../../orders/abandoned-cart')

const HOUR = 3_600_000
const start = Date.now()
const at = (hours: number): Date => new Date(start + hours * HOUR)
const announced: number[] = []
let onRecoverable: (id: number) => Promise<void> | void = () => {}
const run = (hours: number) => dispatchAbandonedCartRecovery({
  secret: 'fixture',
  now: at(hours),
  onRecoverable: async ({ cart }) => {
    await onRecoverable(cart.id)
    announced.push(cart.id)
  },
})
const carts = async () => await db.selectFrom('carts').selectAll().orderBy('id', 'asc').execute() as Array<Record<string, unknown>>
const leftAt = async () => (await carts()).map(row => String(row.updated_at))
const touch = (id: number, hours: number) => db.updateTable('carts').set({ total_items: 2, updated_at: formatDate(at(hours)) }).where('id', '=', id).execute()

try {
  await assert.rejects(run(0), CartRecoveryNotMigratedError)

  const modelsDir = join(import.meta.dir, '../../../../../defaults/app/Models')
  const models = { ...(await loadModels({ modelsDir })), ...(await loadModels({ modelsDir: join(modelsDir, 'commerce') })) }
  const plan = buildMigrationPlan(models, { dialect })
  plan.tables = plan.tables.filter(table => table.table === 'carts')
  for (const column of plan.tables[0]!.columns)
    delete column.references
  for (const statement of generateSql(plan))
    await db.unsafe(statement).execute()
  if (dialect === 'mysql')
    await db.unsafe('ALTER TABLE carts MODIFY updated_at datetime NULL ON UPDATE CURRENT_TIMESTAMP').execute()

  for (const id of [1, 2])
    await db.insertInto('carts').values({ id, status: 'active', currency: 'USD', total_items: 1, subtotal: 100, total: 100, expires_at: '2099-01-01 00:00:00', updated_at: formatDate(at(-1 - id)) }).execute()
  const left = await leftAt()

  // Cart 2 fails, so only cart 1 stays announced, and neither idle clock moves.
  onRecoverable = (id) => {
    if (id === 2)
      throw new Error('mail server is down')
  }
  const first = await run(0)
  assert.deepEqual([first.scanned, first.dispatched, first.failed], [2, 1, 1], JSON.stringify(first))
  assert.deepEqual(await leftAt(), left)

  // While this run announces cart 2, another finds nothing left to announce.
  onRecoverable = async () => {
    onRecoverable = () => {}
    assert.equal((await run(1)).scanned, 0)
  }
  assert.equal((await run(1)).dispatched, 1)
  assert.equal((await run(2)).scanned, 0)
  assert.deepEqual(announced, [1, 2])
  assert.deepEqual(await leftAt(), left)

  // Cart 2 is announced by another run between the scan and the claim.
  await touch(1, 3)
  await touch(2, 2)
  onRecoverable = async () => {
    onRecoverable = () => {}
    assert.equal((await run(5)).dispatched, 1)
  }
  const raced = await run(5)
  assert.deepEqual([raced.scanned, raced.dispatched, raced.failed], [2, 1, 0], JSON.stringify(raced))
  assert.deepEqual(announced, [1, 2, 2, 1])

  // What the listener writes to the cart is not the shopper coming back.
  await touch(1, 6)
  onRecoverable = async (id) => { await touch(id, 8) }
  assert.equal((await run(8)).dispatched, 1)
  assert.equal((await run(10)).scanned, 0)
  console.log('cart recovery claims OK')
}
finally {
  await resetDatabaseConnection()
}
process.exit(0)
