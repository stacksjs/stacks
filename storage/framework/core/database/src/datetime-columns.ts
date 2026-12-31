/**
 * UTC Datetime Column Guarantee (MySQL), and the Postgres mirror of it
 *
 * A MySQL `TIMESTAMP` column is converted FROM the session timezone on write
 * and back TO it on read. The framework stores naive UTC, so on any server
 * whose session timezone isn't UTC the stored instant is shifted — and the
 * same row read from two different sessions yields two different times. A
 * value written as `2026-08-04 01:52:47` comes back as `2026-08-04 14:22:47`
 * from a `+05:30` session.
 *
 * `DATETIME` is MySQL's naive type: it keeps the literal wall-clock value
 * regardless of session or server timezone, which is exactly what SQLite's
 * text columns and Postgres' `timestamp without time zone` already do. The
 * table creators now declare `DATETIME` (see `sqlHelpers.datetime`), but
 * `CREATE TABLE IF NOT EXISTS` never alters a table that already exists —
 * so every database migrated before that change keeps its `TIMESTAMP`
 * columns and stays broken.
 *
 * This is the ALTER that repairs them. Same shape as `ensureUuidColumns`:
 * idempotent, driver-gated, and safe to run on every `buddy migrate`.
 *
 * Postgres had the same failure in mirror image. Its naive type is
 * `timestamp without time zone`, which the table creators declare, and a
 * column that is `timestamp with time zone` instead shifted every value the
 * framework wrote into it by the session timezone's offset - because the
 * framework writes a naive literal and Postgres interprets one written into an
 * aware column in that zone (stacksjs/stacks#2902). Every Postgres connection
 * now opens in UTC, so new values land correctly in either type. Such columns
 * are still reported, and converted when asked, because they are not the type
 * the framework declares; the conversion can also repair rows written before
 * that, given the zone they were written in. See `ensureNaiveTimestampColumns`
 * below.
 *
 * ## Why the conversion preserves the intended value
 *
 * `ALTER TABLE … MODIFY col DATETIME` reads each `TIMESTAMP` back through the
 * session timezone and stores that wall-clock literal. Since the rows were
 * written through that same session timezone, the value that comes out is
 * the literal the application originally wrote — the shift introduced on
 * write is undone by the read, and what lands in the `DATETIME` column is the
 * intended UTC value. Rows written under a *different* session timezone (a
 * server that moved, or a DST boundary) were already inconsistent with each
 * other and cannot be recovered by any conversion.
 *
 * Pinning the session timezone instead would have been the other way to fix
 * this, but it is not reachable on MySQL: Bun's `SQL` is a connection pool
 * that exposes no connection-string parameter, option, or connect hook for it
 * there (its `connection` startup parameters are Postgres only, which is how
 * Postgres connections are pinned to UTC), so
 * a `SET time_zone` applies to one pooled connection and every other
 * connection keeps the server default (measured: 7 of 8 connections missed
 * it).
 */

import process from 'node:process'
import { SQL } from 'bun'
import { log } from '@stacksjs/logging'
import { db } from './utils'
import { dialectCapabilities, resolvedDatabaseDriver } from './dialect'
import type { MaintenanceClient } from './ensure-database'
import { buildConnectionUrl, resolveConnectionTarget } from './ensure-database'
import { traitTableNames } from './trait-tables'
import { appOwnedAuthTableReasons } from './auth-tables'

/**
 * The framework-owned tables whose datetime columns this guarantee covers.
 *
 * Model-backed tables are deliberately absent: their columns come from the
 * migration generator, which is a separate path with its own column types.
 * `appOwned` names the auth tables an app's own model owns instead (an app's
 * `api_keys`, see {@link appOwnedDatetimeTables}), which are model-backed
 * and so left out too.
 */
