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
 * Strip SQL comments (`-- ...`, `/* ... *\/`) and single-quoted string literals
 * in a single left-to-right pass so comment markers inside string literals
 * cannot hide trailing destructive statements and string contents do not
 * false-positive.
 */
function stripCommentsAndStringLiterals(sql: string): string {
  let out = ''
  const len = sql.length
  let i = 0

  while (i < len) {
    const ch = sql[i]!
    const next = i + 1 < len ? sql[i + 1] : ''

    if (ch === '-' && next === '-') {
      out += ' '
      i += 2
      while (i < len && sql[i] !== '\n') i++
      continue
    }

    if (ch === '/' && next === '*') {
      out += ' '
      i += 2

      while (i < len) {
        if (sql[i] === '*' && i + 1 < len && sql[i + 1] === '/') {
          i += 2
          break
        }

        i++
      }
      continue
    }

    if (ch === '\'') {
      out += ' '
      i++

      while (i < len) {
        if (sql[i] === '\'' && i + 1 < len && sql[i + 1] === '\'') {
          i += 2
          continue
        }

        if (sql[i] === '\'') {
          i++
          break
        }

        i++
      }
      continue
    }

    out += ch
    i++
  }

  return out
}

/**
 * Detect whether a SQL string contains destructive DDL/DML statements
 * (`DROP TABLE`, `DROP COLUMN`, `DROP DATABASE`, `DROP SCHEMA`, `TRUNCATE`).
 */
export function isDestructiveSql(sql: string): boolean {
  if (!sql || typeof sql !== 'string') return false

  const stripped = stripCommentsAndStringLiterals(sql)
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
