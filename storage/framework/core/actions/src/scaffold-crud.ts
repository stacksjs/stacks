import type { MakeOptions } from '@stacksjs/types'
import process from 'node:process'
import { italic } from '@stacksjs/cli'
import { log } from '@stacksjs/logging'
import { path as p } from '@stacksjs/path'
import { resolveMigrationFormat } from './make'
import { parseScaffoldName, pluralizeWord, resolveScaffoldPath } from './scaffold-utils'
import { assertScaffoldable, isDryRunActive, writeScaffold } from './scaffold-write'

/**
 * Field declaration for CRUD scaffolding. Examples:
 *
 *   --fields=title,body
 *   --fields=title:string,body:text,published:boolean,views:number
 */
export interface CrudField {
  name: string
  type: 'string' | 'text' | 'number' | 'decimal' | 'boolean' | 'date' | 'json'
}

const TYPE_ALIASES: Record<string, CrudField['type']> = {
  str: 'string',
  string: 'string',
  varchar: 'string',
  text: 'text',
  longtext: 'text',
  int: 'number',
  integer: 'number',
  number: 'number',
  num: 'number',
  bigint: 'number',
  decimal: 'decimal',
  numeric: 'decimal',
  float: 'decimal',
  double: 'decimal',
  real: 'decimal',
  bool: 'boolean',
  boolean: 'boolean',
  date: 'date',
  datetime: 'date',
  timestamp: 'date',
  json: 'json',
}

/** Columns every generated table already has. */
const RESERVED_FIELDS = new Set(['id', 'created_at', 'updated_at'])

/**
 * Read `--fields`. Anything it cannot use is an error that names it: a field
 * left out or given another type is easy to miss among seven new files.
 */
export function parseFields(input: string | undefined): CrudField[] {
  if (!input) return []

  const out: CrudField[] = []
  const problems: string[] = []

  for (const part of input.split(',').map(p => p.trim()).filter(Boolean)) {
    const [rawName = '', rawType = 'string', ...extra] = part.split(':').map(p => p.trim())
    const type = TYPE_ALIASES[rawType.toLowerCase()]
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(rawName))
      problems.push(`"${part}" does not start with a usable name (letters, digits and _)`)
    else if (extra.length > 0 || !Object.hasOwn(TYPE_ALIASES, rawType.toLowerCase()) || !type)
      problems.push(`"${part}" has an unknown type; use one of ${Object.keys(TYPE_ALIASES).join(', ')}`)
    else if (RESERVED_FIELDS.has(rawName.toLowerCase()))
      problems.push(`"${rawName}" is added to every table already`)
    else if (out.some(field => field.name.toLowerCase() === rawName.toLowerCase()))
      problems.push(`"${rawName}" is listed twice`)
    else
      out.push({ name: rawName, type })
  }

  if (problems.length > 0)
    throw new Error(`Invalid --fields: ${problems.join('; ')}.`)

  return out
}

function pluralize(word: string): string {
  return pluralizeWord(word)
}

function pascalCase(name: string): string {
  return name.replace(/(^|[-_\s])(\w)/g, (_, __, c) => String(c).toUpperCase())
}

function snakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase()
}

function attributeBlock(fields: CrudField[]): string {
  if (fields.length === 0) {
    return `    title: { type: 'string', fillable: true, validation: { rule: schema.string().required() } },`
  }

  return fields
    .map((f) => {
      const t = f.type
      const rule = t === 'number'
        ? 'schema.number()'
        : t === 'decimal'
          ? 'schema.decimal()'
        : t === 'boolean'
          ? 'schema.boolean()'
          : t === 'date'
            ? 'schema.date()'
            : t === 'json'
              ? 'schema.object({})'
              : 'schema.string()'
      const dbType = t === 'number' || t === 'decimal' ? 'number' : t === 'boolean' ? 'boolean' : t === 'date' ? 'date' : t === 'json' ? 'json' : 'string'
      return `    ${f.name}: { type: '${dbType}', fillable: true, validation: { rule: ${rule} } },`
    })
    .join('\n')
}

export type CrudSqlDialect = 'sqlite' | 'postgres' | 'mysql'

function resolveSqlDialect(driver?: string): CrudSqlDialect {
  const normalized = (driver ?? process.env.DB_CONNECTION ?? 'sqlite').trim().toLowerCase()
  if (normalized === 'postgres' || normalized === 'postgresql')
    return 'postgres'
  if (normalized === 'mysql' || normalized === 'singlestore' || normalized === 'mariadb')
    return 'mysql'

  return 'sqlite'
}

function quoteIdent(name: string, dialect: CrudSqlDialect): string {
  return dialect === 'mysql' ? `\`${name}\`` : `"${name}"`
}

