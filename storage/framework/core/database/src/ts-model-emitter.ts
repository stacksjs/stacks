/**
 * Deterministic Model-to-TypeScript-Schema migration emitter for Stacks
 * (`migrationsFormat: 'ts'`) plus reversible down-operation planner.
 */
import type { SchemaDialect } from './blueprint'
import type { ColumnPlan, TablePlan } from '@stacksjs/query-builder'

export const GENERATED_TS_MARKER = '// qb:generated'

function tsColumnCall(col: ColumnPlan & { autoIncrement?: boolean }, dialect?: SchemaDialect): string {
  const name = JSON.stringify(col.name)
  let expr = ''

  if (col.isPrimaryKey && (col.type === 'bigint' || col.type === 'integer') && col.autoIncrement !== false && col.name === 'id') {
    expr = dialect === 'postgres' && col.type === 'integer' ? 'table.increments()' : 'table.id()'
  }
  // Match the planner's physical types when emitting for a specific corpus.
  // DATETIME in SQLite has numeric affinity, while the planner stores TEXT.
  else if (dialect === 'sqlite' && ['string', 'date', 'datetime', 'timestamptz'].includes(col.type)) {
    expr = `table.text(${name})`
  }
  else if (dialect === 'sqlite' && col.type === 'boolean') {
    expr = `table.integer(${name})`
  }
  else if (dialect === 'sqlite' && col.type === 'decimal') {
    expr = `table.double(${name})`
  }
  else if (dialect === 'postgres' && col.type === 'string' && !col.maxLength) {
    expr = `table.text(${name})`
  }
  else if (dialect === 'postgres' && col.type === 'json') {
    expr = `table.jsonb(${name})`
  }
  else if (col.type === 'string') {
    expr = col.maxLength ? `table.string(${name}, ${col.maxLength})` : `table.string(${name})`
  }
  else if (col.type === 'text') {
    expr = `table.text(${name})`
  }
  else if (col.type === 'integer') {
    expr = `table.integer(${name})`
  }
  else if (col.type === 'bigint') {
    expr = `table.bigInteger(${name})`
  }
  else if (col.type === 'boolean') {
    expr = `table.boolean(${name})`
  }
  else if (col.type === 'float' || col.type === 'double') {
    expr = `table.${col.type}(${name})`
  }
  else if (col.type === 'decimal') {
    expr = `table.decimal(${name}, ${col.precision ?? 10}, ${col.scale ?? 2})`
  }
  else if (col.type === 'json') {
    expr = `table.json(${name})`
  }
  else if (col.type === 'date') {
    expr = `table.date(${name})`
  }
  else if (col.type === 'datetime' || col.type === 'timestamptz') {
    expr = `table.${col.type === 'datetime' ? 'dateTime' : 'timestampTz'}(${name})`
  }
  else if (col.type === 'enum' && col.enumValues?.length) {
    expr = `table.enum(${name}, ${JSON.stringify(col.enumValues)})`
  }
  else {
    expr = `table.text(${name})`
  }

  if (col.isPrimaryKey && expr !== 'table.id()' && expr !== 'table.increments()')
    expr += '.primary()'
  if (col.isNullable && !col.isPrimaryKey)
    expr += '.nullable()'
  if (col.isUnique && !col.isPrimaryKey)
    expr += '.unique()'

  if (col.hasDefault && col.defaultValue !== undefined) {
    const dv = col.defaultValue
    if (dv === 'UTC_TIMESTAMP' && (col.type === 'datetime' || col.type === 'timestamptz'))
      expr += ".useCurrent('utc')"
    else if (typeof dv === 'string')
      expr += `.default(${JSON.stringify(dv)})`
    else if (typeof dv === 'number' || typeof dv === 'boolean')
      expr += `.default(${String(dv)})`
  }

  return expr
}

/**
 * Emit a reversible Schema migration. Supplying a target dialect selects
 * the planner's physical types and idempotent CREATE for that corpus.
 */
export function emitTypeScriptCreateTableMigration(table: TablePlan & { compositePrimaryKey?: string[] }, dialect?: SchemaDialect): string {
  const lines: string[] = [
    GENERATED_TS_MARKER,
    `import { Schema } from '@stacksjs/database'`,
    '',
    'export default async () => {',
    `  await Schema.${dialect ? 'createIfNotExists' : 'create'}(${JSON.stringify(table.table)}, (table) => {`,
  ]

  for (const col of table.columns) {
    lines.push(`    ${tsColumnCall(col, dialect)}`)
    const ref = col.references

    if (ref) {
      let foreign = `table.foreign(${JSON.stringify(col.name)}).references(${JSON.stringify(ref.column)}).on(${JSON.stringify(ref.table)})`
      if (ref.onDelete)
        foreign += `.onDelete(${JSON.stringify(ref.onDelete)})`
      if (ref.onUpdate)
        foreign += `.onUpdate(${JSON.stringify(ref.onUpdate)})`
      lines.push(`    ${foreign}`)
    }
  }

  if (table.compositePrimaryKey?.length) {
    lines.push(`    table.primary(${JSON.stringify(table.compositePrimaryKey)})`)
  }

  for (const idx of table.indexes) {
    const method = idx.type === 'unique' ? 'unique' : 'index'
    const predicate = idx.where === undefined ? '' : `, ${JSON.stringify(idx.where)}`
    lines.push(`    table.${method}(${JSON.stringify(idx.columns)}, ${JSON.stringify(idx.name)}${predicate})`)
  }

  lines.push('  })')
  lines.push('}')
  lines.push('')
  lines.push('export async function down() {')
  lines.push(`  await Schema.dropIfExists(${JSON.stringify(table.table)})`)
  lines.push('}')
  lines.push('')

  return lines.join('\n')
}

export function isGeneratedTypeScriptMigration(source: string): boolean {
  return source.trimStart().startsWith(GENERATED_TS_MARKER)
}
