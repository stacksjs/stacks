/**
 * SQL Dialect Helpers
 *
 * Cross-database compatibility utilities for PostgreSQL, MySQL, and SQLite.
 * Centralizes the isPostgres/isMysql/now/boolTrue/boolFalse/param helpers
 * that were previously duplicated across tokens.ts, auth-tables.ts, and setup.ts.
 *
 * Dialect classification itself lives in `./dialect` — this module renders
 * SQL fragments, that one decides what each dialect is.
 */

import type { DialectCapabilityOptions } from './dialect'
import { dialectCapabilities } from './dialect'
import { isDatetimeValidator, isTimestampTzValidator, isTimestampValidator } from './validators'

export interface SqlDialectHelpers {
  driver: string
  isPostgres: boolean
  isMysql: boolean
  isSqlite: boolean
  /**
   * SQL expression for the DATABASE's current timestamp — `NOW()` on
   * MySQL/Postgres, `datetime('now')` on SQLite.
   *
   * Do NOT compare this against a column the application wrote. The database
   * clock renders space-separated (`2026-08-04 01:52:47`) while the framework
   * writes {@link sqlDateTime}'s canonical `T` form, and on SQLite these
   * columns hold text where `'T' > ' '` — so `expires_at > datetime('now')`
   * was true for every same-day row no matter how long ago it expired, and
   * expired tokens kept validating. Use `sqlDateTimeLiteral()` for those
   * comparisons so both sides come from the same clock in the same format.
   *
   * It remains correct for values the database both writes and compares.
   */
  now: string
  /**
   * A default that writes **naive UTC**, which is what this framework stores.
   *
   * `DEFAULT CURRENT_TIMESTAMP` does not. On PostgreSQL and MySQL it is the
   * session's *local* wall clock, and dropping it into a zoneless column keeps
   * those digits - so a host set to anything but UTC writes a time that never
   * happened, and every reader that treats the column as UTC is out by the
   * offset. It is silent, and wrong times look like times: found in ReviewOS as
   * "7 hours ago" on a row written seconds earlier, on a machine seven hours
   * behind UTC.
   *
   * The column type is not the bug and is deliberately unchanged - naive UTC is
   * the convention this framework picked so every driver behaves alike, because
   * MySQL has nothing equivalent to `timestamptz`. What was wrong is the one
   * value the database supplies for itself.
   *
   * SQLite's `CURRENT_TIMESTAMP` is already UTC, so it is the only dialect that
   * was right by accident.
   */
  utcNow: string
  /** SQL literal for boolean true */
  boolTrue: string
  /** SQL literal for boolean false */
  boolFalse: string
  /** Auto-increment column type */
  autoIncrement: string
  /** Physical 64-bit integer type, preserving SQLite's INTEGER affinity. */
  bigInteger: string
  /** Primary key suffix */
  primaryKey: string
  /**
   * Full DDL for an `id` primary-key column. Composes the dialect-specific
   * auto-increment + primary-key fragments so callers can write one CREATE
   * TABLE per table instead of branching per dialect.
   * Postgres → `id SERIAL PRIMARY KEY`
   * MySQL   → `id INTEGER PRIMARY KEY AUTO_INCREMENT`
   * SQLite  → `id INTEGER PRIMARY KEY AUTOINCREMENT`
   */
  pkColumn: string
  /** Full DDL for the model generator's canonical 64-bit primary key. */
  bigPkColumn: string
  /**
   * Column type for a naive UTC datetime.
   *
   * `DATETIME` on MySQL, not `TIMESTAMP`. A MySQL `TIMESTAMP` is converted
   * from the session timezone on write and back to it on read, so the same
   * row read from two sessions yields two different instants — a value
   * written as `01:52:47` comes back as `14:22:47` from a `+05:30` session.
   * The framework stores naive UTC, and `DATETIME` is MySQL's naive type: it
   * keeps the literal wall-clock value regardless of session or server
   * timezone, matching SQLite's text columns and Postgres'
   * `timestamp without time zone`.
   *
   * Bun's `SQL` is a connection pool and exposes no connection-string
   * parameter, option, or connect hook for the session timezone, so pinning
   * it to UTC is not reachable — a `SET time_zone` lands on one pooled
   * connection and every other connection keeps the server default. The
   * column type is the only place this can be fixed reliably.
   */
  datetime: string
  /**
   * DDL fragment for a nullable datetime column.
   * MySQL needs an explicit `NULL` modifier — without it, the column is
   * implicitly NOT NULL (with `0000-00-00 00:00:00` as the default), which
   * trips the strict-mode insert path. Postgres and SQLite are nullable by
   * default, so the modifier is omitted.
   */
  nullableTimestamp: string
  /**
   * Positional parameter placeholder.
   * PostgreSQL uses $1, $2, ...; MySQL/SQLite use ?.
   */
  param: (index: number) => string
  /**
   * Build parameter placeholders for multiple values.
   * Returns { sql: '$1, $2, $3', values: [...] } (Postgres)
   * or     { sql: '?, ?, ?', values: [...] } (MySQL/SQLite)
   */
  params: (...values: unknown[]) => { sql: string, values: unknown[] }
}