export function frameworkDatetimeTables(appOwned: Iterable<string> = []): string[] {
  const owned = new Set([...appOwned].map(table => table.toLowerCase()))
  return [
    // trait-tables.ts — these shipped briefly with VARCHAR timestamp columns
    // before `sqlDateTime()` made a real datetime column workable on MySQL.
    ...traitTableNames(),
    // auth-tables.ts
    'passkeys',
    'password_resets',
    // Created by `migrateAuthTables` alongside the rest and missing from this
    // list until `utc-defaults.ts` derived its own from it and noticed.
    'email_verifications',
    'oauth_clients',
    'oauth_access_tokens',
    'oauth_refresh_tokens',
    'two_factor_challenges',
    'two_factor_pending_secrets',
    'webauthn_challenges',
    'oauth_flows',
    'api_keys',
    // rbac-tables.ts
    'roles',
    'permissions',
    'user_roles',
    'user_permissions',
    'role_permissions',
    // notification-tables.ts
    'notifications',
    'notification_preferences',
    'notification_deliveries',
  ].filter(table => !owned.has(table))
}

/**
 * The tables in {@link frameworkDatetimeTables} this app owns instead, left out
 * of the repairs the same way `migrateAuthTables` leaves them alone
 * (`appOwnedAuthTableReasons` in `auth-tables.ts`). An app's own `api_keys`
 * declares its column types itself (HQ's are `timestamptz` on purpose), so
 * reporting, converting or re-defaulting them would fight the app's migration.
 */
export async function appOwnedDatetimeTables(options: { userModelsRoot?: string } = {}): Promise<string[]> {
  const reasons = await appOwnedAuthTableReasons({ userRoot: options.userModelsRoot })
  for (const [table, reason] of reasons)
    log.debug(`[datetime-columns] Skipping ${table}: ${reason}.`)
  return [...reasons.keys()]
}

interface TimestampColumn {
  table: string
  column: string
  nullable: boolean
  /** The column's existing DEFAULT, verbatim, or null when it has none. */
  columnDefault: string | null
  /** e.g. `DEFAULT_GENERATED on update CURRENT_TIMESTAMP` */
  extra: string
}

/**
 * Every `TIMESTAMP` column still present on a framework table.
 *
 * Reads `information_schema` rather than `SHOW COLUMNS` so the query is a
 * single round-trip and can be filtered to the current schema.
 */
export async function findTimestampColumns(options: { userModelsRoot?: string } = {}): Promise<TimestampColumn[]> {
  const tables = frameworkDatetimeTables(await appOwnedDatetimeTables(options))
  const placeholders = tables.map(() => '?').join(', ')

  // `varchar` is matched too, and only for the two timestamp column names:
  // the trait tables shipped briefly with VARCHAR(64) here, and a database
  // migrated in that window needs the same repair. Restricting to
  // created_at/updated_at keeps a legitimate text column from being caught.
  const rows = await db.unsafe(
    `SELECT TABLE_NAME, COLUMN_NAME, IS_NULLABLE, COLUMN_DEFAULT, EXTRA
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME IN (${placeholders})
      AND (
        DATA_TYPE = 'timestamp'
        OR (DATA_TYPE = 'varchar' AND COLUMN_NAME IN ('created_at', 'updated_at'))
      )`,
    tables,
  ).execute()

  // An information_schema result: MySQL answers upper-case column names,
  // Postgres lower-case, which is why each field is read both ways. Every read
  // is coerced below, so the generic row shape is enough.
  return (rows as Array<Record<string, unknown>>).map(row => ({
    table: String(row.TABLE_NAME ?? row.table_name),
    column: String(row.COLUMN_NAME ?? row.column_name),
    nullable: String(row.IS_NULLABLE ?? row.is_nullable).toUpperCase() === 'YES',
    // Coerced like its neighbours: the driver hands back whatever the column
    // default is, and TimestampColumn declares a string.
    columnDefault: ((row.COLUMN_DEFAULT ?? row.column_default) ?? null) as string | null,
    extra: String(row.EXTRA ?? row.extra ?? ''),
  }))
}

