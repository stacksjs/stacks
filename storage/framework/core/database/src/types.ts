/**
 * Database types - Compatibility layer
 *
 * These types provide backwards compatibility with code that
 * previously used Kysely types. They work with bun-query-builder's
 * native type system.
 */

/**
 * Marks a column as auto-generated (e.g., auto-increment primary keys).
 * When inserting, this field is optional. When selecting, it's required.
 */
export type Generated<T> = T

/**
 * Marks a column as always generated (computed columns).
 * This field cannot be inserted or updated directly.
 */
export type GeneratedAlways<T> = T

/**
 * Utility type for insert operations.
 * Makes Generated fields optional, keeps required fields required.
 */
export type Insertable<T> = {
  [K in keyof T]?: T[K]
}

/**
 * Utility type for select operations.
 * All fields are as defined in the table type.
 */
export type Selectable<T> = T

/**
 * Utility type for update operations.
 * All fields are optional since you may update only some fields.
 */
export type Updateable<T> = Partial<T>

/**
 * Type for raw SQL expressions.
 * Used when building dynamic SQL queries.
 */
export interface RawBuilder<T = unknown> {
  /** The raw SQL string */
  readonly sql: string
  /** Parameters for the SQL query */
  readonly parameters?: unknown[]
  /** Phantom type for the result */
  readonly __result?: T
}

/**
 * SQL template tag type.
 * Used for tagged template literals that produce SQL.
 */
export interface Sql<TAlias extends string | undefined = string | undefined> {
  /** The SQL string */
  readonly sql: string
  /** Parameters for the SQL query */
  readonly parameters: unknown[]
  /** Literal alias attached via `.as(...)`, when present. */
  readonly __alias?: TAlias
  /**
   * Alias the fragment for use in a SELECT projection. Returns a new
   * fragment rendering as `<sql> AS <alias>`.
   *
   * The alias is interpolated as text - fragments flow through the
   * query builder's select pipeline as verbatim `.sql` text, never as
   * parameters - so it must be a plain SQL identifier. Anything else
   * throws instead of risking SQL injection.
   */
  as: <A extends string>(alias: A) => Sql<A>
  /**
   * Render the fragment as its SQL text. Lets join-based builder APIs
   * (`groupBy`, `orderBy`) consume fragments via `String(fragment)`.
   */
  toString: () => string
}

/**
 * Identifier shapes we are willing to interpolate into SQL text.
 * Aliases and aggregate columns go in as TEXT (the fragment pipeline
 * renders `.sql` verbatim), so anything outside a plain identifier is
 * rejected rather than escaped. Mirrors the defense-in-depth posture of
 * `@stacksjs/query-builder`'s `assertSafeIdentifier` (#1858).
 */
const SAFE_ALIAS = /^[A-Z_][A-Z0-9_]*$/i
const SAFE_COLUMN = /^[A-Z_][A-Z0-9_]*(\.[A-Z_][A-Z0-9_]*)?$/i

function assertSqlTextIdentifier(value: string, kind: 'alias' | 'column'): void {
  const safe = kind === 'column' ? SAFE_COLUMN : SAFE_ALIAS
  if (!safe.test(value))
    throw new TypeError(`[database] refusing to interpolate unsafe ${kind} ${JSON.stringify(value)} into SQL text - expected a plain identifier (letters, digits, underscores)`)
}

// Never recognize request data as executable SQL based on a "sql" or
// "raw" property. Only the tag and its explicit helpers mint fragments.
const fragments = new WeakSet<object>()
const markers = new WeakSet<object>()

export function isSqlFragment(value: unknown): value is Sql {
  return typeof value === 'object' && value !== null && fragments.has(value)
}

// Expression builders also supply ColumnRef objects with a callable alias
// method. A JSON record with a raw key alone is always a binding.
function isSqlMarker(value: unknown): value is { raw: string } {
  return typeof value === 'object' && value !== null && (markers.has(value)
    || ('raw' in value && typeof value.raw === 'string' && 'as' in value && typeof value.as === 'function'))
}