// Reuse only an exact millisecond's immutable formatting. Explicit Date
// arguments still run their own serializer, including custom overrides.
let lastSqlTimestampMs: number | undefined
let lastSqlTimestamp = ''

/**
 * The framework's canonical datetime literal: ISO-8601 UTC **without** the
 * trailing `Z` (`2026-08-04T01:52:47.417`).
 *
 * One format for every dialect, because the alternatives are all broken:
 *
 * - `new Date().toISOString()` — what the framework used to write — is
 *   rejected outright by MySQL in strict mode ("Incorrect datetime value"),
 *   so any insert into a TIMESTAMP column threw. Dropping the `Z` is the
 *   whole difference; MySQL accepts the rest of the ISO shape.
 * - A space-separated literal (`2026-08-04 01:52:47`) is accepted everywhere
 *   but sorts BEFORE an ISO string on SQLite, where these columns hold text.
 *   Mixing it with already-stored ISO rows would corrupt every ordering and
 *   range query over existing data.
 *
 * Keeping the `T` and dropping only the `Z` satisfies all three engines and
 * still sorts correctly against rows written in the old format, since the
 * value is a prefix of the old one for the same instant.
 *
 * Use this for every app-generated timestamp written to, or compared against,
 * a framework table — never the raw `toISOString()`, and never the database's
 * own clock (see below).
 *
 * ## Do not compare these against `NOW()` / `datetime('now')`
 *
 * The DB clock renders as `2026-08-04 01:52:47` — space-separated. On SQLite
 * these columns are text, and `'T' > ' '`, so an ISO value always compares
 * greater than a same-day DB-clock value regardless of the actual instant.
 * That silently made every `expires_at > datetime('now')` check pass for
 * already-expired rows. Compare app-written columns against `sqlDateTime()`.
 */
export function sqlDateTime(value?: Date): string {
  if (value !== undefined)
    return value.toISOString().slice(0, -1)

  const now = Date.now()

  if (now !== lastSqlTimestampMs) {
    lastSqlTimestamp = new Date(now).toISOString().slice(0, -1)
    lastSqlTimestampMs = now
  }

  return lastSqlTimestamp
}

/**
 * {@link sqlDateTime} pre-quoted for interpolation into a raw SQL string.
 * The value is generated from a `Date`, never from user input, so it cannot
 * carry a quote to escape.
 */
export function sqlDateTimeLiteral(value?: Date): string {
  return `'${sqlDateTime(value)}'`
}

/**
 * Read a timestamp back out of a framework table.
 *
 * The counterpart to {@link sqlDateTime}, and mandatory wherever a stored
 * timestamp is compared in JavaScript. `new Date('2026-08-04T01:52:47.417')`
 * — an ISO date-time with no offset — is parsed as **local** time per the ES
 * spec, while the same string with a `Z` is UTC. Since the stored format
 * cannot carry the `Z` (MySQL rejects it), a bare `new Date(...)` on these
 * values silently shifts every comparison by the host's UTC offset. Only a
 * server already running in UTC would look correct.
 *
 * Accepts every shape these columns hold: the canonical `T` format, the
 * space-separated form the database clocks emit, values that still carry a
 * `Z` or an explicit offset from before this format existed, and the `Date`
 * objects the MySQL driver hands back. Anything without an explicit offset is
 * read as UTC, which is what the framework writes.
 *
 * Returns null for missing or unparseable input so callers can fail closed
 * rather than treating a bad value as the epoch.
 */
