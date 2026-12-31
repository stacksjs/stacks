/**
 * Pure SQL migration statement classifiers, feature-gate filters, and
 * PostgreSQL idempotency / enum-guard transformers.
 *
 * Extracted from `migrations.ts`.
 */

import type { MigrationOperation } from '@stacksjs/query-builder'
import { AUTH_TABLES } from './auth-tables'
import { sqlStatementsOf } from './sql-statements'
import { WEBHOOK_TABLES } from './webhook-tables'

const DROP_TABLE_RE = /^\s*DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?["'`]?(\w+)["'`]?/i

/**
 * Tables the framework creates at runtime rather than through a migration:
 * the auth tables ({@link AUTH_TABLES}) and the outbound webhook tables
 * ({@link WEBHOOK_TABLES}).
 */
export const RUNTIME_OWNED_TABLES: readonly string[] = [...AUTH_TABLES, ...WEBHOOK_TABLES]

/**
 * {@link RUNTIME_OWNED_TABLES} without the ones this app's own models own
 * (`appOwnedAuthTables()` in `auth-tables.ts`). An app's `api_keys` model is
 * the only description of that table, so its generated DDL is kept.
 */
export function runtimeOwnedTables(appOwned: Iterable<string> = []): string[] {
  const owned = new Set([...appOwned].map(table => table.toLowerCase()))
  return RUNTIME_OWNED_TABLES.filter(table => !owned.has(table))
}

function afterCommonTableExpressions(statement: string): string {
  if (!/^\s*WITH\b/i.test(statement))
    return statement

  let depth = 0

  for (let index = 0; index < statement.length; index++) {
    const char = statement[index]

    if (char === '(') {
      depth++
      continue
    }

    if (char !== ')')
      continue

    depth--
    if (depth !== 0)
      continue

    const rest = statement.slice(index + 1)
    if (/^\s*,/.test(rest))
      continue

    return rest
  }

  return statement
}

/**
 * The table a statement acts on, or null when it acts on none we can name.
 */
export function statementTable(statement: string): string | null {
  const body = afterCommonTableExpressions(statement)
  const patterns = [
    /^\s*ALTER\s+TABLE\s+["`]?([a-z0-9_]+)["`]?/i,
    /^\s*CREATE\s+(?:(?:TEMP|TEMPORARY)\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?([a-z0-9_]+)["`]?/i,
    /^\s*DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?["`]?([a-z0-9_]+)["`]?/i,
    /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?[a-z0-9_]+["`]?\s+ON\s+["`]?([a-z0-9_]+)["`]?/i,
    /^\s*UPDATE\s+["`]?([a-z0-9_]+)["`]?/i,
    /^\s*INSERT\s+(?:OR\s+\w+\s+)?INTO\s+["`]?([a-z0-9_]+)["`]?/i,
    /^\s*DELETE\s+FROM\s+["`]?([a-z0-9_]+)["`]?/i,
  ]

  for (const pattern of patterns) {
    const match = pattern.exec(body)
    if (match)
      return match[1]!.toLowerCase()
  }

  return null
}

/**
 * Whether a statement names a table anywhere, not just as its target.
 */
export function statementReferencesTable(statement: string, table: string): boolean {
  const escaped = table.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`\\b(?:FROM|JOIN|UPDATE|INTO)\\s+["\`\\[]?${escaped}["\`\\]]?\\b`, 'i').test(statement)
}

/**
 * The table a SQLite rebuild is rebuilding, for either end of the dance.
 */
export function rebuiltTable(statement: string): string | null {
  const rename = /^\s*ALTER\s+TABLE\s+["`]?([a-z0-9_]+)["`]?\s+RENAME\s+TO\s+["`]?([a-z0-9_]+)["`]?/i.exec(statement)
  if (rename?.[2])
    return rename[2].toLowerCase()

  const table = statementTable(statement)
  if (table?.startsWith('_qb_tmp_'))
    return table.slice('_qb_tmp_'.length)

  return null
}

/**
 * The tables a generated statement acts on. A SQLite rebuild arrives as one
 * string of several statements; each resolves to the table being rebuilt.
 */
export function generatedStatementTables(statement: string): string[] {
  return statement
    .split(';')
    .map(part => part.trim())
    .filter(Boolean)
    .flatMap((part) => {
      const table = rebuiltTable(part) ?? statementTable(part)
      const index = /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?\w+["`]?\s+ON\s+["`]?(\w+)["`]?/i.exec(part)?.[1]
      const dropped = DROP_TABLE_RE.exec(part)?.[1]
      return [table, index, dropped].filter((name): name is string => Boolean(name)).map(name => name.toLowerCase())
    })
}

/**
 * Leave out generated DDL for tables the framework creates at runtime rather
 * than through a migration — see {@link RUNTIME_OWNED_TABLES}.
 */
export function withoutRuntimeOwnedTableSql(
  statements: string[],
  owned: readonly string[] = RUNTIME_OWNED_TABLES,
): { statements: string[], removed: string[] } {
  const ownedSet = new Set(owned.map(table => table.toLowerCase()))
  const removed: string[] = []
  const kept = statements.filter((statement) => {
    if (!generatedStatementTables(statement).some(table => ownedSet.has(table)))
      return true

    removed.push(statement)
    return false
  })
  return { statements: kept, removed }
}

/**
 * Drop the generated `DROP TABLE`s for tables that are simply out of the
 * generator's scope, rather than deleted.
 */
export function withoutProtectedTableDropSql(
  statements: string[],
  protectedTables: readonly string[],
  operations: readonly MigrationOperation[],
): { statements: string[], removed: string[] } {
  if (protectedTables.length === 0)
    return { statements, removed: [] }

  const excluded = new Set(protectedTables.map(table => table.toLowerCase()))
  const normalize = (sql: string): string => sql.replace(/\s+/g, ' ').trim().replace(/;$/, '')
  const dropped = new Set(
    operations
      .filter(op => op.kind === 'drop_table' && excluded.has(op.table.toLowerCase()))
      .filter(op => Boolean(op.sql))
      .map(op => normalize(op.sql)),
  )

  const removed: string[] = []
  const kept = statements.filter((statement) => {
    if (dropped.has(normalize(statement))) {
      removed.push(statement)
      return false
    }

    const match = statement.match(DROP_TABLE_RE)

    if (match?.[1] && excluded.has(match[1].toLowerCase())) {
      removed.push(statement)
      return false
    }

    return true
  })

  return { statements: kept, removed }
}

/**
 * Put a `DROP DEFAULT` in front of every `ALTER COLUMN … TYPE …`.
 */
export function orderPostgresColumnTypeChanges(sql: string): string {
  const lines = sql.split('\n')
  const output: string[] = []

  for (const line of lines) {
    const match = /^(\s*)ALTER\s+TABLE\s+("?[\w.]+"?)\s+ALTER\s+COLUMN\s+("?[\w]+"?)\s+TYPE\s/i.exec(line)

    if (match) {
      const [, indent, table, column] = match
      const drop = `${indent}ALTER TABLE ${table} ALTER COLUMN ${column} DROP DEFAULT;`
      const previous = output.length > 0 ? output[output.length - 1]!.trim() : ''
      if (previous !== drop.trim())
        output.push(drop)
    }

    output.push(line)
  }

  return output.join('\n')
}

function enumMembers(list: string): string[] {
  return [...list.matchAll(/'(?:[^']|'')*'/g)].map(match => match[0])
}

function wrapPostgresEnumTypes(sql: string): string {
  return sql.replace(
    /CREATE\s+TYPE\s+("?[\w.]+"?)\s+AS\s+ENUM\s*\(([^)]*)\)/gi,
    (match, name: string, members: string, offset: number, whole: string) => {
      if (/\bBEGIN\s*$/i.test(whole.slice(Math.max(0, offset - 40), offset)))
        return match

      return `DO $stacks$ BEGIN CREATE TYPE ${name} AS ENUM (${members}); `
        + 'EXCEPTION WHEN duplicate_object THEN null; END $stacks$'
    },
  )
}

function assertPostgresEnumMembers(sql: string): string {
  return sql.replace(/DO \$stacks\$[\s\S]*?END \$stacks\$;?/g, (block) => {
    const created = /CREATE\s+TYPE\s+("?[\w.]+"?)\s+AS\s+ENUM\s*\(([^)]*)\)/i.exec(block)
    if (!created)
      return block

    const [, name, members] = created
    const missing = enumMembers(members!)
      .map(member => `ALTER TYPE ${name} ADD VALUE IF NOT EXISTS ${member};`)
      .filter(statement => !sql.includes(statement))

    if (missing.length === 0)
      return block

    const terminated = block.endsWith(';') ? block : `${block};`

    return `${terminated}\n${missing.join('\n')}`
  })
}

export function guardPostgresEnumTypes(sql: string): string {
  return assertPostgresEnumMembers(wrapPostgresEnumTypes(sql))
}

/**
 * Drop the statements that act on a table a disabled feature owns.
 */
export function withoutGatedStatements(sql: string, gated: ReadonlySet<string>): string {
  if (gated.size === 0)
    return sql

  const statements = sqlStatementsOf(sql)
  const excluded = new Set(gated)
  const temporary = new Set(statements
    .filter(statement => /^\s*CREATE\s+(?:TEMP|TEMPORARY)\s+TABLE\b/i.test(statement))
    .map(statement => statementTable(statement))
    .filter((table): table is string => table !== null))
  let changed = true

  while (changed) {
    changed = false

    for (const statement of statements) {
      const table = statementTable(statement)
      if (!table || !temporary.has(table) || excluded.has(table)) continue

      if ([...excluded].some(source => statementReferencesTable(statement, source))) {
        excluded.add(table)
        changed = true
      }
    }
  }

  const kept = statements.filter((statement) => {
    const table = rebuiltTable(statement) ?? statementTable(statement)
    if (table && excluded.has(table))
      return false

    for (const candidate of excluded) {
      if (statementReferencesTable(statement, candidate))
        return false
    }

    return true
  })

  if (kept.length === statements.length)
    return sql

  return kept.length === 0 ? '' : `${kept.join(';\n')};\n`
}

/**
 * Rewrite Postgres ALTER migration statements into idempotent form.
 */
export function idempotentSql(sql: string): string {
  const header = /^(?:[^\S\n]*--[^\n]*\n)+/.exec(sql)?.[0] ?? ''
  const stmts = sqlStatementsOf(sql.slice(header.length))
  if (stmts.length === 0)
    return sql

  const out: string[] = []

  for (const raw of stmts) {
    const stmt = raw
      .replace(/\bADD\s+COLUMN\s+(?!IF\s+NOT\s+EXISTS\b)/gi, 'ADD COLUMN IF NOT EXISTS ')
      .replace(/\bDROP\s+COLUMN\s+(?!IF\s+EXISTS\b)/gi, 'DROP COLUMN IF EXISTS ')
    const m = /^ALTER\s+TABLE\s+("?\w+"?)\s+ADD\s+CONSTRAINT\s+("?\w+"?)/i.exec(stmt)

    if (m) {
      const drops = [`ALTER TABLE ${m[1]} DROP CONSTRAINT IF EXISTS ${m[2]}`]
      const fk = /\bFOREIGN\s+KEY\s*\(\s*"?(\w+)"?\s*\)/i.exec(stmt)

      if (fk) {
        const table = m[1]!.replace(/"/g, '')
        drops.push(`ALTER TABLE ${m[1]} DROP CONSTRAINT IF EXISTS "${table}_${fk[1]}_fkey"`)
      }

      const already = new Set<string>()

      for (let i = out.length - 1; i >= 0; i--) {
        const previous = out[i]!
        if (!/^ALTER\s+TABLE\s+"?\w+"?\s+DROP\s+CONSTRAINT\b/i.test(previous))
          break

        already.add(previous.toUpperCase())
      }

      for (const drop of drops) {
        if (!already.has(drop.toUpperCase()))
          out.push(drop)
      }
    }

    out.push(stmt)
  }

  return `${header}${out.join(';\n')};\n`
}

/**
 * Normalize a Postgres migration file: idempotent ALTERs, guarded enum types
 * with asserted members, and ordered column type changes.
 */
export function normalizePostgresMigrationSql(sql: string): string {
  const touchable = /\bADD\s+(?:COLUMN|CONSTRAINT)\b/i.test(sql)
    || /\bDROP\s+COLUMN\b/i.test(sql)
    || /\bCREATE\s+TYPE\b/i.test(sql)
    || /\bALTER\s+COLUMN\b[^\n]*\bTYPE\b/i.test(sql)
  if (!touchable)
    return sql

  return orderPostgresColumnTypeChanges(guardPostgresEnumTypes(idempotentSql(sql)))
}