function marker(raw: string): { raw: string } {
  const value = { raw }
  markers.add(value)
  return value
}

function createSqlFragment<TAlias extends string | undefined = undefined>(text: string, parameters: unknown[]): Sql<TAlias> {
  const fragment: Sql<TAlias> = {
    sql: text,
    parameters,
    as<A extends string>(alias: A): Sql<A> {
      assertSqlTextIdentifier(alias, 'alias')
      return createSqlFragment<A>(`${text} AS ${alias}`, parameters)
    },
    toString(): string {
      return text
    },
  }
  fragments.add(fragment)
  return fragment
}

/**
 * SQL template tag function with raw, column-reference, and literal helpers.
 */
export interface SqlTagFunction {
  (strings: TemplateStringsArray, ...values: unknown[]): Sql<undefined>
  /** Bound values for IN (...) or NOT IN (...). An empty list is an empty subquery. */
  list: (values: readonly unknown[]) => Sql<undefined>
  /** Combine tagged fragments and bindings in order, separated by a comma by default. */
  join: (parts: readonly Sql[], separator?: Sql) => Sql<undefined>
  /**
   * Creates a raw SQL expression that won't be parameterized.
   * Use with caution - only for trusted input!
   *
   * @example
   * ```ts
   * sql`SELECT * FROM users ORDER BY ${sql.raw('created_at DESC')}`
   * ```
   */
  raw: (value: string) => { raw: string }
  /**
   * Reference another column in the query.
   *
   * @example
   * ```ts
   * sql`SELECT * FROM users WHERE updated_at > ${sql.ref('created_at')}`
   * ```
   */
  ref: (column: string) => { raw: string }
  /**
   * Inline a JS value into a `sql` fragment as a SQL literal (numbers and
   * booleans bare, everything else single-quoted with standard `''`
   * escaping). Returns the raw marker the template splices in as text.
   *
   * Use ONLY where the query pipeline cannot bind parameters - raw WHERE
   * fragments on the select builder render their `.sql` text verbatim and
   * drop `parameters`, so bound placeholders would arrive unbound.
   * Everywhere a bound parameter is supported, prefer it.
   *
   * @example
   * ```ts
   * db.selectFrom('gift_cards')
   *   .whereRaw(sql`(expiry_date >= ${sql.literal(now)} OR expiry_date IS NULL)`)
   * ```
   */
  literal: (value: unknown) => { raw: string }
}

/**
 * SQL template tag function.
 * Creates parameterized SQL queries from template literals.
 *
 * Every interpolated value becomes a literal `?`, whatever the connection is.
 * That is correct only because the query builder re-renders placeholders for
 * the dialect when it compiles the statement, so a fragment handed to `.set()`
 * comes out as `$1` on Postgres. `.whereRaw()` does not accept a fragment with
 * bound values at all: it throws and names `raw` or `where()` instead, because
 * that path renders text verbatim and would drop the parameters.
 *
 * Use `executeSql(fragment)` for a complete statement on the current connection.
 * **Do not read `.sql` and `.parameters` off one of these and run it through
 * `unsafe()`.** Nothing re-renders it on that path, so Postgres receives the
 * `?`, parses it as an operator, and fails at the following token - which is
 * why the whole Postgres auth suite once failed with
 * `syntax error at or near "LIMIT"` (stacksjs/stacks#2842). Build the string
 * with `sqlHelpers(getDatabaseDialect()).param(n)` and pass the values as an
 * array instead.
 *
 * @example
 * ```ts
 * // Safe: the builder compiles this for the connection's dialect.
 * query.whereRaw(sql`created_at > ${cutoff}`)
 *
 * // Broken on Postgres: `?` reaches the server verbatim.
 * const q = sql`SELECT * FROM users WHERE id = ${userId}`
 * await db.primary.unsafe(q.sql, q.parameters)
 * ```
 */
