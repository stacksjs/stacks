/**
 * Deterministic Model-to-TypeScript-Schema migration emitter for Stacks
 * (`migrationsFormat: 'ts'`) plus reversible down-operation planner.
 */
import type { ColumnPlan, TablePlan } from '@stacksjs/query-builder'

export const GENERATED_TS_MARKER = '// qb:generated'

function tsColumnCall(col: ColumnPlan): string {
  const name = JSON.stringify(col.name)
  let expr = ''

  if (col.isPrimaryKey && (col.type === 'bigint' || col.type === 'integer') && col.autoIncrement !== false && col.name === 'id') {
    expr = 'table.id()'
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
    expr = `table.float(${name})`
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
    expr = `table.timestamp(${name})`
  }
  else if (col.type === 'enum' && col.enumValues?.length) {
    expr = `table.enum(${name}, ${JSON.stringify(col.enumValues)})`
  }
  else {
    expr = `table.text(${name})`
  }

  if (col.isPrimaryKey && expr !== 'table.id()')
    expr += '.primary()'
  if (col.isNullable && !col.isPrimaryKey)
    expr += '.nullable()'
  if (col.isUnique && !col.isPrimaryKey)
    expr += '.unique()'
  if (col.hasDefault && col.defaultValue !== undefined) {
    const dv = col.defaultValue
    if (typeof dv === 'string')
      expr += `.default(${JSON.stringify(dv)})`
    else if (typeof dv === 'number' || typeof dv === 'boolean')
      expr += `.default(${String(dv)})`
  }

  return expr
}

/**
 * Emits a dialect-agnostic Stacks TypeScript Schema migration for a TablePlan
 * with both forward (`default`) and reversible (`down`) exports.
 */
export function emitTypeScriptCreateTableMigration(table: TablePlan): string {
  const lines: string[] = [
    GENERATED_TS_MARKER,
    `import { Schema } from '@stacksjs/database'`,
    '',
    'export default async () => {',
    `  await Schema.create(${JSON.stringify(table.table)}, (table) => {`,
  ]

  for (const col of table.columns) {
    lines.push(`    ${tsColumnCall(col)}`)
  }

  if ((table as any).compositePrimaryKey?.length) {
    lines.push(`    table.primary(${JSON.stringify((table as any).compositePrimaryKey)})`)
  }

  for (const idx of table.indexes) {
    if (idx.type === 'unique')
      lines.push(`    table.unique(${JSON.stringify(idx.columns)}, ${JSON.stringify(idx.name)})`)
    else
      lines.push(`    table.index(${JSON.stringify(idx.columns)}, ${JSON.stringify(idx.name)})`)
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