export function parseSqlDateTime(value: unknown): Date | null {
  if (value === null || value === undefined)
    return null
  if (value instanceof Date)
    return Number.isNaN(value.getTime()) ? null : value

  if (typeof value === 'number') {
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }

  if (typeof value !== 'string')
    return null

  const trimmed = value.trim()
  if (!trimmed)
    return null

  // `2026-08-04 01:52:47` -> `2026-08-04T01:52:47`, strip space before offset (` +02:00`),
  // and expand PostgreSQL 2-digit hour offsets (`+00`, `-07`) on timestamps (not bare YYYY-MM-DD dates!).
  let normalized = trimmed
    .replace(/^(\d{4}-\d{2}-\d{2})\s+/, '$1T')
    .replace(/(T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s+([+-]\d{2}(?::?\d{2})?)$/i, '$1$2')
    .replace(/(T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)([+-]\d{2})$/i, '$1$2:00')

  // Text that is not a SQL or ISO date-time, such as what `String(date)`
  // gives (`Sun Dec 20 2026 06:46:24 GMT-0800 (...)`), names its own zone:
  // a `Z` appended to it read the local clock time as UTC.
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i.test(normalized)) {
    const parsed = new Date(trimmed)
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }

  // No `Z` and no `±HH:MM` / `±HHMM` offset means the value is UTC by
  // convention, so say so explicitly rather than letting JS assume local.
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized))
    normalized += /^\d{4}-\d{2}-\d{2}$/.test(normalized) ? 'T00:00:00Z' : 'Z'

  const parsed = new Date(normalized)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

/**
 * A timestamp a caller sent, in the form a datetime column stores.
 *
 * `schema.timestamp()` is how the framework's models declare a date-time, and
 * the column it generates is a `datetime`. The validator, though, accepts Unix
 * seconds as well as date strings, so a client may send either: the gift card
 * dialog sends seconds. Written as is, a number landed in the column as an
 * integer, which PostgreSQL refuses ("column is of type timestamp without time
 * zone but expression is of type integer") and SQLite stores as a meaningless
 * number in a text column (stacksjs/stacks#3006).
 *
 * A number, or a string of digits, is Unix time: seconds, as the validator
 * defines it, or milliseconds when it is too large to be seconds (from 1e11,
 * about the year 5138). A date string or a `Date` is read with
 * {@link parseSqlDateTime}. All become {@link sqlDateTime}'s canonical literal.
 * `null`, `undefined` and `''` pass through as `null`/`undefined` so an
 * optional column can be cleared, and anything unreadable is returned
 * unchanged for validation to report rather than silently replaced.
 */
export function sqlDateTimeInput(value: unknown): unknown {
  if (value === undefined)
    return undefined
  if (value === null || value === '')
    return null

  let date: Date | null = null
  if (value instanceof Date)
    date = Number.isNaN(value.getTime()) ? null : value
  else if (typeof value === 'number' || (typeof value === 'string' && /^\s*[+-]?\d+\s*$/.test(value))) {
    const unix = Number(value)
    if (Number.isFinite(unix))
      date = new Date(Math.abs(unix) >= 1e11 ? unix : unix * 1000)
  }
  else if (typeof value === 'string')
    date = parseSqlDateTime(value)

  return date && !Number.isNaN(date.getTime()) ? sqlDateTime(date) : value
}

/**
 * Whether an attribute's validation rule gives it a DATETIME column.
 *
 * `timestamp()`, `timestampTz()` and `datetime()` all map to one. A value
 * written there goes through `sqlDateTimeInput` first: MySQL refuses the ISO
 * 8601 form factories and clients produce (stacksjs/stacks#3014).
 */
export function isDateTimeColumnRule(rule: unknown): boolean {
  if (!rule || typeof rule !== 'object')
    return false

  const validator = rule as Parameters<typeof isTimestampValidator>[0]
  return isTimestampValidator(validator) || isTimestampTzValidator(validator) || isDatetimeValidator(validator)
}