function sqlColumnDef(field: CrudField, dialect: CrudSqlDialect): string {
  const col = quoteIdent(field.name, dialect)

  switch (field.type) {
    case 'number':
      return `  ${col} INTEGER`
    case 'decimal':
      return `  ${col} DECIMAL(10, 2)`
    case 'boolean':
      return dialect === 'sqlite'
        ? `  ${col} INTEGER NOT NULL DEFAULT 0`
        : `  ${col} BOOLEAN NOT NULL DEFAULT FALSE`
    case 'text':
      return `  ${col} TEXT`
    case 'date':
      return dialect === 'mysql'
        ? `  ${col} DATETIME`
        : dialect === 'postgres'
          ? `  ${col} TIMESTAMP`
          : `  ${col} TEXT`
    case 'json':
      return dialect === 'postgres'
        ? `  ${col} JSONB`
        : dialect === 'mysql'
          ? `  ${col} JSON`
          : `  ${col} TEXT`
    default:
      return dialect === 'sqlite'
        ? `  ${col} TEXT`
        : `  ${col} VARCHAR(255)`
  }
}

export function buildCrudMigrationSql(name: string, fields: CrudField[], driver?: string): string {
  const dialect = resolveSqlDialect(driver)
  const table = pluralize(snakeCase(name))
  const tableIdent = quoteIdent(table, dialect)
  const effectiveFields: CrudField[] = fields.length > 0 ? fields : [{ name: 'title', type: 'string' }]

  const pkDef = dialect === 'postgres'
    ? '  "id" BIGSERIAL PRIMARY KEY'
    : dialect === 'mysql'
      ? '  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY'
      : '  "id" INTEGER PRIMARY KEY AUTOINCREMENT'

  const colDefs = effectiveFields.map(field =>
    fields.length === 0 && field.name === 'title'
      ? `${sqlColumnDef(field, dialect)} NOT NULL`
      : sqlColumnDef(field, dialect),
  )

  const createdAt = dialect === 'mysql'
    ? '  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP'
    : dialect === 'postgres'
      ? '  "created_at" TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP'
      : '  "created_at" TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP)'

  const updatedAt = dialect === 'mysql'
    ? '  `updated_at` DATETIME'
    : dialect === 'postgres'
      ? '  "updated_at" TIMESTAMP'
      : '  "updated_at" TEXT'

  const columns = [pkDef, ...colDefs, createdAt, updatedAt].join(',\n')
  return `CREATE TABLE IF NOT EXISTS ${tableIdent} (\n${columns}\n);\n`
}

export function buildCrudMigrationTs(name: string, fields: CrudField[]): string {
  const table = pluralize(snakeCase(name))
  const effectiveFields: CrudField[] = fields.length > 0 ? fields : [{ name: 'title', type: 'string' }]
  const lines = ['    table.id()']

  for (const field of effectiveFields) {
    const isDefaultRequiredTitle = fields.length === 0 && field.name === 'title'

    switch (field.type) {
      case 'number':
        lines.push(`    table.integer('${field.name}').nullable()`)
        break
      case 'decimal':
        lines.push(`    table.decimal('${field.name}', 10, 2).nullable()`)
        break
      case 'boolean':
        lines.push(`    table.boolean('${field.name}').default(false)`)
        break
      case 'text':
        lines.push(`    table.text('${field.name}').nullable()`)
        break
      case 'date':
        lines.push(`    table.timestamp('${field.name}').nullable()`)
        break
      case 'json':
        lines.push(`    table.json('${field.name}').nullable()`)
        break
      default:
        lines.push(`    table.string('${field.name}')${isDefaultRequiredTitle ? '' : '.nullable()'}`)
        break
    }
  }

  lines.push('    table.timestamps()')

  return `import { Schema } from '@stacksjs/database'

export default async () => {
  await Schema.create('${table}', (table) => {
${lines.join('\n')}
  })
}
`
}