/**
 * The `MODIFY` that converts one column, preserving its nullability, default
 * and any `ON UPDATE CURRENT_TIMESTAMP` clause.
 *
 * Identifiers come from `information_schema` and are re-validated here before
 * being spliced into DDL, which cannot take a placeholder.
 */
export function modifyToDatetimeSql(column: TimestampColumn): string {
  const safe = /^[a-z_]\w*$/i
  if (!safe.test(column.table) || !safe.test(column.column))
    throw new Error(`[datetime-columns] Refusing to alter unsafe identifier: ${column.table}.${column.column}`)

  let ddl = `ALTER TABLE \`${column.table}\` MODIFY \`${column.column}\` DATETIME`
  ddl += column.nullable ? ' NULL' : ' NOT NULL'

  if (column.columnDefault !== null) {
    // CURRENT_TIMESTAMP is a function, not a literal, so it must not be quoted.
    const isFunction = /^CURRENT_TIMESTAMP(\(\d*\))?$/i.test(String(column.columnDefault))
    ddl += isFunction
      ? ` DEFAULT ${column.columnDefault}`
      : ` DEFAULT '${String(column.columnDefault).replace(/'/g, "''")}'`
  }

  if (/on update CURRENT_TIMESTAMP/i.test(column.extra))
    ddl += ' ON UPDATE CURRENT_TIMESTAMP'

  return ddl
}

/** Environment escape hatch: convert the columns instead of reporting them. */
export const AWARE_TIMESTAMP_CONVERSION_ENV = 'STACKS_CONVERT_AWARE_TIMESTAMPS'

/** Whether an operator asked for the conversion rather than the report. */
export function convertAwareTimestampsRequested(env: Record<string, string | undefined> = process.env): boolean {
  const raw = env[AWARE_TIMESTAMP_CONVERSION_ENV]?.trim().toLowerCase()
  return raw === '1' || raw === 'true'
}

/**
 * Environment: the zone the values in aware columns were written in. The
 * conversion reads them in it, which repairs rows written before Stacks
 * 0.75.756 on a server whose zone was not UTC. Unset, it reads them in UTC.
 */
export const AWARE_TIMESTAMP_WRITTEN_IN_ENV = 'STACKS_AWARE_TIMESTAMPS_WRITTEN_IN'

/** The zone an operator says the values were written in, if they said one. */
export function awareTimestampsWrittenIn(env: Record<string, string | undefined> = process.env): string | undefined {
  return env[AWARE_TIMESTAMP_WRITTEN_IN_ENV]?.trim() || undefined
}

/** A time zone name safe to splice into DDL, which takes no placeholder. */
const SAFE_ZONE = /^[\w+\-/]{1,64}$/

/**
 * Whether a zone has no offset in winter or in summer, so values read in it
 * are values read in UTC. `Europe/London` is UTC in January only.
 */
export function isUtcEquivalentZone(zone: string): boolean {
  try {
    const format = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' })
    return [Date.UTC(2026, 0, 15), Date.UTC(2026, 6, 15)].every(instant =>
      /^GMT(?:[+-]00:?00)?$/.test(format.formatToParts(instant).find(part => part.type === 'timeZoneName')?.value ?? ''))
  }
  catch {
    return false
  }
}

/** One connection without the UTC startup parameter: what every session was before. */
function connectWithoutZone(url: string): MaintenanceClient {
  // Bun's PGDATABASE default otherwise overrides the URL path.
  const database = decodeURIComponent(new URL(url).pathname.slice(1))
  return new SQL(url, { max: 1, database }) as unknown as MaintenanceClient
}

/**
 * The zone a Postgres connection gets when it does not ask for one: the
 * database's default, else the server's.
 *
 * Every session took it before Stacks 0.75.756 opened its connections in UTC,
 * so it is the zone values written into aware columns then were read in. Asked
 * of a separate connection, because the framework's own sessions now report
 * UTC. Null when it cannot be read, which callers treat as unknown.
 */
