/**
 * Chainable Database Validation Rule Builders (`Rule.unique`, `Rule.exists`).
 *
 * Works seamlessly alongside `schema.*` rules in `validate()`,
 * `validateObjectWithContext()`, `objectWithContext().validateAsync()`,
 * and `FormRequest`.
 *
 * Supports an injectable database query runner (`Rule.useDatabaseRunner()`)
 * for deterministic unit testing and defaults to `@stacksjs/database/runtime`.
 */

import type { RowOf, TableName } from '@stacksjs/database'
import type { RequiredMarker, ValidationNames, ValidationResult, ValidationRule, Validator } from '@stacksjs/ts-validation'

/**
 * Column name narrowed to `TTable`'s columns when `TTable` is registered in
 * `ModelSchema`, `DatabaseSchema`, or `FrameworkSchema`, falling back to
 * `string` for unregistered/ad-hoc tables.
 */
export type DbRuleColumn<TTable extends TableName> =
  string extends keyof RowOf<TTable>
    ? string
    : keyof RowOf<TTable> & string

/** Column value type accepted by `Rule.where()` / `Rule.whereNot()`. */
export type DbRuleColumnValue<TTable extends TableName, TCol extends string> =
  string extends keyof RowOf<TTable>
    ? unknown
    : TCol extends keyof RowOf<TTable>
      ? (RowOf<TTable>[TCol] extends Date ? Date | string : RowOf<TTable>[TCol]) | null
      : unknown

export type DbRuleCondition =
  | { type: 'eq', column: string, value: unknown }
  | { type: 'neq', column: string, value: unknown }
  | { type: 'null', column: string }
  | { type: 'notNull', column: string }

export interface DbRuleQuerySpec {
  kind: 'unique' | 'exists'
  table: string
  column: string
  value: unknown
  ignore?: { id: unknown, idColumn: string }
  conditions: DbRuleCondition[]
}

export type DbRuleQueryRunner = (spec: DbRuleQuerySpec) => Promise<boolean>

export interface DbRuleQueryScope<TTable extends TableName = TableName> {
  where: <TCol extends DbRuleColumn<TTable>>(column: TCol, value: DbRuleColumnValue<TTable, TCol>) => DbRuleQueryScope<TTable>
  whereNot: <TCol extends DbRuleColumn<TTable>>(column: TCol, value: DbRuleColumnValue<TTable, TCol>) => DbRuleQueryScope<TTable>
  whereNull: (column: DbRuleColumn<TTable>) => DbRuleQueryScope<TTable>
  whereNotNull: (column: DbRuleColumn<TTable>) => DbRuleQueryScope<TTable>
  withoutTrashed: (deletedAtColumn?: DbRuleColumn<TTable>) => DbRuleQueryScope<TTable>
}

const SAFE_IDENTIFIER_RE = /^[A-Z_][A-Z0-9_]*$/i
const RESERVED_JS_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Validate a SQL table or column identifier before passing it to a query
 * builder. Blocks SQL injection payloads, quotes, dots, spaces, and JS
 * prototype-poisoning keys.
 */
export function assertSafeIdentifier(value: unknown, context?: string): asserts value is string {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > 64
    || !SAFE_IDENTIFIER_RE.test(value)
    || RESERVED_JS_KEYS.has(value)
  ) {
    const ctx = context ? ` in ${context}` : ''
    throw new Error(`[validation] Refusing to use ${JSON.stringify(value)} as a SQL identifier${ctx}`)
  }
}

let customDatabaseRunner: DbRuleQueryRunner | null = null

async function defaultDatabaseRunner(spec: DbRuleQuerySpec): Promise<boolean> {
  assertSafeIdentifier(spec.table, 'database rule table')
  assertSafeIdentifier(spec.column, 'database rule column')

  interface DbRuleQuery {
    where: (column: string, op: string, value: unknown) => DbRuleQuery
    select: (columns: string[]) => { limit: (n: number) => { executeTakeFirst: () => Promise<unknown> } }
  }

  const { db } = await import('@stacksjs/database/runtime')
  // Always read from primary so uniqueness/existence checks don't race stale read replicas.
  const conn = (db as typeof db & { primary?: typeof db }).primary ?? db
  const baseSelect = conn.selectFrom(spec.table) as unknown as DbRuleQuery
  let query: DbRuleQuery = spec.value === null
    ? baseSelect.where(spec.column, 'is', null)
    : baseSelect.where(spec.column, '=', spec.value)

  if (spec.ignore !== undefined && spec.ignore.id !== undefined && spec.ignore.id !== null) {
    assertSafeIdentifier(spec.ignore.idColumn, 'database rule ignore idColumn')
    query = query.where(spec.ignore.idColumn, '!=', spec.ignore.id)
  }

  for (const cond of spec.conditions) {
    assertSafeIdentifier(cond.column, 'database rule condition column')

    if (cond.type === 'eq') {
      query = cond.value === null
        ? query.where(cond.column, 'is', null)
        : query.where(cond.column, '=', cond.value)
    }
    else if (cond.type === 'neq') {
      query = cond.value === null
        ? query.where(cond.column, 'is not', null)
        : query.where(cond.column, '!=', cond.value)
    }
    else if (cond.type === 'null')
      query = query.where(cond.column, 'is', null)
    else if (cond.type === 'notNull')
      query = query.where(cond.column, 'is not', null)
  }

  const existing = await query.select([spec.column]).limit(1).executeTakeFirst()
  return Boolean(existing)
}

