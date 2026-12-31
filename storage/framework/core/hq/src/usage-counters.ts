import type { CounterKey, CounterStore } from './counter'
import type { SqlClient, SqlDialect, SqlDialectOption } from './types'
import { dialectOf, placeholder, runSql, tableName } from './sql'

export const USAGE_COUNTERS_TABLE = 'usage_counters'

export interface UsageCountersSchemaOptions {
  table?: string
  dialect?: SqlDialect
}

export interface UsageCountersStoreOptions {
  table?: string
  /** `'auto'` asks the database on first use. Default `'sqlite'`. */
  dialect?: SqlDialectOption
}

/**
 * The package-owned schema for `usage_counters`: one row per
 * (owner, meter, period), `used` as a whole number of units.
 *
 * Returned for a service to put in a migration, or to hand to
 * `ensureUsageCountersTable`. No migration file is written implicitly.
 */
export function usageCountersMigrationSql(options: UsageCountersSchemaOptions = {}): string[] {
  const table = tableName(options.table ?? USAGE_COUNTERS_TABLE)
  const dialect = options.dialect ?? 'sqlite'
  const timestamp = dialect === 'postgres' ? 'TIMESTAMPTZ' : dialect === 'mysql' ? 'TIMESTAMP' : 'DATETIME'

  return [
    `CREATE TABLE IF NOT EXISTS ${table} (`
    + 'owner VARCHAR(191) NOT NULL,'
    + 'meter VARCHAR(64) NOT NULL,'
    // Wide enough for every period: `YYYY-MM`, `YYYY-MM-DD`, `YYYY-MM@DD`.
    + 'period VARCHAR(16) NOT NULL,'
    + 'used BIGINT NOT NULL DEFAULT 0,'
    + `updated_at ${timestamp} DEFAULT CURRENT_TIMESTAMP,`
    + 'PRIMARY KEY (owner, meter, period)'
    + ')',
  ]
}

/**
 * Widen `period` on a table made before daily and anchored periods
 * (stacksjs/stacks#3558), where it was `CHAR(7)`. Postgres and MySQL enforce
 * that width; SQLite does not, so it needs nothing.
 */
export function usageCountersWidenPeriodSql(options: UsageCountersSchemaOptions = {}): string[] {
  const table = tableName(options.table ?? USAGE_COUNTERS_TABLE)
  const dialect = options.dialect ?? 'sqlite'
  if (dialect === 'postgres')
    return [`ALTER TABLE ${table} ALTER COLUMN period TYPE VARCHAR(16)`]
  if (dialect === 'mysql')
    return [`ALTER TABLE ${table} MODIFY period VARCHAR(16) NOT NULL`]

  return []
}

/** Explicitly provision the table using the package-owned schema. */
export async function ensureUsageCountersTable(client: SqlClient, options: UsageCountersStoreOptions = {}): Promise<void> {
  const dialect = await dialectOf(client, options.dialect)()
  for (const sql of usageCountersMigrationSql({ table: options.table, dialect }))
    await runSql(client, sql)
}

/**
 * A `CounterStore` over `usage_counters`.
 *
 * `add` is an upsert whose update is `used = used + delta`, computed by the
 * database. Any number of app instances therefore converge on one total
 * instead of overwriting each other, and the statement's answer is the new
 * total, so the counter never issues a separate read to learn where an
 * account stands.
 */
export function sqlCounterStore(client: SqlClient, options: UsageCountersStoreOptions = {}): CounterStore {
  const table = tableName(options.table ?? USAGE_COUNTERS_TABLE)
  const dialect = dialectOf(client, options.dialect)

  async function read(key: CounterKey): Promise<number> {
    const p = placeholderFor(await dialect())
    const row = (await runSql(client, `SELECT used FROM ${table} WHERE owner = ${p(1)} AND meter = ${p(2)} AND period = ${p(3)} LIMIT 1`, [key.owner, key.meter, key.period]))[0]
    return Number(row?.used ?? 0)
  }

  return {
    read,
    async range(owner, meter, from, to) {
      const p = placeholderFor(await dialect())
      const rows = await runSql(
        client,
        `SELECT period, used FROM ${table} WHERE owner = ${p(1)} AND meter = ${p(2)} AND period >= ${p(3)} AND period <= ${p(4)} ORDER BY period`,
        [owner, meter, from, to],
      )
      return rows.map(row => ({ period: String(row.period), used: Number(row.used ?? 0) }))
    },
    async add({ owner, meter, period, delta }) {
      const values = [owner, meter, period, delta]
      const spoken = await dialect()

      if (spoken === 'mysql') {
        // No RETURNING on MySQL, so the total costs a second statement.
        await runSql(
          client,
          `INSERT INTO ${table} (owner, meter, period, used, updated_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP) `
          + 'ON DUPLICATE KEY UPDATE used = used + VALUES(used), updated_at = CURRENT_TIMESTAMP',
          values,
        )
        // The write succeeded. A failed follow-up read means an unknown
        // total, not a failed delta that the counter should apply again.
        return read({ owner, meter, period }).catch(() => null)
      }

      const p = placeholderFor(spoken)
      const row = (await runSql(
        client,
        `INSERT INTO ${table} (owner, meter, period, used, updated_at) VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, CURRENT_TIMESTAMP) `
        + `ON CONFLICT (owner, meter, period) DO UPDATE SET used = ${table}.used + EXCLUDED.used, updated_at = CURRENT_TIMESTAMP `
        + 'RETURNING used',
        values,
      ))[0]
      return row ? Number(row.used ?? 0) : null
    },
  }
}

function placeholderFor(dialect: SqlDialect): (n: number) => string {
  return n => placeholder(dialect, n)
}