export async function legacySessionZone(connect: (url: string) => MaintenanceClient = connectWithoutZone): Promise<string | null> {
  const target = resolveConnectionTarget()
  if (!target || target.dialect !== 'postgres')
    return null

  let client: MaintenanceClient | undefined

  try {
    client = connect(buildConnectionUrl(target, target.database))
    const rows = await client.unsafe('SHOW TimeZone') as Array<Record<string, unknown>>
    const zone = Object.values(rows[0] ?? {})[0]
    return typeof zone === 'string' && zone ? zone : null
  }
  catch {
    return null
  }
  finally {
    await client?.close()
  }
}

/** A framework column Postgres stores WITH a timezone, against the convention. */
export interface AwareTimestampColumn {
  table: string
  column: string
}

/**
 * Framework columns Postgres holds as `timestamp with time zone`.
 *
 * The framework writes a naive literal (`sqlDateTime()`, no offset) and
 * Postgres interprets one written into an aware column in the SESSION
 * timezone. While sessions took the server's zone, the stored instant was
 * shifted by that offset on any server not in UTC. Measured: with the session
 * zone at `Asia/Manila`, `2026-10-14T12:00:00.000` into `timestamptz` read back
 * as `2026-10-14T04:00:00.000Z`, which made token issuance fail with
 * `Failed to persist the requested access token` (stacksjs/stacks#2902).
 * Sessions now open in UTC, so that no longer happens to new values, but
 * values written before it on such a server are still shifted.
 *
 * The table creators declare `timestamp without time zone`, so a database the
 * framework built has none of these. One appears from a hand-written
 * migration, an older corpus, or a restore from a database that had them.
 */
export async function findAwareTimestampColumns(options: { userModelsRoot?: string } = {}): Promise<AwareTimestampColumn[]> {
  const tables = frameworkDatetimeTables(await appOwnedDatetimeTables(options))
  const placeholders = tables.map((_, index) => `$${index + 1}`).join(', ')

  const rows = await db.unsafe(
    `SELECT table_name, column_name
     FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name IN (${placeholders})
       AND data_type = 'timestamp with time zone'
     ORDER BY table_name, column_name`,
    tables,
  ).execute()

  return (rows as Array<Record<string, unknown>>).map(row => ({
    table: String(row.table_name ?? row.TABLE_NAME),
    column: String(row.column_name ?? row.COLUMN_NAME),
  }))
}

/**
 * The `ALTER` that makes one aware column naive, reading each value in
 * `writtenIn`: the zone it was written in.
 *
 * A naive UTC literal written into an aware column was read in the session's
 * zone, so the stored value's wall clock in that zone is the literal the
 * application wrote. Since Stacks 0.75.756 that zone is UTC, the default here.
 * Before it, it was the database's own default; reading rows from then in that
 * zone repairs them. The zone is named rather than left to the session (a
 * `::timestamp` cast), so the printed statement means the same in psql, whose
 * session takes the server's zone.
 *
 * Identifiers come from `information_schema` and the zone from an operator;
 * both are re-validated here before being spliced into DDL, which cannot take
 * a placeholder.
 */
export function convertToNaiveSql(column: AwareTimestampColumn, writtenIn: string = 'UTC'): string {
  const safe = /^[a-z_]\w*$/i
  if (!safe.test(column.table) || !safe.test(column.column))
    throw new Error(`[datetime-columns] Refusing to alter unsafe identifier: ${column.table}.${column.column}`)
  if (!SAFE_ZONE.test(writtenIn))
    throw new Error(`[datetime-columns] Refusing an unsafe time zone: ${writtenIn}`)

  return alterToNaive(column, writtenIn)
}

function alterToNaive(column: AwareTimestampColumn, zone: string): string {
  return `ALTER TABLE "${column.table}" ALTER COLUMN "${column.column}" TYPE timestamp USING "${column.column}" AT TIME ZONE '${zone}'`
}

