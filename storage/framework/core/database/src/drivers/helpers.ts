/**
 * Driver-agnostic helpers used by `./mysql.ts`, `./postgres.ts`,
 * `./sqlite.ts`, and `./defaults/*`.
 *
 * Why these live here and not in `./index.ts`:
 *
 * `./index.ts` re-exports every driver (`export * from './sqlite'`, etc.).
 * If the helpers were defined in `./index.ts`, then any driver module
 * importing a helper would do `import { ... } from '.'`, which would
 * load `./index.ts`, which would `export * from './sqlite'` — back to
 * the same driver module that's still mid-evaluation. Bun's ESM loader
 * can technically handle this via live bindings, but in practice the
 * graph deadlocks (60s @ 99% CPU) when @stacksjs/database is imported
 * outside the framework's preloader context (e.g. by `bun test`'s
 * preload chain).
 *
 * Putting the helpers in a leaf file with no driver re-exports breaks
 * the cycle: drivers import from `./helpers`, and the helpers themselves
 * never reach back into the drivers, so the load graph is acyclic.
 */

import type { DateValidatorType, EnumValidatorType, NumberValidatorType, StringValidatorType, ValidationType } from '@stacksjs/ts-validation'
import type { Attribute, AttributesElements, Model } from '@stacksjs/types'
import process from 'node:process'
import { log } from '@stacksjs/logging'
// These helpers read a model definition to derive a table name; they live in
// `@stacksjs/model-meta`, which depends on nothing that leads back here.
// They used to come from `@stacksjs/orm`, whose barrel re-exports `./db` and
// so imports `@stacksjs/database` — the cycle (orm → database →
// drivers/helpers → orm) deadlocked bun's module loader, and the import was
// held at a deep leaf path to dodge it. A leaf package removes the cycle
// instead of stepping around it, so the barrel import is safe again.
import { getTableName } from '@stacksjs/model-meta'
import { path } from '@stacksjs/path'
import * as fs from 'node:fs'
import { globSync } from '@stacksjs/storage/glob'
import { plural, snakeCase } from '@stacksjs/strings'
import { db } from '../utils'
import { enumValidator, isBooleanValidator, isDatetimeValidator, isDateValidator, isFloatValidator, isNumberValidator, isStringValidator, isTimestampValidator, isUnixValidator } from '../validators'

interface Range {
  min: number
  max: number
}

/**
 * Delete the TypeScript files directly inside a directory.
 *
 * Another process may be doing the same: two test runs that refresh their
 * databases at once clear one shared `cache/models`. A file, or the whole
 * directory, that is already gone is what this wanted, so neither is an error.
 */
export async function deleteTypeScriptFiles(dir: string): Promise<void> {
  let files: string[]

  try {
    files = await fs.promises.readdir(dir)
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return

    throw error
  }

  await Promise.all(files
    .filter(file => file.endsWith('.ts'))
    .map(file => fs.promises.rm(path.join(dir, file), { force: true })))
}

export async function deleteMigrationFiles(): Promise<void> {
  await deleteTypeScriptFiles(path.userMigrationsPath())
}

/**
 * Rewrite relative module specifiers (`./...`, `../...`) in a cached model
 * source file so dynamic `import()` from `storage/framework/cache/models/`
 * still resolves sibling helpers like `../password-policy` relative to the
 * model's original directory.
 */