export const sql: SqlTagFunction = Object.assign(
  function sql(strings: TemplateStringsArray, ...values: unknown[]): Sql<undefined> {
    const sqlParts: string[] = []
    const parameters: unknown[] = []

    for (let i = 0; i < strings.length; i++) {
      sqlParts.push(strings[i] as string)

      if (i < values.length) {
        const value = values[i]

        if (isSqlFragment(value)) {
          sqlParts.push(value.sql)
          parameters.push(...value.parameters)
        }
        else if (isSqlMarker(value)) {
          sqlParts.push(value.raw)
        }
        else {
          sqlParts.push('?')
          parameters.push(value)
        }
      }
    }

    return createSqlFragment(sqlParts.join(''), parameters)
  },
  {
    list(values: readonly unknown[]): Sql<undefined> {
      const text = values.length ? Array.from(values, () => '?').join(', ') : 'SELECT NULL WHERE 1 = 0'
      return createSqlFragment(text, [...values])
    },
    join(parts: readonly Sql[], separator: Sql = createSqlFragment(', ', [])): Sql<undefined> {
      if (!isSqlFragment(separator) || !parts.every(isSqlFragment))
        throw new TypeError('sql.join requires tagged SQL fragments')

      const parameters: unknown[] = []
      const text = parts.map((part, i) => {
        if (i > 0)
          parameters.push(...separator.parameters)
        parameters.push(...part.parameters)
        return part.sql
      }).join(separator.sql)
      return createSqlFragment(text, parameters)
    },
    raw: marker,
    ref(column: string): { raw: string } {
      assertSqlTextIdentifier(column, 'column')
      return marker(column)
    },
    literal(value: unknown): { raw: string } {
      return marker(inlineSqlLiteral(value))
    },
  },
)

/**
 * Database type alias for backwards compatibility.
 * Resolves to the typed Stacks database instance.
 */
export type Database = typeof import('./utils').db

/**
 * Comparison operator accepted by {@link StacksExpressionBuilder.cmpr}
 * and friends. Mirrors the standard SQL operators the underlying
 * Kysely-style builder supports.
 */
export type ExpressionOperator =
  | '=' | '!=' | '<>' | '<' | '<=' | '>' | '>='
  | 'in' | 'not in' | 'is' | 'is not'
  | 'like' | 'not like' | 'ilike' | 'not ilike'

/**
 * Reference to a column for use inside an expression. Returned by
 * {@link StacksExpressionBuilder.ref} and accepted everywhere a value
 * or column is expected (e.g. inside `sql\`\${ref} > 0\`\`).
 *
 * The shape matches `sql.ref()`'s return so a raw fragment from either
 * source is interoperable.
 */
export interface ColumnRef {
  readonly raw: string
  as: (alias: string) => ColumnRef
}

/**
 * Fluent aggregate-function builder accessible via
 * `eb.fn.count(...)`, `eb.fn.sum(...)`, etc. The chained `.as(name)`
 * names the resulting column in the projection; `.filterWhere(...)`
 * scopes the aggregate to a sub-population, rendered as
 * `COUNT(CASE WHEN status = 'success' THEN id END)`.
 *
 * The `sql` text is part of the contract: bun-query-builder's select
 * pipeline renders fragments from their `.sql` property, so every
 * chain step returns a fresh expression with the fully rendered text.
 */
export interface AggregateExpression<
  TAlias extends string | undefined = string | undefined,
  TValue = unknown,
> {
  /** The rendered SQL text, e.g. `COUNT(CASE WHEN status = 1 THEN id END) AS count`. */
  readonly sql: string
  /** Literal alias attached via `.as(...)`, when present. */
  readonly __alias?: TAlias
  /** Phantom result value type for zero-codegen `select(...)` inference. */
  readonly __value?: TValue
  as: <A extends string>(alias: A) => AggregateExpression<A, TValue>
  filterWhere: (column: string, op: ExpressionOperator, value: unknown) => AggregateExpression<TAlias, TValue>
}

