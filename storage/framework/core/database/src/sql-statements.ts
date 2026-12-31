// Kept in its own module, free of configuration, so the migration helpers that
// only need to read SQL can import it without evaluating `migrations.ts`, which
// captures the database settings at import time.

/**
 * Split a migration file into its statements.
 *
 * Comments come out FIRST, before the split on `;`. Splitting first and then
 * dropping the chunks that begin with `--` looks equivalent and is not: a
 * file that opens with a comment header — which every hand-written migration
 * in this repo does — glues that header to its first statement, so the chunk
 * begins with `--` and the statement disappears with the comment. Everything
 * downstream then reasons about a file it has only partly read, and the
 * ADD COLUMN reconciliation below would happily record a file as fully
 * applied while its first column had never been created.
 */
const DOLLAR_TAG_STICKY = /\$(?:[A-Za-z_]\w*)?\$/y

export interface SqlStatementsOptions {
  /** SQL dialect. Backslash escapes in single-quoted strings are only enabled for MySQL/Vitess (or Postgres `E'...'` strings). */
  dialect?: string
}

export function sqlStatementsOf(content: string, options?: SqlStatementsOptions): string[] {
  const statements: string[] = []
  let current = ''
  let quote: 'single' | 'double' | 'backtick' | null = null
  let singleQuoteAllowsBackslash = false
  let dollarTag: string | null = null
  const isMysql = options?.dialect === 'mysql' || options?.dialect === 'vitess'

  for (let i = 0; i < content.length; i++) {
    const char = content[i]!

    // Inside a dollar-quoted body ($$ … $$ or $tag$ … $tag$) nothing is
    // punctuation: a `;` there belongs to the body. Without this a `DO $$ …
    // END $$;` block - which is the only way to write an idempotent
    // CREATE TYPE - is torn into fragments that are not valid SQL on their own.
    if (dollarTag) {
      current += char

      if (char === '$' && content.startsWith(dollarTag, i)) {
        current += content.slice(i + 1, i + dollarTag.length)
        i += dollarTag.length - 1
        dollarTag = null
      }
      continue
    }

    if (quote) {
      if (quote === 'single' && singleQuoteAllowsBackslash && char === '\\' && i + 1 < content.length) {
        current += char + content[i + 1]!
        i += 1
        continue
      }

      current += char

      if (
        (quote === 'single' && char === '\'')
        || (quote === 'double' && char === '"')
        || (quote === 'backtick' && char === '`')
      ) {
        if (content[i + 1] === char) {
          current += content[i + 1]!
          i += 1
          continue
        }

        quote = null
        singleQuoteAllowsBackslash = false
      }
      continue
    }

    // A comment runs to the end of the line, but only outside a string: a `--`
    // inside a default value is data.
    if (char === '-' && content[i + 1] === '-') {
      const newline = content.indexOf('\n', i)
      if (newline === -1)
        break

      i = newline - 1
      continue
    }

    // Block comments /* ... */ outside strings.
    if (char === '/' && content[i + 1] === '*') {
      const end = content.indexOf('*/', i + 2)
      if (end === -1)
        break

      i = end + 1
      continue
    }

    if (char === '$') {
      DOLLAR_TAG_STICKY.lastIndex = i
      const dollar = DOLLAR_TAG_STICKY.exec(content)

      if (dollar) {
        dollarTag = dollar[0]
        current += dollarTag
        i += dollarTag.length - 1
        continue
      }
    }

    if (char === '\'') {
      quote = 'single'
      // Standard SQL (SQLite, PostgreSQL with standard_conforming_strings=on) treats `\` literally
      // inside `'...'` unless explicitly prefixed with `E'...'` / `e'...'` or running on MySQL.
      const prev = i > 0 ? content[i - 1] : ''
      const beforePrev = i > 1 ? content[i - 2] : ''
      const isPgEscapeString = (prev === 'E' || prev === 'e') && !/[\w$]/.test(beforePrev ?? '')
      singleQuoteAllowsBackslash = isMysql || isPgEscapeString
      current += char
      continue
    }

    if (char === '"') {
      quote = 'double'
      current += char
      continue
    }

    if (char === '`') {
      quote = 'backtick'
      current += char
      continue
    }

    if (char === ';') {
      const trimmed = current.trim()
      if (trimmed.length > 0)
        statements.push(trimmed)
      current = ''
      continue
    }

    current += char
  }

  const trailing = current.trim()
  if (trailing.length > 0)
    statements.push(trailing)

  return statements
}

/**
 * An optionally schema-qualified, optionally quoted identifier, capturing the
 * name itself. `$` is legal in a Postgres identifier after the first
 * character, and a generated enum type can carry one.
 */
export const SQL_IDENTIFIER: string = String.raw`(?:["'\`[]?[\w$]+["'\`\]]?\.)?["'\`[]?([\w$]+)["'\`\]]?`

/**
 * The enum types a set of statements creates, lowercased.
 *
 * Unanchored on purpose. The generator wraps the create in a guard, so the
 * statement begins with `DO $stacks$ BEGIN` and the `CREATE TYPE` is in the
 * middle of it:
 *
 * ```sql
 * DO $stacks$ BEGIN CREATE TYPE "teams_status_type" AS ENUM ('active');
 *   EXCEPTION WHEN duplicate_object THEN null; END $stacks$;
 * ```
 *
 * A pattern anchored at the start of the statement sees nothing there, which
 * is how the migration ledger came to treat a regenerated types file as
 * having no verifiable effects: unclassifiable, so neither recorded as already
 * applied nor reported as pending (stacksjs/stacks#2900).
 */
const CREATE_TYPE_ENUM_RE = new RegExp(String.raw`\bCREATE\s+TYPE\s+${SQL_IDENTIFIER}\s+AS\s+ENUM\b`, 'gi')

export function enumTypesCreatedBy(statements: readonly string[]): Set<string> {
  const types = new Set<string>()

  for (const statement of statements) {
    CREATE_TYPE_ENUM_RE.lastIndex = 0

    for (const match of statement.matchAll(CREATE_TYPE_ENUM_RE)) {
      if (match[1])
        types.add(match[1].toLowerCase())
    }
  }

  return types
}

/**
 * The statements inside a `DO $tag$ BEGIN ... EXCEPTION ... END $tag$` guard,
 * or undefined when the statement is not one.
 *
 * The guard is how both the generator and a hand-written Postgres migration
 * make a `CREATE TYPE` or a `CREATE INDEX` idempotent, and the statements that
 * matter are inside it. Anything reading a corpus has to look in there, or a
 * pattern anchored at the start of a statement sees only `DO $tag$ BEGIN`.
 *
 * Requires the body to open with `BEGIN`, so a block with a `DECLARE` section
 * is left whole: that shape has never been generated, and treating an
 * unrecognised block as one opaque statement is the safe direction.
 */
export function guardedBlockStatements(statement: string): string[] | undefined {
  const block = /^\s*DO\s+\$(\w*)\$([\s\S]*)\$\1\$\s*;?\s*$/i.exec(statement)
  if (!block)
    return undefined

  const body = /^\s*BEGIN\b([\s\S]*?)(?:\bEXCEPTION\b[\s\S]*)?\bEND\s*;?\s*$/i.exec(block[2] ?? '')
  return body ? sqlStatementsOf(body[1] ?? '') : undefined
}