function actionStub(name: string, kind: 'Index' | 'Show' | 'Store' | 'Update' | 'Destroy', fields: CrudField[]): string {
  const Model = pascalCase(name)

  switch (kind) {
    case 'Index':
      return `import { Action } from '@stacksjs/actions'
import ${Model} from '~/app/Models/${Model}'

export default new Action({
  name: '${Model}IndexAction',
  description: 'List ${pluralize(Model)}',

  async handle() {
    return await ${Model}.all()
  },
})`

    case 'Show':
      return `import { Action } from '@stacksjs/actions'
import ${Model} from '~/app/Models/${Model}'

export default new Action({
  name: '${Model}ShowAction',
  description: 'Show a single ${Model}',
  model: ${Model},

  async handle(request) {
    const id = Number(request.get('id'))
    return await ${Model}.findOrFail(id)
  },
})`

    case 'Store': {
      const keys = (fields.length > 0 ? fields : [{ name: 'title', type: 'string' }]).map(f => `'${f.name}'`).join(', ')
      return `import { Action } from '@stacksjs/actions'
import ${Model} from '~/app/Models/${Model}'

export default new Action({
  name: '${Model}StoreAction',
  description: 'Create a new ${Model}',
  model: ${Model},

  async handle(request) {
    const data = request.only([${keys}])
    return await ${Model}.create(data)
  },
})`
    }

    case 'Update': {
      const keys = (fields.length > 0 ? fields : [{ name: 'title', type: 'string' }]).map(f => `'${f.name}'`).join(', ')
      return `import { Action } from '@stacksjs/actions'
import ${Model} from '~/app/Models/${Model}'

export default new Action({
  name: '${Model}UpdateAction',
  description: 'Update an existing ${Model}',
  model: ${Model},

  async handle(request) {
    const id = Number(request.get('id'))
    const data = request.only([${keys}])
    return await ${Model}.update(id, data)
  },
})`
    }

    case 'Destroy':
      return `import { Action } from '@stacksjs/actions'
import ${Model} from '~/app/Models/${Model}'

export default new Action({
  name: '${Model}DestroyAction',
  description: 'Delete a ${Model}',
  model: ${Model},

  async handle(request) {
    const id = Number(request.get('id'))
    const deleted = await ${Model}.delete(id)
    return { deleted }
  },
})`
  }
}

function modelStub(name: string, fields: CrudField[]): string {
  const Model = pascalCase(name)
  return `import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

export default defineModel({
  name: '${Model}',
  table: '${pluralize(snakeCase(name))}',
  attributes: {
${attributeBlock(fields)}
  },
  traits: { useTimestamps: true, useUuid: false },
} as const)
`
}

function migrationStub(name: string, fields: CrudField[]): string {
  return buildCrudMigrationSql(name, fields)
}

/**
 * Generate a complete CRUD stack for a resource:
 *   - app/Models/<Model>.ts        (defineModel definition)
 *   - database/migrations/<ts>-create-<table>-table.sql
 *   - app/Actions/<Model>{Index,Show,Store,Update,Destroy}Action.ts
 *
 * Honors `--dry-run` via the shared `isDryRunActive()` flag, so users
 * can preview every file before committing to disk.
 *
 * @example
 *   buddy scaffold:crud Post --fields=title:string,body:text,published:boolean
 */
export async function scaffoldCrud(name: string, options: MakeOptions & { fields?: string }): Promise<void> {
  const parsed = parseScaffoldName(name)
  const Model = parsed.className
  if (!Model) {
    throw new Error('scaffold:crud requires a non-empty resource name')
  }

  const fields = parseFields(options.fields)
  log.info(`Scaffolding CRUD for ${italic(Model)} (${fields.length || 'no'} fields)`)

  const inDir = (file: string): string => parsed.relDir ? `${parsed.relDir}/${file}` : file
  const tableSlug = pluralize(snakeCase(Model)).replace(/_/g, '-')
  // Dialect-aware migration honoring `config.database.migrationsFormat` (or --ts / --sql)
  const format = await resolveMigrationFormat(options)

  const files: Array<{ path: string, contents: string }> = [
    { path: resolveScaffoldPath(p.userModelsPath(), inDir(`${Model}.ts`)), contents: modelStub(Model, fields) },
    // Actions (5 standard CRUD endpoints)
    ...(['Index', 'Show', 'Store', 'Update', 'Destroy'] as const).map(kind => ({
      path: resolveScaffoldPath(p.userActionsPath(), inDir(`${Model}${kind}Action.ts`)),
      contents: actionStub(Model, kind, fields),
    })),
  ]
  // All or nothing: stopping at the third file would leave half a resource.
  assertScaffoldable(files.map(file => file.path), options)

  files.push({
    path: resolveScaffoldPath(p.userMigrationsPath(), `${Date.now()}-create-${tableSlug}-table.${format}`),
    contents: format === 'ts' ? buildCrudMigrationTs(Model, fields) : migrationStub(Model, fields),
  })
  for (const file of files)
    await writeScaffold(file.path, file.contents, options)

  if (isDryRunActive())
    return

  log.success(`CRUD scaffold complete: model + migration + 5 actions for ${Model}`)
  // `generate:types` first: the five actions above are brand new, and
  // `route.resource()` checks its base against the actions this app has. Until
  // the union is regenerated, the call below is a compile error about a file
  // that is sitting right there.
  log.info('Next: run `buddy generate:types`, then register '
    + `\`route.resource('${pluralize(snakeCase(Model))}', '${Model}')\` in routes/api.ts`)
}
