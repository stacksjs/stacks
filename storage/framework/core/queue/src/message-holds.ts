import { log } from '@stacksjs/logging'
import { createTableIfMissing } from './create-table'

/**
 * How often an SQS message was put back without its handler having run.
 *
 * SQS counts every receive (`ApproximateReceiveCount`) and lets nobody correct
 * the count, nor change the message, so a job a rate limit held back five
 * times looks exactly like one that ran, and died, five times. The database
 * driver keeps this count in the job's row; an SQS message has nowhere to put
 * it, so it lives in the app's database (`queue_message_holds`, created on
 * first use), where every worker of the queue can read it.
 */
const TABLE = 'queue_message_holds'

/** The longest SQS keeps a message, in seconds: after that the count is of no use. */
const RETENTION_SECONDS = 14 * 24 * 60 * 60

const tables = new WeakMap<object, Promise<unknown>>()

async function runtime(): Promise<typeof import('@stacksjs/database/runtime')> {
  const database = await import('@stacksjs/database/runtime')
  const scope = database.databaseConnectionScope()
  let ready = tables.get(scope)

  if (!ready) {
    ready = createTableIfMissing(
      database.db,
      `CREATE TABLE IF NOT EXISTS ${TABLE} (message_id VARCHAR(128) PRIMARY KEY, holds INTEGER NOT NULL, expires_at BIGINT NOT NULL)`,
    ).catch((error) => {
      tables.delete(scope)
      throw error
    })
    tables.set(scope, ready)
  }

  await ready
  return database
}

const nowSeconds = (): number => Math.floor(Date.now() / 1000)

/** Count one more time this message went back unrun. Call it before the message is visible again. */
export async function recordMessageHold(messageId: string): Promise<void> {
  const { db, getDatabaseDialect, sqlHelpers } = await runtime()
  const dialect = sqlHelpers(getDatabaseDialect())
  await db.deleteFrom(TABLE).where('expires_at', '<=', nowSeconds()).execute()
  const conflict = dialect.isMysql
    ? 'ON DUPLICATE KEY UPDATE holds = holds + 1'
    : `ON CONFLICT (message_id) DO UPDATE SET holds = ${TABLE}.holds + 1`
  await db.unsafe(
    `INSERT INTO ${TABLE} (message_id, holds, expires_at) VALUES (${[1, 2, 3].map(index => dialect.param(index)).join(', ')}) ${conflict}`,
    [messageId, 1, nowSeconds() + RETENTION_SECONDS],
  ).execute()
}

/** How often this message went back unrun, or undefined when that cannot be read. */
export async function messageHolds(messageId: string): Promise<number | undefined> {
  try {
    const { db } = await runtime()
    const row = await db.selectFrom(TABLE).where('message_id', '=', messageId).select(['holds']).executeTakeFirst()
    return Number((row as { holds?: unknown } | undefined)?.holds ?? 0)
  }
  catch (error) {
    log.warn(`[queue/sqs] Could not read how often message ${messageId} was held back, so its tries are counted from its receives:`, error)
    return undefined
  }
}

/** The message is gone, so its count is too. */
export async function forgetMessageHolds(messageId: string): Promise<void> {
  const { db } = await runtime()
  await db.deleteFrom(TABLE).where('message_id', '=', messageId).execute()
}
