import type { Result } from '@stacksjs/error-handling'
import type { Attribute, AttributesElements, Model } from '@stacksjs/types'
import { log } from '@stacksjs/logging'

function italic(str: string): string {
  return `\x1B[3m${str}\x1B[23m`
}
import { app, config } from '@stacksjs/config'
// Local relative import — see drivers/mysql.ts for the cycle-deadlock rationale.
import { db, SQLITE_BOOTSTRAP_PRAGMAS } from '../utils'
import { ok } from '@stacksjs/error-handling'
import { sqliteFilePath } from './sqlite-path'
// Deep import to the leaf orm/utils file — see drivers/helpers.ts for why
// we go around the orm barrel.
import { fetchOtherModelRelations, getModelName, getPivotTables, getTableName } from '@stacksjs/model-meta'
import { path } from '@stacksjs/path'
import { fs, globSync } from '@stacksjs/storage'
import { snakeCase } from '@stacksjs/strings'
// Import from `./helpers` (not `.`) to avoid re-entering the drivers
// barrel — see `./helpers.ts` for the cycle-deadlock rationale.
import {
  arrangeColumns,
  checkPivotMigration,
  deleteFrameworkModels,
  deleteMigrationFiles,
  fetchTables,
  findDifferingKeys,
  getLastMigrationFields,
  getLikeableForeignKey,
  getUpvoteTableName,
  isArrayEqual,
  mapFieldTypeToColumnType,
  pluckChanges,
} from './helpers'
import { dropCommonTables } from './defaults/traits'

export async function resetSqliteDatabase(): Promise<Result<string, never>> {
  await deleteFrameworkModels()
  await deleteMigrationFiles()
  await dropSqliteTables()

  return ok('All tables dropped successfully!')
}

/**
 * Configure SQLite for the Stacks workload. Idempotent — the pragmas are
 * cheap to re-apply, but each one is a no-op once set so repeated calls
 * during dev hot-reload don't accumulate state.
 *
 * Connection bootstrap now applies SQLITE_BOOTSTRAP_PRAGMAS automatically
 * inside @stacksjs/query-builder's wrapped `createQueryBuilder`
 * (stacksjs/stacks#1951); this export remains for explicit re-application.
 * See the shared list in @stacksjs/query-builder for what each pragma does
 * and why it must be set per connection.
 */
export async function configureSqlitePragmas(): Promise<void> {
  try {
    for (const pragma of SQLITE_BOOTSTRAP_PRAGMAS)
      await db.unsafe(pragma).execute()
  }
  catch (err) {
    log.debug(`[sqlite] Failed to apply pragmas: ${(err as Error).message}`)
  }
}

