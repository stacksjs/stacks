/**
 * Programmatic protection against destructive database commands.
 *
 * Mirrors Laravel's `DB::prohibitDestructiveCommands(app()->isProduction())`:
 * call once during application boot (e.g. in production) to refuse commands
 * such as `migrate:fresh`, `migrate:reset`, `db:wipe`, and destructive schema
 * drops (`DROP TABLE`, `DROP COLUMN`, `TRUNCATE`).
 */

const PROHIBITED_KEY = Symbol.for('stacks.database.destructiveCommandsProhibited')

function state(): { prohibited: boolean } {
  const host = globalThis as unknown as Record<symbol, { prohibited: boolean } | undefined>
  return host[PROHIBITED_KEY] ??= { prohibited: false }
}

export class DestructiveCommandProhibitedError extends Error {
  readonly command: string | undefined

  constructor(command?: string) {
    const label = command ? ` (${command})` : ''
    super(`[database] Destructive database commands are prohibited in this environment${label}. Call DB.prohibitDestructiveCommands(false) to re-enable.`)
    this.name = 'DestructiveCommandProhibitedError'
    this.command = command
  }
}

/**
 * Prohibit (or re-enable) destructive database commands across the process.
 *
 * @example
 * ```ts
 * import { DB } from '@stacksjs/database'
 *
 * DB.prohibitDestructiveCommands(app.isProduction())
 * ```
 */
export function prohibitDestructiveCommands(prohibit: boolean = true): void {
  state().prohibited = Boolean(prohibit)
}

/**
 * Whether destructive database commands are currently prohibited.
 */
export function isDestructiveCommandsProhibited(): boolean {
  return state().prohibited
}

/**
 * Throw `DestructiveCommandProhibitedError` when destructive commands are prohibited.
 */
export function assertDestructiveCommandAllowed(command?: string): void {
  if (isDestructiveCommandsProhibited())
    throw new DestructiveCommandProhibitedError(command)
}

const DESTRUCTIVE_SQL_PATTERN = /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA|COLUMN)|TRUNCATE\s+TABLE|TRUNCATE\s+[`"\w]+)/i

/**
 * Detect whether a SQL string contains destructive DDL/DML statements
 * (`DROP TABLE`, `DROP COLUMN`, `DROP DATABASE`, `DROP SCHEMA`, `TRUNCATE`).
 */
export function isDestructiveSql(sql: string): boolean {
  if (!sql || typeof sql !== 'string') return false
  // Strip single-line and block SQL comments before checking so comments like
  // "-- do not DROP TABLE" do not false-positive.
  const stripped = sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
  return DESTRUCTIVE_SQL_PATTERN.test(stripped)
}

/**
 * Assert that a migration SQL payload contains no destructive operations when
 * `prohibitDestructiveCommands(true)` is active.
 */
export function assertSafeMigrationSql(sql: string, command?: string): void {
  if (!isDestructiveCommandsProhibited()) return
  if (isDestructiveSql(sql))
    throw new DestructiveCommandProhibitedError(command ?? 'destructive schema drop')
}