/**
 * What an operator is told when a framework table holds an aware column.
 *
 * Reported rather than converted, because the repair is DDL on a column that
 * may be large and is someone else's data. The flag converts.
 *
 * `legacyZone` is the zone sessions took before Stacks 0.75.756 (see
 * {@link legacySessionZone}). When it is UTC every value is exact and keeping
 * them is the whole answer. Otherwise values written before the upgrade are
 * off by its offset, and the operator is offered the conversion that reads
 * them in it. Which rows were written before the upgrade is something only
 * the operator can know, so nothing here guesses: keeping each value is the
 * default, and never makes a value worse than it is.
 */
export function formatAwareTimestampWarning(columns: readonly AwareTimestampColumn[], options: { legacyZone?: string | null } = {}): string {
  const shown = columns.slice(0, 5)
  const zone = options.legacyZone ?? null
  const exact = zone !== null && isUtcEquivalentZone(zone)
  const statements = (writtenIn?: string) => shown.map(column => `  ${writtenIn === undefined ? convertToNaiveSql(column) : alterToNaive(column, writtenIn)};`)

  const lines: Array<string | null> = [
    `[datetime-columns] ${columns.length} framework column(s) are \`timestamp with time zone\`, where the framework declares \`timestamp\` (without time zone):`,
    ...shown.map(column => `  ${column.table}.${column.column}`),
    columns.length > shown.length ? `  ... and ${columns.length - shown.length} more` : null,
    '',
    'The framework writes timestamps without a zone, meaning UTC, and Postgres reads one written into one of these',
    'columns in the session timezone. Connections open in UTC since Stacks 0.75.756, so values written since are exact.',
  ]

  if (exact) {
    lines.push(
      `Before that they took this database's default, ${zone}, which is UTC as well, so every value is exact.`,
      '',
      `Convert them to the declared type, keeping each value: re-run with ${AWARE_TIMESTAMP_CONVERSION_ENV}=1, or by hand:`,
      ...statements(),
    )
    return lines.filter(line => line !== null).join('\n')
  }

  const named = zone ?? '<zone>'
  lines.push(
    zone !== null
      ? `Before that they took this database's default, ${zone}, so values written then are off by its offset (#2902).`
      : 'Before that they took the database\'s default zone, which could not be read here. If it was not UTC, values written then are off by its offset (#2902).',
    '',
    `If the values were written since the upgrade, or you are not sure, convert keeping each value: re-run with`,
    `${AWARE_TIMESTAMP_CONVERSION_ENV}=1, or by hand:`,
    ...statements(),
    '',
    `If every value was written before the upgrade, convert reading them in ${zone ?? 'that zone'}, which repairs them: re-run with`,
    `${AWARE_TIMESTAMP_CONVERSION_ENV}=1 ${AWARE_TIMESTAMP_WRITTEN_IN_ENV}=${named}, or by hand:`,
    ...statements(named),
    '',
    'A conversion cannot tell rows written before the upgrade from rows written after it. Repair a mix of both by hand.',
  )
  return lines.filter(line => line !== null).join('\n')
}

/**
 * Convert every remaining `TIMESTAMP` column on a framework table to
 * `DATETIME`. MySQL-only and idempotent — once converted the
 * `information_schema` query returns nothing and this is a single cheap
 * SELECT. A claimable auth table the app owns is not a framework table here
 * ({@link appOwnedDatetimeTables}); `userModelsRoot` points that check at a
 * models directory other than the app's `app/Models`.
 */