/**
 * Read a `DATE` column back out as the `YYYY-MM-DD` it stores.
 *
 * A `DATE` is a day on a calendar with no time and no zone, but drivers hand
 * it back as a JS `Date`, and not all at the same midnight: Bun's Postgres
 * driver builds UTC midnight, others build the host's LOCAL midnight. Read
 * the wrong half and every row on a host east of UTC moves to the day before
 * (`2026-10-18` local midnight in Berlin is `2026-10-17T22:00Z`), which is
 * what `date.toISOString().slice(0, 10)` does to it.
 *
 * A `Date` at local midnight is read from its local fields; any other `Date`
 * (UTC midnight, or a timestamp that was never a date) from its UTC fields.
 * On a UTC host the two agree. Strings that start with a calendar date
 * (`2026-10-18`, `2026-10-18 00:00:00`, `2026-10-18T00:00:00Z`) keep their
 * date part as written. Returns null for missing, invalid or impossible input
 * (`2026-02-31`), so a caller fails closed instead of inventing a day.
 */
export function parseSqlDate(value: unknown): string | null {
  if (value === null || value === undefined)
    return null

  const pad = (n: number, width = 2) => String(n).padStart(width, '0')

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime()))
      return null

    const localMidnight = value.getHours() === 0 && value.getMinutes() === 0 && value.getSeconds() === 0 && value.getMilliseconds() === 0
    return localMidnight
      ? `${pad(value.getFullYear(), 4)}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`
      : value.toISOString().slice(0, 10)
  }

  if (typeof value !== 'string')
    return null

  const match = /^(\d{4}-\d{2}-\d{2})(?:$|[T ])/.exec(value.trim())
  if (!match)
    return null

  const day = match[1]!
  const parsed = new Date(`${day}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day ? day : null
}

/**
 * Create SQL dialect helpers for a given driver.
 *
 * @example
 * ```ts
 * import { sqlHelpers } from '@stacksjs/database'
 * const sql = sqlHelpers('postgres')
 * await db.unsafe(`SELECT * FROM users WHERE id = ${sql.param(1)}`, [userId])
 * ```
 */
export function sqlHelpers(driver: string, options: DialectCapabilityOptions = {}): SqlDialectHelpers {
  // Wire protocol, not feature set: this function only decides how SQL is
  // rendered (placeholders, quoting, `NOW()` vs `datetime('now')`), and every
  // MySQL-wire dialect renders identically. What each one *accepts* in DDL
  // varies and is answered by `dialectCapabilities()` instead.
  //
  // Before this delegated to the capability table, each dialect check was an
  // inline `=== 'mysql' || === 'singlestore'` and a new MySQL-wire dialect
  // that missed one fell through to the SQLite branch — emitting
  // `datetime('now')` and `AUTOINCREMENT` at a MySQL server, failing only at
  // execution time.
  const caps = dialectCapabilities(driver, options)
  const isPostgres = caps.wire === 'postgres'
  const isMysql = caps.wire === 'mysql'
  const isSqlite = caps.wire === 'sqlite'

  return {
    driver,
    isPostgres,
    isMysql,
    isSqlite,
    now: isPostgres || isMysql ? 'NOW()' : `datetime('now')`,
    // Parenthesized on MySQL, and that is not cosmetic: a bare
    // `DEFAULT UTC_TIMESTAMP` is a syntax error there. MySQL accepts exactly
    // one function unparenthesized in a column default, `CURRENT_TIMESTAMP`,
    // and any other expression only in the `DEFAULT (expr)` form it gained in
    // 8.0.13. Without the brackets every framework table that defaults a
    // timestamp fails to create at all - which is how this surfaced, on the
    // first `buddy migrate` against MySQL.
    //
    // MySQL 5.7 and MariaDB have no expression defaults and cannot write UTC
    // in DDL at all; they need a connection whose time zone is UTC instead.
    utcNow: isPostgres
      ? `(now() AT TIME ZONE 'utc')`
      : isMysql ? '(UTC_TIMESTAMP)' : 'CURRENT_TIMESTAMP',
    boolTrue: isPostgres ? 'true' : '1',
    boolFalse: isPostgres ? 'false' : '0',
    autoIncrement: isPostgres ? 'SERIAL' : 'INTEGER',
    bigInteger: isSqlite ? 'INTEGER' : 'BIGINT',
    // A dialect without server-side auto-increment gets a plain primary key
    // and nothing else. Emitting AUTO_INCREMENT on a sharded engine is not a
    // syntax error — it is worse, because each shard would independently
    // hand out the same values and collide. The key has to come from a
    // sequence in an unsharded keyspace or from the application
    // (`useUuid`), so the DDL says only that the column is the key.
    primaryKey: !caps.supportsAutoIncrement
      ? 'PRIMARY KEY'
      : isPostgres
          ? 'PRIMARY KEY'
          : isMysql
            ? 'PRIMARY KEY AUTO_INCREMENT'
            : 'PRIMARY KEY AUTOINCREMENT',
    pkColumn: !caps.supportsAutoIncrement
      ? 'id BIGINT NOT NULL PRIMARY KEY'
      : isPostgres
          ? 'id SERIAL PRIMARY KEY'
          : isMysql
            ? 'id INTEGER PRIMARY KEY AUTO_INCREMENT'
            : 'id INTEGER PRIMARY KEY AUTOINCREMENT',
    bigPkColumn: !caps.supportsAutoIncrement
      ? 'id BIGINT NOT NULL PRIMARY KEY'
      : isPostgres
          ? 'id BIGSERIAL PRIMARY KEY'
          : isMysql
            ? 'id BIGINT PRIMARY KEY AUTO_INCREMENT'
            : 'id INTEGER PRIMARY KEY AUTOINCREMENT',
    datetime: isMysql ? 'DATETIME' : 'TIMESTAMP',
    nullableTimestamp: isMysql ? 'DATETIME NULL' : 'TIMESTAMP',

    param(index: number): string {
      return isPostgres ? `$${index}` : '?'
    },

    params(...values: unknown[]): { sql: string, values: unknown[] } {
      if (isPostgres) {
        const placeholders = values.map((_, i) => `$${i + 1}`).join(', ')
        return { sql: placeholders, values }
      }
      const placeholders = values.map(() => '?').join(', ')
      return { sql: placeholders, values }
    },
  }
}

/**
 * Rewrite positional `?` placeholders to `$1, $2, ...` when running against
 * PostgreSQL, skipping `?` inside single-quoted SQL string literals.
 */
export function rewritePlaceholders(sql: string, isPostgres: boolean): string {
  if (!isPostgres)
    return sql

  let index = 0
  let inSingleQuote = false
  let out = ''

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!

    if (ch === '\'') {
      out += ch

      if (inSingleQuote && sql[i + 1] === '\'') {
        out += '\''
        i++
      }
      else {
        inSingleQuote = !inSingleQuote
      }
      continue
    }

    if (ch === '?' && !inSingleQuote) {
      out += `$${++index}`
      continue
    }

    out += ch
  }

  return out
}

/** Coerce a database row boolean across Postgres (`true`/`'t'`), MySQL/SQLite (`1`/`'1'`), and falsey values (`false`/`'f'`/`0`/`'0'`). */
export function rowBool(value: unknown): boolean {
  return value === true || value === 't' || value === 1 || value === '1'
}

/** Coerce a database row column to a string, defaulting null/undefined to `''`. */
export function rowText(value: unknown): string {
  return value === null || value === undefined ? '' : String(value)
}

/** Coerce a database row column to a finite number, defaulting invalid/null values to `0`. */
export function rowNum(value: unknown): number {
  const n = Number(value ?? 0)
  return Number.isFinite(n) ? n : 0
}

/**
 * Normalize a SQL timestamp or Date value from Postgres, MySQL, or SQLite into
 * a canonical UTC ISO-8601 string (`YYYY-MM-DDTHH:mm:ss.sssZ`), or `null` when
 * empty or unparseable.
 */
export function toSqlIso(value: unknown, options: { allowDateOnly?: boolean } = {}): string | null {
  if (value === null || value === undefined || value === '')
    return null

  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? value.toISOString() : null
  }

  const raw = String(value).trim()
  if (!raw)
    return null

  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    if (!options.allowDateOnly) return null

    const d = new Date(`${raw}T00:00:00.000Z`)
    return Number.isFinite(d.getTime()) ? d.toISOString() : null
  }

  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(raw) && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)
    ? `${raw.replace(' ', 'T')}Z`
    : raw
  const ms = Date.parse(normalized)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

/** Convert a SQL timestamp or Date value to UTC epoch milliseconds, or `null`. */
export function toSqlEpochMs(value: unknown, options: { allowDateOnly?: boolean } = {}): number | null {
  const iso = toSqlIso(value, options)
  return iso ? Date.parse(iso) : null
}