export async function dropSqliteTables(): Promise<void> {
  const userModelFiles = globSync([path.userModelsPath('*.ts'), path.defaultsPath('app/Models/**/*.ts')], { absolute: true })
  const tables = await fetchTables()

  // Validate table names are simple identifiers before splicing into raw SQL.
  // Same defense-in-depth pattern as the MySQL driver — names come from
  // information_schema today, but a future caller might pass user input.
  const safeName = /^[a-z_][\w]*$/i

  // Disable FK checks for the duration of the drop so we don't have to
  // topo-sort the table list. SQLite keeps this off until pragma is reset.
  await db.unsafe('PRAGMA foreign_keys = OFF').execute()
  try {
    for (const table of tables) {
      if (!safeName.test(table)) throw new Error(`[sqlite] Refusing to drop table with unsafe name: ${table}`)
      await db.unsafe(`DROP TABLE IF EXISTS "${table}"`).execute()
    }
    await db.unsafe('DROP TABLE IF EXISTS "migrations"').execute()
    await dropCommonTables()

    for (const userModel of userModelFiles) {
      const userModelPath = (await import(userModel)).default
      const pivotTables = await getPivotTables(userModelPath, userModel)

      for (const pivotTable of pivotTables) {
        if (!safeName.test(pivotTable.table)) throw new Error(`[sqlite] Refusing to drop pivot table with unsafe name: ${pivotTable.table}`)
        await db.unsafe(`DROP TABLE IF EXISTS "${pivotTable.table}"`).execute()
      }
    }

    // Then whatever the database still holds. The lists above come from the
    // models, so a table only a migration creates (a hand-written
    // `usage_counters`, a framework service table) outlived "drop all
    // tables", and the migration's `CREATE TABLE IF NOT EXISTS` kept its rows.
    // Virtual tables go first: dropping one removes its shadow tables.
    for (const virtualOnly of [true, false]) {
      const remaining = await db.unsafe(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND ${virtualOnly ? '' : 'NOT '}(sql LIKE 'CREATE VIRTUAL TABLE%')`,
      ).execute() as unknown as Array<{ name: string }>
      for (const { name } of remaining)
        await db.unsafe(`DROP TABLE IF EXISTS "${name.replaceAll('"', '""')}"`).execute()
    }
  }
  finally {
    await db.unsafe('PRAGMA foreign_keys = ON').execute()
  }
}

/** The SQLite file the configured connection uses, which is the one a reset must act on. */
export function fetchSqliteFile(): string {
  const configured = (config.database?.connections as { sqlite?: { database?: string } } | undefined)?.sqlite?.database
  return sqliteFilePath(configured, path.projectPath(), app.env === 'testing' ? 'database/stacks_testing.sqlite' : undefined)
}

export function fetchTestSqliteFile(): string {
  return path.userDatabasePath('stacks_testing.sqlite')
}

export async function generateSqliteMigration(modelPath: string): Promise<void> {
  const model = (await import(modelPath)).default as Model
  const fileName = path.basename(modelPath)
  const tableName = await getTableName(model, modelPath)

  const fieldsString = JSON.stringify(model.attributes, null, 2) // Pretty print the JSON
  const copiedModelPath = path.frameworkPath(`cache/models/${fileName}`)

  let haveFieldsChanged = false

  // if the file exists, we need to check if the fields have changed
  if (fs.existsSync(copiedModelPath)) {
    log.debug(`Fields have already been generated for ${tableName}`)

    const previousFields = await getLastMigrationFields(fileName)
    const previousFieldsString = JSON.stringify(previousFields, null, 2) // Convert to string for comparison

    if (previousFieldsString === fieldsString) {
      log.debug(`Fields have not changed for ${tableName}`)
      return
    }

    haveFieldsChanged = true
    log.debug(`Fields have changed for ${tableName}`)
  }
  else {
    log.debug(`Fields have not been generated for ${tableName}`)
  }

  // store the fields of the model to a file
  await Bun.$`mkdir -p ${path.frameworkPath('cache/models')} && cp ${modelPath} ${copiedModelPath}`

  // if the fields have changed, we need to create a new update migration
  // if the fields have not changed, we need to migrate the table

  // we need to check if this tableName has already been migrated
  const hasBeenMigrated = false

  log.debug(`Has ${tableName} been migrated? ${hasBeenMigrated}`)

  if (haveFieldsChanged)
    await createAlterTableMigration(modelPath)
  else await createTableMigration(modelPath)
}

export async function copyModelFiles(modelPath: string): Promise<void> {
  const model = (await import(modelPath)).default as Model
  const fileName = path.basename(modelPath)
  const tableName = await getTableName(model, modelPath)

  const fieldsString = JSON.stringify(model.attributes, null, 2) // Pretty print the JSON
  const copiedModelPath = path.frameworkPath(`cache/models/${fileName}`)

  // if the file exists, we need to check if the fields have changed
  if (fs.existsSync(copiedModelPath)) {
    log.debug(`Fields have already been generated for ${tableName}`)

    const previousFields = await getLastMigrationFields(fileName)
    const previousFieldsString = JSON.stringify(previousFields, null, 2) // Convert to string for comparison

    if (previousFieldsString === fieldsString) {
      log.debug(`Fields have not changed for ${tableName}`)
      return
    }
  }

  // store the fields of the model to a file
  await Bun.$`mkdir -p ${path.frameworkPath('cache/models')} && cp ${modelPath} ${copiedModelPath}`
}

async function createTableMigration(modelPath: string) {
  log.debug('createTableMigration modelPath:', modelPath)

  const model = (await import(modelPath)).default as Model
  const tableName = getTableName(model, modelPath)
  const modelName = getModelName(model, modelPath)

  const twoFactorEnabled
    = model.traits?.useAuth && typeof model.traits.useAuth !== 'boolean' ? model.traits.useAuth.useTwoFactor : false

  await createPivotTableMigration(model, modelPath)
  const otherModelRelations = await fetchOtherModelRelations(modelName)

  const useTimestamps = model?.traits?.useTimestamps ?? model?.traits?.timestampable ?? true
  const useSocials = model?.traits?.useSocials && Array.isArray(model.traits.useSocials) && model.traits.useSocials.length > 0
  // The typed forms are `boolean | LikeableOptions` — neither is an array,
  // so requiring a non-empty array meant no typed model could ever get a
  // pivot while the runtime trait activates for any truthy value
  // (stacksjs/stacks#1954). Legacy empty arrays stay a no-op.
  const useLikeable = Array.isArray(model?.traits?.likeable) ? model.traits.likeable.length > 0 : Boolean(model?.traits?.likeable)
  const useSoftDeletes = model?.traits?.useSoftDeletes ?? model?.traits?.softDeletable ?? false

  const usePasskey = (typeof model.traits?.useAuth === 'object' && model.traits.useAuth.usePasskey) ?? false
  const useBillable = model.traits?.billable || false
  const useUuid = model.traits?.useUuid || false

  let migrationContent = `import type { Database } from '@stacksjs/database'\n`
  migrationContent += `import { sql } from '@stacksjs/database'\n\n`
  // eslint-disable-next-line pickier/no-unused-vars -- `db` is the parameter name in the generated migration's exported `up()`, not in this scope
  migrationContent += `export async function up(db: Database<any>) {\n`
  migrationContent += `  await db.schema\n`
  migrationContent += `    .createTable('${tableName}')\n`
  migrationContent += `    .addColumn('id', 'integer', col => col.primaryKey().autoIncrement())\n`

  if (useUuid)
    migrationContent += `    .addColumn('uuid', 'text')\n`

  if (useSocials) {
    const socials = model.traits?.useSocials || []

    if (socials.includes('google'))
      migrationContent += `    .addColumn('google_id', 'text')\n`
    if (socials.includes('github'))
      migrationContent += `    .addColumn('github_id', 'text')\n`
    if (socials.includes('apple'))
      migrationContent += `    .addColumn('apple_id', 'text')\n`
    if (socials.includes('twitter'))
      migrationContent += `    .addColumn('twitter_id', 'text')\n`
    if (socials.includes('facebook'))
      migrationContent += `    .addColumn('facebook_id', 'text')\n`
  }

  for (const [fieldName, options] of arrangeColumns(model.attributes)) {
    const fieldOptions = options as Attribute
    const fieldNameFormatted = snakeCase(fieldName)

    const columnType = mapFieldTypeToColumnType(fieldOptions.validation?.rule, 'sqlite', fieldOptions.type)
    migrationContent += `    .addColumn('${fieldNameFormatted}', ${columnType}`

    const isRequired = fieldOptions.validation?.rule.isRequired

    if (isRequired || fieldOptions.unique || fieldOptions.default !== undefined) {
      migrationContent += `, col => col`
      if (isRequired)
        migrationContent += `.notNull()`
      if (fieldOptions.unique)
        migrationContent += `.unique()`
      if (fieldOptions.default !== undefined) {
        if (typeof fieldOptions.default === 'string')
          migrationContent += `.defaultTo('${fieldOptions.default}')`
        else if (fieldOptions.default === null)
          migrationContent += `.defaultTo(null)`
        else
          migrationContent += `.defaultTo(${fieldOptions.default})`
      }
      migrationContent += ``
    }

    migrationContent += `)\n`
  }

  if (twoFactorEnabled !== false && twoFactorEnabled)
    migrationContent += `    .addColumn('two_factor_secret', 'text')\n`

  if (useBillable)
    migrationContent += `    .addColumn('stripe_id', 'text')\n`

  if (useSoftDeletes)
    migrationContent += `    .addColumn('deleted_at', 'timestamp')\n`

  if (usePasskey)
    migrationContent += `    .addColumn('public_passkey', 'text')\n`

  if (otherModelRelations?.length) {
    for (const modelRelation of otherModelRelations) {
      if (!modelRelation.foreignKey)
        continue

      migrationContent += `    .addColumn('${modelRelation.foreignKey}', 'integer', (col) =>
        col.references('${modelRelation.relationTable}.id').onDelete('cascade')
      ) \n`
    }
  }

  // Append created_at and updated_at columns if useTimestamps is true
  if (useTimestamps) {
    migrationContent
      += '    .addColumn(\'created_at\', \'timestamp\', col => col.notNull().defaultTo(sql`CURRENT_TIMESTAMP`))\n'
    migrationContent += '    .addColumn(\'updated_at\', \'timestamp\')\n'
  }

  // Add execute() after all columns are defined
  migrationContent += `    .execute()\n\n`

  if (otherModelRelations?.length) {
    for (const modelRelation of otherModelRelations) {
      if (!modelRelation.foreignKey)
        continue

      migrationContent += generateForeignKeyIndexSQL(tableName, modelRelation.foreignKey)
    }
  }

  // Add composite indexes if defined
  if (model.indexes?.length) {
    migrationContent += '\n'
    for (const index of model.indexes) {
      migrationContent += generateIndexCreationSQL(tableName, index)
    }
  }

  migrationContent += generatePrimaryKeyIndexSQL(tableName)

  // Add upvote table if useLikeable is enabled
  if (useLikeable) {
    const upvoteTable = getUpvoteTableName(model, tableName)
    if (upvoteTable) {
      // Singular FK — must match the runtime trait default or like()
      // can't write to the generated table (see getLikeableForeignKey).
      const foreignKey = getLikeableForeignKey(model, tableName)
      migrationContent += `\n  // Create upvote table\n`
      migrationContent += `  await db.schema\n`
      migrationContent += `    .createTable('${upvoteTable}')\n`
      migrationContent += `    .addColumn('id', 'integer', col => col.primaryKey().autoIncrement())\n`
      migrationContent += `    .addColumn('${foreignKey}', 'integer', col => col.notNull())\n`
      migrationContent += `    .addColumn('user_id', 'integer', col => col.notNull())\n`
      migrationContent += `    .addColumn('created_at', 'timestamp', col => col.notNull().defaultTo(sql\`CURRENT_TIMESTAMP\`))\n`
      migrationContent += `    .addColumn('updated_at', 'timestamp')\n`
      migrationContent += `    .execute()\n\n`
      migrationContent += `  // Add indexes for upvote table\n`
      migrationContent += `  await db.schema.createIndex('${upvoteTable}_${foreignKey}_index').on('${upvoteTable}').column('${foreignKey}').execute()\n`
      // Composite UNIQUE (user_id, fk) — backs the trait's idempotent
      // like(): duplicate inserts throw SQLITE_CONSTRAINT_UNIQUE and the
      // catch returns the existing row instead of double-counting.
      migrationContent += `  await db.schema.createIndex('${upvoteTable}_user_${foreignKey}_unique').on('${upvoteTable}').columns(['user_id', '${foreignKey}']).unique().execute()\n`
      migrationContent += `  await db.schema.createIndex('${upvoteTable}_id_index').on('${upvoteTable}').column('id').execute()\n`
    }
  }

  migrationContent += `}\n`

  const timestamp = new Date().getTime().toString()
  const migrationFileName = `${timestamp}-create-${tableName}-table.ts`
  const migrationFilePath = path.userMigrationsPath(migrationFileName)

  await Bun.write(migrationFilePath, migrationContent)

  log.success(`Created migration: ${italic(migrationFileName)}`)
}

async function createPivotTableMigration(model: Model, modelPath: string) {
  const pivotTables = await getPivotTables(model, modelPath)

  if (!pivotTables.length)
    return

  for (const pivotTable of pivotTables) {
    const hasBeenMigrated = await checkPivotMigration(pivotTable.table)

    if (hasBeenMigrated)
      return

    let migrationContent = `import type { Database } from '@stacksjs/database'\n`
    migrationContent += `import { sql } from '@stacksjs/database'\n\n`
    // eslint-disable-next-line pickier/no-unused-vars -- `db` is the parameter name in the generated migration's exported `up()`, not in this scope
    migrationContent += `export async function up(db: Database<any>) {\n`
    migrationContent += `  await db.schema\n`
    migrationContent += `    .createTable('${pivotTable.table}')\n`
    migrationContent += `    .addColumn('id', 'integer', col => col.primaryKey().autoIncrement())\n`
    migrationContent += `    .addColumn('${pivotTable.firstForeignKey}', 'integer')\n`
    migrationContent += `    .addColumn('${pivotTable.secondForeignKey}', 'integer')\n`
    migrationContent += `    .addColumn('created_at', 'timestamp', col => col.defaultTo(sql.raw('CURRENT_TIMESTAMP')))\n`
    migrationContent += `    .execute()\n`
    migrationContent += `    }\n`

    const timestamp = new Date().getTime().toString()
    const migrationFileName = `${timestamp}-create-${pivotTable.table}-table.ts`

    const migrationFilePath = path.userMigrationsPath(migrationFileName)

    await Bun.write(migrationFilePath, migrationContent)

    log.success(`Created pivot migration: ${migrationFileName}`)
  }
}

async function createAlterTableMigration(modelPath: string) {
  const model = (await import(modelPath)).default as Model
  const modelName = getModelName(model, modelPath)
  const tableName = getTableName(model, modelPath)
  let hasChanged = false

  // Get the previous model to compare indexes
  const oldModelPath = path.frameworkPath(`cache/models/${modelName}.ts`)
  const oldModel = (await import(oldModelPath)).default as Model

  // Assuming you have a function to get the fields from the last migration
  const lastMigrationFields = await getLastMigrationFields(modelName)
  const lastFields = lastMigrationFields ?? {}
  const currentFields = model.attributes as AttributesElements

  // Determine fields to add and remove
  const changes = pluckChanges(Object.keys(lastFields), Object.keys(currentFields))
  const fieldsToAdd = changes?.added || []
  const fieldsToRemove = changes?.removed || []

  let migrationContent = `import type { Database } from '@stacksjs/database'\n`
  migrationContent += `import { sql } from '@stacksjs/database'\n\n`
  // eslint-disable-next-line pickier/no-unused-vars -- `db` is the parameter name in the generated migration's exported `up()`, not in this scope
  migrationContent += `export async function up(db: Database<any>) {\n`

  if (fieldsToAdd.length || fieldsToRemove.length) {
    hasChanged = true
    migrationContent += `  await db.schema.alterTable('${tableName}')\n`
  }

  const fieldValidations = findDifferingKeys(lastFields, currentFields)

  for (const fieldValidation of fieldValidations) {
    hasChanged = true
    const fieldNameFormatted = snakeCase(fieldValidation.key)
    migrationContent += `await sql\`
        ALTER TABLE ${tableName}
        MODIFY COLUMN ${fieldNameFormatted} TEXT
      \`.execute(db)\n\n`
  }

  // Add new fields
  for (const fieldName of fieldsToAdd) {
    const options = currentFields[fieldName] as Attribute
    const columnType = mapFieldTypeToColumnType(options.validation?.rule, 'sqlite', options.type)
    const formattedFieldName = snakeCase(fieldName)
    const isRequired = options.validation?.rule.isRequired

    migrationContent += `    .addColumn('${formattedFieldName}', ${columnType}`

    // Check if there are configurations that require the lambda function
    if (isRequired || options.unique || options.default !== undefined) {
      migrationContent += `, col => col`
      if (isRequired)
        migrationContent += `.notNull()`
      if (options.unique)
        migrationContent += `.unique()`
      if (options.default !== undefined) {
        if (typeof options.default === 'string')
          migrationContent += `.defaultTo('${options.default}')`
        else if (options.default === null)
          migrationContent += `.defaultTo(null)`
        else
          migrationContent += `.defaultTo(${options.default})`
      }
      migrationContent += ``
    }

    migrationContent += `)\n\n`
  }

  // Remove fields that no longer exist
  for (const fieldName of fieldsToRemove) migrationContent += `    .dropColumn('${fieldName}')\n`

  if (fieldsToAdd.length || fieldsToRemove.length)
    migrationContent += `    .execute();\n`

  const lastFieldOrder = Object.values(lastFields).map(attr => attr.order)
  const currentFieldOrder = Object.values(currentFields).map(attr => attr.order)

  if (!isArrayEqual(lastFieldOrder, currentFieldOrder)) {
    hasChanged = true
    migrationContent += reArrangeColumns(model.attributes, tableName)
  }

  // Handle index changes
  const oldIndexes = oldModel.indexes || []
  const newIndexes = model.indexes || []

  // Drop removed indexes
  for (const oldIndex of oldIndexes) {
    if (!newIndexes.find(newIndex => newIndex.name === oldIndex.name)) {
      hasChanged = true
      migrationContent += `  await db.schema.dropIndex('${oldIndex.name}').execute()\n`
    }
  }

  // Add new indexes
  for (const newIndex of newIndexes) {
    if (!oldIndexes.find(oldIndex => oldIndex.name === newIndex.name)) {
      hasChanged = true
      migrationContent += generateIndexCreationSQL(tableName, newIndex)
    }
  }

  migrationContent += `}\n`

  const timestamp = new Date().getTime().toString()
  const migrationFileName = `${timestamp}-update-${tableName}-table.ts`
  const migrationFilePath = path.userMigrationsPath(migrationFileName)

  if (hasChanged) {
    await Bun.write(migrationFilePath, migrationContent)
    log.success(`Created migration: ${italic(migrationFileName)}`)
  }
}

function reArrangeColumns(attributes: AttributesElements | undefined, tableName: string): string {
  const fields = arrangeColumns(attributes)
  let migrationContent = ''

  let previousField = ''
  for (const [fieldName] of fields) {
    const fieldNameFormatted = snakeCase(fieldName)

    if (previousField) {
      migrationContent += `await sql\`
        ALTER TABLE ${tableName}
        MODIFY COLUMN ${fieldNameFormatted} TEXT NOT NULL AFTER ${snakeCase(previousField)};
      \`.execute(db)\n\n`
    }

    previousField = fieldNameFormatted
  }

  return migrationContent
}

export function generateIndexCreationSQL(
  tableName: string,
  index: { name: string, columns: string[], unique?: boolean, where?: string },
): string {
  // Partial / multi-column unique indexes (stacksjs/stacks#1943) — emit
  // raw SQL via `db.unsafe(...)` so we don't have to thread kysely's
  // `sql` template tag into every generated migration's imports just
  // to express a WHERE clause.
  if (index.unique || index.where) {
    const unique = index.unique ? 'UNIQUE ' : ''
    const cols = index.columns.map(col => snakeCase(col)).join(', ')
    const whereClause = index.where ? ` WHERE ${index.where}` : ''
    return `  await db.unsafe(\`CREATE ${unique}INDEX IF NOT EXISTS "${index.name}" ON "${tableName}" (${cols})${whereClause}\`).execute()\n`
  }
  const columnsStr = index.columns.map(col => `\`${snakeCase(col)}\``).join(', ')
  return `  await db.schema.createIndex('${index.name}').on('${tableName}').columns([${columnsStr}]).execute()\n`
}

function generatePrimaryKeyIndexSQL(tableName: string): string {
  return `  await db.schema.createIndex('${tableName}_id_index').on('${tableName}').column('id').execute()\n`
}

function generateForeignKeyIndexSQL(tableName: string, foreignKey: string): string {
  return `  await db.schema.createIndex('${tableName}_${foreignKey}_index').on('${tableName}').column(\`${foreignKey}\`).execute()\n\n`
}