abstract class BaseDbRule<TValue = unknown, TTable extends TableName = TableName> implements Validator<TValue> {
  readonly name: ValidationNames = 'custom'
  readonly ruleKind: 'unique' | 'exists'
  isRequired: boolean = false
  protected readonly table: TTable
  protected readonly column?: string
  protected readonly conditions: DbRuleCondition[] = []
  protected customMessage?: string
  protected localRunner?: DbRuleQueryRunner
  protected readonly rules: ValidationRule<TValue>[] = []

  constructor(kind: 'unique' | 'exists', table: TTable, column?: DbRuleColumn<TTable>) {
    assertSafeIdentifier(table, `Rule.${kind} table`)
    if (column !== undefined)
      assertSafeIdentifier(column, `Rule.${kind} column`)
    this.ruleKind = kind
    this.table = table
    this.column = column
  }

  where<TCol extends DbRuleColumn<TTable>>(column: TCol, value: DbRuleColumnValue<TTable, TCol>): this
  where(callback: (scope: DbRuleQueryScope<TTable>) => void): this
  where(columnOrCallback: string | ((scope: DbRuleQueryScope<TTable>) => void), value?: unknown): this {
    if (typeof columnOrCallback === 'function') {
      const scope: DbRuleQueryScope<TTable> = {
        where: (col, val) => { assertSafeIdentifier(col, 'Rule.where column'); this.conditions.push({ type: 'eq', column: col, value: val }); return scope },
        whereNot: (col, val) => { assertSafeIdentifier(col, 'Rule.whereNot column'); this.conditions.push({ type: 'neq', column: col, value: val }); return scope },
        whereNull: (col) => { assertSafeIdentifier(col, 'Rule.whereNull column'); this.conditions.push({ type: 'null', column: col }); return scope },
        whereNotNull: (col) => { assertSafeIdentifier(col, 'Rule.whereNotNull column'); this.conditions.push({ type: 'notNull', column: col }); return scope },
        withoutTrashed: (col = 'deleted_at' as DbRuleColumn<TTable>) => { assertSafeIdentifier(col, 'Rule.withoutTrashed column'); this.conditions.push({ type: 'null', column: col }); return scope },
      }
      columnOrCallback(scope)
      return this
    }
    assertSafeIdentifier(columnOrCallback, 'Rule.where column')
    this.conditions.push({ type: 'eq', column: columnOrCallback, value })
    return this
  }

  whereNot<TCol extends DbRuleColumn<TTable>>(column: TCol, value: DbRuleColumnValue<TTable, TCol>): this {
    assertSafeIdentifier(column, 'Rule.whereNot column')
    this.conditions.push({ type: 'neq', column, value })
    return this
  }

  whereNull(column: DbRuleColumn<TTable>): this {
    assertSafeIdentifier(column, 'Rule.whereNull column')
    this.conditions.push({ type: 'null', column })
    return this
  }

  whereNotNull(column: DbRuleColumn<TTable>): this {
    assertSafeIdentifier(column, 'Rule.whereNotNull column')
    this.conditions.push({ type: 'notNull', column })
    return this
  }

  withoutTrashed(deletedAtColumn: DbRuleColumn<TTable> = 'deleted_at' as DbRuleColumn<TTable>): this {
    return this.whereNull(deletedAtColumn)
  }

  message(msg: string): this {
    this.customMessage = msg
    return this
  }

  using(runner: DbRuleQueryRunner): this {
    this.localRunner = runner
    return this
  }

  required(): this & RequiredMarker {
    this.isRequired = true
    return this as this & RequiredMarker
  }

  optional(): this {
    this.isRequired = false
    return this
  }

  getRules(): ValidationRule<TValue>[] {
    return this.rules
  }

  test(value: unknown): boolean {
    return this.validate(value).valid
  }