/**
 * Aggregate-function accessor exposed on the expression builder.
 *
 * Covers the call sites in commerce today (`count`, `sum`, `avg`,
 * `min`, `max`). Other Kysely-side aggregates (`countAll`,
 * `coalesce`, etc.) can be added here as call sites surface; we
 * deliberately don't widen to "everything Kysely exposes" because
 * that surface keeps growing and an `any`-typed escape hatch always
 * exists (`eb.fn).newThing(...)`) if a one-off bypass is
 * genuinely needed.
 */
export interface ExpressionFunctions {
  countAll: () => AggregateExpression<undefined, number | string>
  count: (column: string) => AggregateExpression<undefined, number | string>
  sum: (column: string) => AggregateExpression<undefined, number | string | null>
  avg: (column: string) => AggregateExpression<undefined, number | string | null>
  min: (column: string) => AggregateExpression<undefined, unknown>
  max: (column: string) => AggregateExpression<undefined, unknown>
}

/**
 * Operators allowed inside `filterWhere`. The rendered text is
 * interpolated verbatim into the fragment, so the operator is validated
 * against this allowlist rather than escaped (#1858). Array semantics
 * (`in` / `not in`) are intentionally excluded: values are inlined as
 * single literals, which cannot express an IN-list.
 */
const SAFE_FILTER_OPERATORS = new Set([
  '=', '!=', '<>', '<', '<=', '>', '>=',
  'like', 'not like', 'ilike', 'not ilike',
  'is', 'is not',
])

/**
 * Inline a JS value as a SQL literal. Fragments passed to `select()`
 * lose their `parameters` (the builder renders only their `.sql`
 * text), so filtered aggregates inline values instead - safely, with
 * strict typing and standard `''` quote escaping.
 */
function inlineSqlLiteral(value: unknown): string {
  if (value === null || value === undefined)
    return 'NULL'

  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      throw new TypeError(`[database] refusing to inline non-finite number into SQL: ${value}`)

    return String(value)
  }

  if (typeof value === 'boolean')
    return value ? '1' : '0'
  if (typeof value === 'bigint')
    return value.toString()

  const text = String(value)
  // A backslash cannot be inlined portably. MySQL's default mode reads it as
  // an escape, so `\'` closed the literal and the rest of the string ran as
  // SQL; PostgreSQL and SQLite read it as itself, so doubling it would change
  // the value there. This does not know the dialect it will run on, so a
  // string carrying one is refused and goes to a bound parameter instead
  // (stacksjs/stacks#3157).
  if (text.includes('\\'))
    throw new TypeError('[database] refusing to inline a string containing a backslash into SQL: MySQL reads it as an escape. Bind it instead: db.unsafe(sql, params) with sqlHelpers().param(n)')

  return `'${text.replace(/'/g, "''")}'`
}

/**
 * A filtered aggregate is a CASE inside the aggregate, not `FILTER (WHERE …)`.
 * MySQL has no FILTER clause, so every filtered count was a syntax error
 * there (stacksjs/stacks#3182). Both forms answer the same everywhere: an
 * aggregate skips NULL, and the CASE is NULL exactly on the rows FILTER
 * would have left out. Conditions from repeated `filterWhere` calls are ANDed.
 */
function createAggregateExpression<
  TAlias extends string | undefined = undefined,
  TValue = unknown,
>(name: string, column: string | undefined, conditions: readonly string[], alias?: TAlias): AggregateExpression<TAlias, TValue> {
  const argument = conditions.length === 0
    ? column ?? '*'
    : `CASE WHEN ${conditions.join(' AND ')} THEN ${column ?? 1} END`
  return {
    sql: `${name}(${argument})${alias === undefined ? '' : ` AS ${alias}`}`,
    as<A extends string>(next: A): AggregateExpression<A, TValue> {
      assertSqlTextIdentifier(next, 'alias')
      return createAggregateExpression<A, TValue>(name, column, conditions, next)
    },
    filterWhere(filterColumn: string, op: ExpressionOperator | string, value: unknown): AggregateExpression<TAlias, TValue> {
      assertSqlTextIdentifier(filterColumn, 'column')
      if (!SAFE_FILTER_OPERATORS.has(op.toLowerCase()))
        throw new TypeError(`[database] refusing unsafe aggregate filter operator ${JSON.stringify(op)} - allowed: ${[...SAFE_FILTER_OPERATORS].join(', ')}`)

      return createAggregateExpression<TAlias, TValue>(name, column, [...conditions, `${filterColumn} ${op} ${inlineSqlLiteral(value)}`], alias)
    },
  }
}