function rewriteRelativeModelImports(source: string, fromDir: string, toDir: string): string {
  const rewrite = (specifier: string): string => {
    if (!specifier.startsWith('./') && !specifier.startsWith('../'))
      return specifier

    const target = path.resolve(fromDir, specifier)
    let rel = path.relative(toDir, target).replace(/\\/g, '/')
    if (!rel.startsWith('./') && !rel.startsWith('../'))
      rel = `./${rel}`
    return rel
  }

  return source.replace(
    /((?:import|export)\s+(?:type\s+)?[\s\S]*?\bfrom\s*|import\s*\(\s*|import\s+)(['"])(\.\.?\/[^'"]+)\2/g,
    (_, prefix: string, quote: string, spec: string) => `${prefix}${quote}${rewrite(spec)}${quote}`,
  )
}

/**
 * Record a model file in `cache/models`, the snapshot later runs compare its
 * fields against.
 *
 * This used to shell out to `mkdir -p && cp`, and `cp` refuses with "File
 * exists" when another process creates the same destination between its
 * check and its write: two test files refreshing their databases at once made
 * one of them fail in setup. Writing to a private temporary name and renaming
 * it over the destination is atomic, so concurrent writers both succeed and a
 * reader never sees half a file. Relative imports (such as `../password-policy`
 * in `User.ts`) are rewritten against the cache directory so importing the
 * cached snapshot succeeds from `storage/framework/cache/models/`.
 */
export function cacheModelFile(modelPath: string, copiedModelPath: string): void {
  const destDir = path.dirname(copiedModelPath)
  fs.mkdirSync(destDir, { recursive: true })
  const temporary = `${copiedModelPath}.${process.pid}.${crypto.randomUUID()}.tmp`

  try {
    const raw = fs.readFileSync(modelPath, 'utf8')
    const rewritten = rewriteRelativeModelImports(raw, path.dirname(modelPath), destDir)
    fs.writeFileSync(temporary, rewritten, 'utf8')
    fs.renameSync(temporary, copiedModelPath)
  }
  finally {
    fs.rmSync(temporary, { force: true })
  }
}

export async function deleteFrameworkModels(): Promise<void> {
  await deleteTypeScriptFiles(path.frameworkPath('cache/models'))
}

export async function getLastMigrationFields(modelName: string): Promise<AttributesElements> {
  const oldModelPath = path.frameworkPath(`cache/models/${modelName}`)
  const model = (await import(oldModelPath)).default as Model
  let fields = {} as AttributesElements

  if (typeof model.attributes === 'object') {
    fields = model.attributes
  }
  else {
    try {
      fields = JSON.parse(model.attributes || '{}') as AttributesElements
    }
    catch {
      fields = {} as AttributesElements
    }
  }

  return fields
}

export async function modelTableName(model: Model | string): Promise<string> {
  if (typeof model === 'string') {
    model = (await import(model)).default as Model
  }

  return model.table ?? snakeCase(plural(model?.name || ''))
}

export async function hasTableBeenMigrated(tableName: string): Promise<boolean> {
  log.debug(`hasTableBeenMigrated for table: ${tableName}`)

  const results = await getExecutedMigrations()

  return results.some(migration => migration.name.includes(tableName))
}

export async function hasMigrationBeenCreated(tableName: string): Promise<boolean> {
  log.debug(`hasTableBeenMigrated for table: ${tableName}`)

  const migrations = globSync([path.userMigrationsPath('*.ts')], { absolute: true })

  return migrations.some(path => path.includes(`create-${tableName}`))
}

export async function getExecutedMigrations(): Promise<{ name: string }[]> {
  try {
    // `migrations` is the framework's own bookkeeping table and is not in the
    // generated `database/types.d.ts`, so `selectFrom` answers a generic row.
    // Narrowed to the one column selected, rather than restoring a
    // `(db)` that would have unchecked the whole handle.
    return await db.selectFrom('migrations').select('name').execute() as unknown as { name: string }[]
  }

  catch (error: unknown) {
    if (error instanceof Error && error.message.includes('no such table: migrations')) {
      console.warn('Migrations table does not exist, returning empty list.')

      return []
    }

    return []
  }
}

/** The `.max()` the model declared, or null when it declared none. */
function declaredCharacterLength(validator: ValidationType): number | null {
  if ('getRules' in validator) {
    const maxLengthRule = validator.getRules().find(rule => rule.name === 'max')
    const declared = maxLengthRule?.params?.length ?? maxLengthRule?.params?.max

    return typeof declared === 'number' ? declared : null
  }

  return null
}

function findCharacterLength(validator: ValidationType): number {
  return declaredCharacterLength(validator) ?? 255
}

export function prepareTextColumnType(validator: StringValidatorType, driver = 'mysql'): string {
  // SQLite uses TEXT for all string types
  if (driver === 'sqlite')
    return `'text'`

  const maxLength = declaredCharacterLength(validator)

  // No `.max()` means the model never bounded this column, and Postgres stores
  // `text` exactly as it stores `varchar(n)` - same layout, same speed, no
  // limit to trip over. Defaulting to 255 there was a MySQL habit that cost
  // correctness and bought nothing: a longer value is rejected outright
  // (`value too long for type character varying(255)`), which on query_logs
  // silently dropped every long query the table exists to record.
  //
  // MySQL keeps the default, because there TEXT cannot be indexed without a
  // prefix length, so widening every unbounded string would break indexes.
  if (maxLength === null)
    return driver === 'postgres' ? `'text'` : `'varchar(255)'`

  return `'varchar(${maxLength})'`
}

// Add new function for date/time column types
export function prepareDateTimeColumnType(validator: DateValidatorType, driver = 'mysql'): string {
  if (driver === 'sqlite')
    return `'text'` // SQLite uses TEXT for dates

  const name = validator.name
  // Try to determine specific date type

  if (name === 'unix')
    return `'bigint'`

  // Default to datetime
  return name || 'date'
}

export function compareRanges(range1: Range, range2: Range): boolean {
  return range1.min === range2.min && range1.max === range2.max
}

export async function checkPivotMigration(dynamicPart: string): Promise<boolean> {
  // `fs` is plain node:fs — its callback readdir returns undefined when
  // awaited, so the promises API is required (the old `as any` cast hid an
  // unconditional ERR_INVALID_ARG_TYPE crash on every pivot generation).
  const files = await fs.promises.readdir(path.userMigrationsPath())

  return files.some((migrationFile: string) => {
    // Escape special characters in the dynamic part to ensure it's treated as a literal string
    const escapedDynamicPart = dynamicPart.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

    // Construct the regular expression pattern dynamically
    const pattern = new RegExp(`(-${escapedDynamicPart}-)`)

    // Test if the input string matches the pattern
    return pattern.test(migrationFile)
  })
}

export function pluckChanges(array1: string[], array2: string[]): { added: string[], removed: string[] } | null {
  const removed = array1.filter(item => !array2.includes(item))
  const added = array2.filter(item => !array1.includes(item))

  if (removed.length === 0 && added.length === 0) {
    return null
  }

  return { added, removed }
}

export function arrangeColumns(attributes: AttributesElements | undefined): Array<[string, Attribute]> {
  if (!attributes)
    return []

  const entries = Object.entries(attributes)

  // Sort the entries based on the 'order' property
  entries.sort(([_keyA, valueA], [_keyB, valueB]) => {
    const orderA = valueA.order ?? Number.POSITIVE_INFINITY
    const orderB = valueB.order ?? Number.POSITIVE_INFINITY
    return orderA - orderB
  })

  return entries // Return the sorted key-value pairs
}

export function isArrayEqual(arr1: (number | undefined)[], arr2: (number | undefined)[]): boolean {
  if (!arr1 || !arr2) {
    return false
  }

  if (arr1.length !== arr2.length)
    return false

  for (let i = 0; i < arr1.length; i++) {
    if (arr1[i] !== arr2[i])
      return false
  }

  return true
}

/** An attribute map, keyed by name, as a model definition carries it. */
type AttributesWithRules = Record<string, { validation: { rule: ValidationType } } | undefined>

export function findDifferingKeys(obj1: AttributesWithRules, obj2: AttributesWithRules): { key: string, max: number, min: number }[] {
  const differingKeys: { key: string, max: number, min: number }[] = []

  for (const key in obj1) {
    // Bound to locals rather than indexed twice: `hasOwnProperty` proves the
    // key is present to a reader but not to the compiler, and these were
    // reaching into `.validation.rule` on a value it could not vouch for.
    const before = obj1[key]
    const after = obj2[key]

    if (before && after) {
      const lastCharacterLength = findCharacterLength(before.validation.rule)
      const latestCharacterLength = findCharacterLength(after.validation.rule)

      if (lastCharacterLength !== undefined && latestCharacterLength !== undefined) {
        if (
          lastCharacterLength !== latestCharacterLength
        ) {
          differingKeys.push({ key, max: latestCharacterLength, min: latestCharacterLength })
        }
      }
    }
  }

  return differingKeys
}

export async function fetchTables(): Promise<string[]> {
  const modelFiles = globSync([path.userModelsPath('*.ts'), path.defaultsPath('app/Models/**/*.ts')], { absolute: true })

  const tables: string[] = []

  for (const modelPath of modelFiles) {
    const model = (await import(modelPath)).default as Model
    const tableName = getTableName(model, modelPath)
    const upvoteTable = getUpvoteTableName(model, tableName)
    if (upvoteTable)
      tables.push(upvoteTable)

    tables.push(tableName)
  }

  return tables
}

export function getUpvoteTableName(model: Model, tableName: string): string | undefined {
  const defaultTable = `${tableName}_likes`
  const traits = model.traits

  // The published type is `likeable?: boolean | LikeableOptions` and the
  // runtime trait activates for ANY truthy value, so `likeable: true` must
  // resolve to the default table too — not just the object form
  // (stacksjs/stacks#1954). Legacy arrays hit the object branch and fall
  // through to the default table, unchanged.
  if (!traits?.likeable)
    return undefined

  return typeof traits.likeable === 'object'
    ? traits.likeable.table || defaultTable
    : defaultTable
}

/**
 * Foreign-key column of the likes pivot. MUST mirror the runtime default in
 * orm/src/traits/likeable.ts (`${tableName.replace(/s$/, '')}_id`) — a pivot
 * generated with any other column name is a table `like()` cannot write to.
 */
export function getLikeableForeignKey(model: Model, tableName: string): string {
  const likeable = model.traits?.likeable
  if (likeable && typeof likeable === 'object' && !Array.isArray(likeable) && likeable.foreignKey)
    return likeable.foreignKey

  return `${tableName.replace(/s$/, '')}_id`
}

export function prepareNumberColumnType(validator: NumberValidatorType, driver = 'mysql'): string {
  // SQLite uses integer for all numbers
  if (driver === 'sqlite')
    return `'integer'`

  // Check for integer types
  if ('getRules' in validator) {
    const minRule = validator.getRules().find(rule => rule.name === 'min')
    const maxRule = validator.getRules().find(rule => rule.name === 'max')

    const min = typeof minRule?.params?.min === 'number' ? minRule.params.min : -2147483648
    const max = typeof maxRule?.params?.max === 'number' ? maxRule.params.max : 2147483647

    return min >= -2147483648 && max <= 2147483647 ? `'integer'` : `'bigint'`
  }

  return `'integer'`
}

// Add new function for enum column types
export function prepareEnumColumnType(validator: EnumValidatorType, driver = 'mysql'): string {
  const allowedValues = validator.getAllowedValues()

  if (!allowedValues)
    throw new Error('Enum rule found but no allowedValues defined')

  const enumStructure = allowedValues.map(value => `'${String(value).replace(/'/g, '\'\'')}'`).join(', ')

  if (driver === 'postgres')
    return `'varchar(255)'`

  if (driver === 'sqlite')
    return `'text'` // SQLite doesn't support ENUM, but we'll enforce values at app level

  return `sql\`enum(${enumStructure})\`` // MySQL supports native ENUM
}

/**
 * Column types a model may name on the attribute itself, as `type: 'text'`.
 *
 * Only the ones every dialect spells the same way. A free-form `type` is also
 * read by bun-query-builder (`type: 'decimal(10,2)'`), so anything not listed
 * here is left to the validator rather than passed through to the DDL.
 */
const DECLARED_COLUMN_TYPES = new Set(['text', 'json', 'jsonb', 'uuid'])

/**
 * @param declaredType the attribute's own `type`, which wins over the validator.
 *   `QueryLog` declares `type: 'text'` on its analysis columns, naming in a
 *   comment the very error Postgres raised without it, and nothing read it:
 *   the mapper saw only the validation rule (stacksjs/stacks#2965).
 */
export function mapFieldTypeToColumnType(validator: ValidationType, driver = 'mysql', declaredType?: string): string {
  const declared = declaredType?.trim().toLowerCase()
  if (declared && DECLARED_COLUMN_TYPES.has(declared))
    return `'${declared}'`

  if (enumValidator(validator))
    return prepareEnumColumnType(validator, driver)

  // Check for base types
  if (isStringValidator(validator))
    return prepareTextColumnType(validator, driver)

  if (isNumberValidator(validator))
    return prepareNumberColumnType(validator, driver)

  if (isBooleanValidator(validator))
    return `'boolean'` // Use boolean type for both MySQL and SQLite

  // Handle date types

  if (isDateValidator(validator))
    return `'date'`

  if (isDatetimeValidator(validator))
    return driver === 'postgres' ? `'timestamp'` : `'datetime'`

  if (isUnixValidator(validator))
    return `'bigint'`

  if (isTimestampValidator(validator))
    return `'timestamp'`

  if (isFloatValidator(validator))
    return `'float4'`

  // Handle array/object types
  if (['array', 'object'].includes(validator.name))
    return driver === 'sqlite' ? `'text'` : `'json'`

  if (driver === 'sqlite')
    return `'text'`

  return driver === 'mysql' ? `'varchar(255)'` : `'text'`
}

export function checkIsRequired(rule: string): boolean {
  // Check if the rule contains .required()
  return rule.includes('.required()')
}