  /**
   * Synchronous phase only checks required-ness; actual DB lookup runs in `validateAsync()`.
   */
  validate(value: unknown): ValidationResult {
    const empty = value === undefined || value === null || value === ''
    if (this.isRequired && empty) {
      return {
        valid: false,
        errors: [{ message: 'value is required', rule: 'required' } as { message: string }],
      }
    }

    return { valid: true, errors: [] }
  }

  abstract buildSpec(value: unknown, fieldName?: string): DbRuleQuerySpec
  abstract validateAsync(value: unknown, fieldName?: string): Promise<ValidationResult>

  protected async runQuery(spec: DbRuleQuerySpec): Promise<boolean> {
    const runner = this.localRunner ?? customDatabaseRunner ?? defaultDatabaseRunner
    return await runner(spec)
  }
}

export class UniqueRule<TValue = unknown, TTable extends TableName = TableName> extends BaseDbRule<TValue, TTable> {
  private ignoreSpec?: { id: unknown, idColumn: string }

  constructor(table: TTable, column?: DbRuleColumn<TTable>) {
    super('unique', table, column)
  }

  ignore(id: unknown, idColumn: DbRuleColumn<TTable> = 'id' as DbRuleColumn<TTable>): this {
    assertSafeIdentifier(idColumn, 'Rule.unique ignore idColumn')

    if (id === undefined || id === null) {
      this.ignoreSpec = undefined
      return this
    }

    this.ignoreSpec = { id, idColumn }
    return this
  }

  buildSpec(value: unknown, fieldName?: string): DbRuleQuerySpec {
    const column = this.column ?? fieldName ?? 'value'
    assertSafeIdentifier(column, 'Rule.unique column')
    return {
      kind: 'unique',
      table: this.table,
      column,
      value,
      ignore: this.ignoreSpec && this.ignoreSpec.id !== undefined && this.ignoreSpec.id !== null
        ? { ...this.ignoreSpec }
        : undefined,
      conditions: this.conditions.map(c => ({ ...c })),
    }
  }

  async validateAsync(value: unknown, fieldName?: string): Promise<ValidationResult> {
    if (value === undefined || value === null || value === '') {
      if (this.isRequired) {
        const col = this.column ?? fieldName ?? 'value'
        return {
          valid: false,
          errors: [{ message: this.customMessage ?? `The ${col} field is required.`, rule: 'required' } as { message: string }],
        }
      }

      return { valid: true, errors: [] }
    }

    const spec = this.buildSpec(value, fieldName)
    const existsInDb = await this.runQuery(spec)

    if (existsInDb) {
      const msg = this.customMessage ?? `The ${spec.column} has already been taken.`
      return {
        valid: false,
        errors: [{ message: msg, rule: 'unique' } as { message: string }],
      }
    }

    return { valid: true, errors: [] }
  }
}

export class ExistsRule<TValue = unknown, TTable extends TableName = TableName> extends BaseDbRule<TValue, TTable> {
  constructor(table: TTable, column?: DbRuleColumn<TTable>) {
    super('exists', table, column)
  }

  buildSpec(value: unknown, fieldName?: string): DbRuleQuerySpec {
    const column = this.column ?? fieldName ?? 'id'
    assertSafeIdentifier(column, 'Rule.exists column')
    return {
      kind: 'exists',
      table: this.table,
      column,
      value,
      conditions: this.conditions.map(c => ({ ...c })),
    }
  }

  async validateAsync(value: unknown, fieldName?: string): Promise<ValidationResult> {
    if (value === undefined || value === null || value === '') {
      if (this.isRequired) {
        const col = this.column ?? fieldName ?? 'value'
        return {
          valid: false,
          errors: [{ message: this.customMessage ?? `The ${col} field is required.`, rule: 'required' } as { message: string }],
        }
      }

      return { valid: true, errors: [] }
    }

    const spec = this.buildSpec(value, fieldName)
    const existsInDb = await this.runQuery(spec)

    if (!existsInDb) {
      const msg = this.customMessage ?? `The selected ${spec.column} does not exist.`
      return {
        valid: false,
        errors: [{ message: msg, rule: 'exists' } as { message: string }],
      }
    }

    return { valid: true, errors: [] }
  }
}

export class Rule {
  static unique<TTable extends TableName>(table: TTable, column?: DbRuleColumn<TTable>): UniqueRule<unknown, TTable> {
    return new UniqueRule<unknown, TTable>(table, column)
  }

  static exists<TTable extends TableName>(table: TTable, column?: DbRuleColumn<TTable>): ExistsRule<unknown, TTable> {
    return new ExistsRule<unknown, TTable>(table, column)
  }

  /**
   * Register a custom database query runner for `Rule.unique` / `Rule.exists`
   * (pass `null` to restore the default `@stacksjs/database/runtime` runner).
   */
  static useDatabaseRunner(runner: DbRuleQueryRunner | null): void {
    customDatabaseRunner = runner
  }
}
