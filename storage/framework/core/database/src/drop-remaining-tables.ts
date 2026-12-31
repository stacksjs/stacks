/**
 * Drop every table the database still holds, read from its own catalog.
 *
 * The drop lists before this come from the models, so a table only a migration
 * creates (a hand-written `usage_counters`, a framework service table, an FTS
 * index) outlived "drop all tables", and the migration's
 * `CREATE TABLE IF NOT EXISTS` then kept its rows. Both `migrate:fresh`
 * (`resetDatabase`) and the per-driver resets end here, so the two paths cannot
 * disagree about what "all" means.
 */
import { assertDestructiveCommandAllowed } from './destructive-commands'
import { db } from './utils'

export type DropDialect = 'sqlite' | 'mysql' | 'vitess' | 'postgres'

const run = async <T>(sql: string): Promise<T> => await db.unsafe(sql).execute() as unknown as T

export async function dropRemainingTables(dialect: DropDialect): Promise<void> {
  assertDestructiveCommandAllowed('dropRemainingTables')

  if (dialect === 'sqlite') {
    await run('PRAGMA foreign_keys = OFF')

    try {
      // Virtual tables first: dropping one removes its shadow tables, which
      // would otherwise be listed and dropped out from under it.
      for (const virtualOnly of [true, false]) {
        const remaining = await run<Array<{ name: string }>>(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND ${virtualOnly ? '' : 'NOT '}(sql LIKE 'CREATE VIRTUAL TABLE%')`,
        )
        for (const { name } of remaining)
          await run(`DROP TABLE IF EXISTS "${name.replaceAll('"', '""')}"`)
      }
    }
    finally {
      await run('PRAGMA foreign_keys = ON')
    }

    return
  }

  if (dialect === 'mysql' || dialect === 'vitess') {
    const remaining = await run<Array<{ name?: string, NAME?: string, TABLE_NAME?: string }>>(
      'SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = \'BASE TABLE\'',
    )
    if (remaining.length === 0)
      return

    await run('SET FOREIGN_KEY_CHECKS = 0')

    try {
      for (const row of remaining) {
        const name = String(row.name ?? row.NAME ?? row.TABLE_NAME)
        await run(`DROP TABLE IF EXISTS \`${name.replaceAll('`', '``')}\``)
      }
    }
    finally {
      await run('SET FOREIGN_KEY_CHECKS = 1')
    }

    return
  }

  const remaining = await run<Array<{ tablename: string }>>('SELECT tablename FROM pg_tables WHERE schemaname = current_schema()')
  for (const { tablename } of remaining)
    await run(`DROP TABLE IF EXISTS "${tablename.replaceAll('"', '""')}" CASCADE`)
}