export async function ensureUtcDatetimeColumns(options: { verbose?: boolean, userModelsRoot?: string } = {}): Promise<{ success: boolean, converted: number, error?: string }> {
  const driver = resolvedDatabaseDriver()
  const wire = dialectCapabilities(driver).wire

  // Postgres keeps the framework's declared types for as long as its columns
  // are naive, which the table creators make them. One that is aware is
  // reported - or, behind the flag, converted, repairing rows from before
  // connections opened in UTC when the operator names the zone they took.
  if (wire === 'postgres')
    return await ensureNaiveTimestampColumns(options)

  // Only MySQL-wire dialects convert on read; SQLite stores text.
  if (wire !== 'mysql')
    return { success: true, converted: 0 }

  try {
    const columns = await findTimestampColumns(options)

    if (columns.length === 0) {
      if (options.verbose) log.info('No TIMESTAMP columns left to convert')
      return { success: true, converted: 0 }
    }

    for (const column of columns) {
      if (options.verbose) log.info(`Converting ${column.table}.${column.column} to DATETIME...`)
      await db.unsafe(modifyToDatetimeSql(column)).execute()
    }

    log.debug(`[datetime-columns] Converted ${columns.length} TIMESTAMP column(s) to DATETIME`)
    return { success: true, converted: columns.length }
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // Never fail the migrate over this: an un-converted column still works,
    // it is only timezone-fragile.
    log.error(`Failed to convert TIMESTAMP columns to DATETIME: ${message}`)
    return { success: false, converted: 0, error: message }
  }
}

/**
 * Report, or behind {@link AWARE_TIMESTAMP_CONVERSION_ENV} convert, every
 * framework column Postgres holds with a timezone. With
 * {@link AWARE_TIMESTAMP_WRITTEN_IN_ENV} the conversion reads the values in
 * that zone, which repairs rows written before connections opened in UTC.
 *
 * Reporting is the default because the repair is DDL on someone else's data:
 * it rewrites a column that may be large, and on a table the application is
 * serving. An operator who reads the message can run it in a window of their
 * choosing, with the statement printed for them, or set the flag and let the
 * next migrate do it.
 *
 * Idempotent either way: once a column is naive the query returns nothing and
 * this is a single cheap SELECT.
 */
/** Whether Postgres knows `zone` as a full name: not an abbreviation, which is a fixed offset. */
async function isKnownZoneName(zone: string): Promise<boolean> {
  if (!SAFE_ZONE.test(zone))
    return false

  const rows = await db.unsafe('SELECT 1 FROM pg_timezone_names WHERE name = $1', [zone]).execute() as unknown[]
  return rows.length > 0
}

async function ensureNaiveTimestampColumns(options: { verbose?: boolean, userModelsRoot?: string }): Promise<{ success: boolean, converted: number, error?: string }> {
  try {
    const columns = await findAwareTimestampColumns(options)

    if (columns.length === 0) {
      if (options.verbose) log.info('No aware timestamp columns on framework tables')
      return { success: true, converted: 0 }
    }

    if (!convertAwareTimestampsRequested()) {
      log.warn(formatAwareTimestampWarning(columns, { legacyZone: await legacySessionZone() }))
      return { success: true, converted: 0 }
    }

    // Checked against Postgres before any DDL: a misspelt zone would otherwise
    // fail on the first column, or worse, an abbreviation it accepts with a
    // fixed offset would repair winter rows and break summer ones.
    const writtenIn = awareTimestampsWrittenIn()

    if (writtenIn !== undefined && !await isKnownZoneName(writtenIn)) {
      const message = `${AWARE_TIMESTAMP_WRITTEN_IN_ENV}=${writtenIn} is not a time zone name Postgres knows, so nothing was converted. Use a name from pg_timezone_names, such as Asia/Manila.`
      log.error(`[datetime-columns] ${message}`)
      return { success: false, converted: 0, error: message }
    }

    for (const column of columns) {
      if (options.verbose) log.info(`Converting ${column.table}.${column.column} to a naive timestamp${writtenIn ? `, reading values in ${writtenIn}` : ''}...`)
      await db.unsafe(convertToNaiveSql(column, writtenIn)).execute()
    }

    log.debug(`[datetime-columns] Converted ${columns.length} aware timestamp column(s) to naive`)
    return { success: true, converted: columns.length }
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // Never fail the migrate over this, for the same reason the MySQL pass does
    // not: the column still works, it is only timezone-fragile.
    log.error(`Failed to inspect aware timestamp columns: ${message}`)
    return { success: false, converted: 0, error: message }
  }
}