function aggregate<TValue = unknown>(name: string, column?: string): AggregateExpression<undefined, TValue> {
  if (column !== undefined)
    assertSqlTextIdentifier(column, 'column')
  return createAggregateExpression<undefined, TValue>(name, column, [])
}

/**
 * Runtime implementation behind `db.fn`. bun-query-builder has no
 * top-level `fn` accessor (its select pipeline consumes plain SQL
 * fragments), so the `db` proxy serves this object directly. Every
 * aggregate renders to a fragment whose `.sql` text the select /
 * groupBy machinery picks up verbatim, e.g.:
 *
 * ```ts
 * db.selectFrom('query_logs')
 *   .select(db.fn.count('id').as('count'))
 *   .execute()
 * // SELECT COUNT(id) AS count FROM query_logs
 * ```
 */
export const aggregateFunctions: ExpressionFunctions = {
  countAll: () => aggregate<number | string>('COUNT'),
  count: column => aggregate<number | string>('COUNT', column),
  sum: column => aggregate<number | string | null>('SUM', column),
  avg: column => aggregate<number | string | null>('AVG', column),
  min: column => aggregate<unknown>('MIN', column),
  max: column => aggregate<unknown>('MAX', column),
}

/**
 * Minimal typed expression-builder surface for sub-query / inline-
 * expression callbacks (stacksjs/stacks#1892, T-2 from #1875).
 *
 * Background: the framework's commerce module passed `(eb: any) => …`
 * to `.where()` / `.select()` callbacks across 80+ sites. The `any`
 * escape meant typos like `eb.compare(...)` (no such method — it's
 * `cmpr`) only surfaced at runtime, and any later rename in
 * bun-query-builder couldn't break here at type-check time.
 *
 * This interface declares the methods commerce actually uses today —
 * `or`, `cmpr`, `ref`, `raw`, plus the `fn` aggregate accessor. It
 * intentionally does NOT claim to be the full Kysely
 * `ExpressionBuilder<DB, TB>` type:
 *
 *   - Stacks's `Database` is still typed as `any` (no generated
 *     schema map yet) so the table-aware narrowing Kysely offers
 *     can't be expressed here yet.
 *   - bun-query-builder doesn't currently re-export its internal
 *     `ExpressionBuilder` type, so we can't alias to the canonical
 *     shape upstream.
 *
 * When either of those changes upstream, swap this interface's
 * implementation in one place rather than re-typing every call site.
 */
export interface StacksExpressionBuilder {
  (left: unknown, op: ExpressionOperator | string, right: unknown): unknown
  /** Logical OR over a list of sub-expressions. */
  or: (expressions: ReadonlyArray<unknown>) => unknown
  /** Logical AND over a list of sub-expressions. */
  and?: (expressions: ReadonlyArray<unknown>) => unknown
  /**
   * Compare a column / expression against a value or another column
   * with the given operator. Returns an opaque expression value the
   * outer query can consume.
   */
  cmpr: (left: unknown, op: ExpressionOperator, right: unknown) => unknown
  /** Reference a column by name. Returns a {@link ColumnRef}. */
  ref: (column: string) => ColumnRef
  /** Raw SQL fragment. Use sparingly — bypasses parameterization. */
  raw: (value: string) => ColumnRef
  /** Aggregate-function accessor (`eb.fn.count('id')`). */
  fn: ExpressionFunctions
  /** Allow optional uncovered methods without forcing every call site to cast. */
  readonly [extra: string]: unknown
}
