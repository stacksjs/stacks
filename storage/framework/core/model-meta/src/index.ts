import type { Validator } from '@stacksjs/ts-validation'
import type {
  Attribute,
  AttributesElements,
  BaseBelongsToMany,
  BaseHasOneThrough,
  FieldArrayElement,
  Model,
  ModelElement,
  ModelNames,
  MorphOne,
  Relation,
  RelationConfig,
  TableNames,
} from '@stacksjs/types'
import * as fs from 'node:fs'
import { path } from '@stacksjs/path'
import { globSync } from '@stacksjs/storage/glob'
import { plural, singular, snakeCase } from '@stacksjs/strings'

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

type ModelPath = string
type LegacyBelongsToMany = ModelNames | BaseBelongsToMany<ModelNames>

function normalizedBelongsToMany(model: Model): Array<{ relationName: string, relation: LegacyBelongsToMany }> {
  const declared = model.belongsToMany

  if (!declared)
    return []

  if (Array.isArray(declared)) {
    return declared.map(relation => ({
      relationName: typeof relation === 'string' ? snakeCase(relation) : snakeCase(String(relation?.model ?? '')),
      relation,
    }))
  }

  return Object.entries(declared).map(([relationName, relation]) => {
    if (typeof relation === 'string')
      return { relationName, relation }

    return {
      relationName,
      relation: {
        model: relation.model,
        pivotTable: relation.table,
        firstForeignKey: relation.foreignKey,
        secondForeignKey: relation.relatedKey,
      },
    }
  })
}

function normalizeMorphRelations(declared: unknown): Array<ModelNames | MorphOne<ModelNames>> {
  if (!declared)
    return []
  if (typeof declared === 'string')
    return [declared as ModelNames]
  if (Array.isArray(declared))
    return declared

  if (typeof declared === 'object' && declared !== null) {
    if ('model' in declared)
      return [declared as MorphOne<ModelNames>]

    return Object.entries(declared as Record<string, string | MorphOne<ModelNames>>).map(([morphName, value]) => {
      if (typeof value === 'string')
        return { model: value as ModelNames, morphName }

      return { ...value, morphName: value?.morphName || morphName }
    })
  }

  return []
}

export async function modelTableName(model: Model | ModelPath): Promise<string> {
  if (typeof model === 'string') {
    model = (await import(model)).default as Model
  }

  return model.table ?? snakeCase(plural(model?.name || ''))
}

export function getModelName(model: Model, modelPath: string): string {
  if (model.name)
    return model.name

  const baseName = path.basename(modelPath)

  return baseName.replace(/\.ts$/, '')
}

export function getTableName(model: Model, modelPath: string): TableNames {
  if (model.table)
    return model.table as TableNames

  return snakeCase(plural(getModelName(model, modelPath))) as TableNames
}

export function getPivotTableName(formattedModelName: string, modelRelationTable: string): string {
  const tables = [formattedModelName, modelRelationTable]
  tables.sort()
  return tables.join('_')
}

function normalizeThroughRelations(declared: unknown): Array<ModelNames | BaseHasOneThrough<ModelNames>> {
  if (!declared)
    return []
  if (typeof declared === 'string')
    return [declared as ModelNames]
  if (Array.isArray(declared))
    return declared

  if (typeof declared === 'object' && declared !== null) {
    const obj = declared as Record<string, unknown>
    if ('model' in obj || 'target' in obj) {
      return [{
        ...obj,
        model: (obj.model ?? obj.target) as ModelNames,
      } as BaseHasOneThrough<ModelNames>]
    }

    return Object.entries(obj).map(([relationName, value]) => {
      if (typeof value === 'string')
        return value as ModelNames

      const entry = (value && typeof value === 'object') ? value as Record<string, unknown> : {}
      return {
        ...entry,
        model: (entry.model ?? entry.target ?? '') as ModelNames,
        relationName: (typeof entry.relationName === 'string' && entry.relationName) ? entry.relationName : relationName,
      } as BaseHasOneThrough<ModelNames>
    })
  }

  return []
}

export function hasRelations(obj: object, key: string): boolean {
  if (obj === null || typeof obj !== 'object')
    return false

  return Object.prototype.hasOwnProperty.call(obj, key)
}

export async function getRelations(model: Model, modelName: string): Promise<RelationConfig[]> {
  const relationships = []

  if (model.hasOne) {
    for (const relationInstance of model.hasOne) {
      relationships.push(await processHasOneAndMany(relationInstance, model, modelName, 'hasOne'))
    }
  }

  if (model.hasMany) {
    for (const relationInstance of model.hasMany) {
      relationships.push(await processHasOneAndMany(relationInstance, model, modelName, 'hasMany'))
    }
  }

  if (model.belongsTo) {
    for (const relationInstance of model.belongsTo) {
      relationships.push(await processHasOneAndMany(relationInstance, model, modelName, 'belongsTo'))
    }
  }

  if (model.hasOneThrough) {
    for (const relationInstance of normalizeThroughRelations(model.hasOneThrough)) {
      relationships.push(await processHasThrough(relationInstance, model, modelName, 'hasOneThrough'))
    }
  }

  // hasManyThrough — pre-fix this declaration was accepted in `ModelOptions`
  // but `getRelations` had no branch for it, so `.with('comments')` on a
  // post that declared `hasManyThrough: { comments: { through: 'User',
  // target: 'Comment' } }` silently no-op'd. Same shape as hasOneThrough,
  // wired through the same processor.
  if (model.hasManyThrough) {
    for (const relationInstance of normalizeThroughRelations(model.hasManyThrough)) {
      relationships.push(await processHasThrough(relationInstance, model, modelName, 'hasManyThrough'))
    }
  }

  if (model.belongsToMany) {
    for (const { relationName, relation: relationInstance } of normalizedBelongsToMany(model)) {
      relationships.push(await processBelongsToMany(relationInstance, model, modelName, 'belongsToMany', relationName))
    }
  }

  if (model.morphOne) {
    for (const relationInstance of normalizeMorphRelations(model.morphOne)) {
      relationships.push(await processMorphOne(relationInstance, model, modelName, 'morphOne'))
    }
  }

  // morphMany has the same on-disk shape as morphOne (single related row vs
  // many is a runtime-cardinality concern, not a schema concern). Reuse the
  // morphOne processor — the relationship name on the resulting config
  // distinguishes the two for downstream eager-load logic.
  if (model.morphMany) {
    for (const relationInstance of normalizeMorphRelations(model.morphMany)) {
      relationships.push(await processMorphOne(relationInstance, model, modelName, 'morphMany'))
    }
  }

  // morphTo is the inverse — the model carries `<morph>_type` and
  // `<morph>_id` columns and resolves to whatever model `<morph>_type`
  // names. We don't know the target model statically, so emit a config
  // entry with the morph name and let the eager-loader resolve at runtime.
  if (model.morphTo) {
    const morphTo = model.morphTo as unknown
    const morphEntries = Array.isArray(morphTo)
      ? morphTo
      : typeof morphTo === 'string'
        ? [{ name: morphTo }]
        : morphTo === true
          ? [{}]
          : (typeof morphTo === 'object' && morphTo !== null ? [morphTo] : [])

    for (const entry of morphEntries) {
      relationships.push(processMorphTo(entry, model, modelName))
    }
  }

  // morphToMany / morphedByMany — polymorphic many-to-many. The two are
  // mirror images: if Post `morphToMany`s Tag through `taggable`, then Tag
  // `morphedByMany`s Post through the same pivot. We emit a relation
  // config keyed on the relation type so the eager-loader can pick the
  // right join shape.
  if (model.morphToMany) {
    const items = Array.isArray(model.morphToMany) ? model.morphToMany : [model.morphToMany]

    for (const relationInstance of items) {
      relationships.push(processPolymorphicPivot(relationInstance, model, modelName, 'morphToMany'))
    }
  }

  if (model.morphedByMany) {
    const items = Array.isArray(model.morphedByMany) ? model.morphedByMany : [model.morphedByMany]

    for (const relationInstance of items) {
      relationships.push(processPolymorphicPivot(relationInstance, model, modelName, 'morphedByMany'))
    }
  }

  return relationships
}

/**
 * Build a RelationConfig for a `morphTo` declaration. Unlike `morphOne` /
 * `morphMany`, the related model isn't known at definition time — the
 * row's `<morph>_type` column names it at runtime. We emit a config with
 * the morph column names so the eager-loader can resolve dynamically.
 */
function processMorphTo(relationInstance: unknown, model: Model, modelName: string): RelationConfig {
  const rec = (relationInstance && typeof relationInstance === 'object')
    ? relationInstance as { name?: unknown, type?: unknown, id?: unknown }
    : undefined
  const morphName = rec?.name
    ? String(rec.name)
    : `${snakeCase(modelName)}able`
  const typeColumn = (typeof rec?.type === 'string' && rec.type) || `${morphName}_type`
  const idColumn = (typeof rec?.id === 'string' && rec.id) || `${morphName}_id`

  return {
    relationship: 'morphTo',
    model: '', // resolved at runtime from <morph>_type
    table: '' as TableNames,
    relationTable: '' as TableNames,
    foreignKey: idColumn,
    modelKey: typeColumn,
    relationName: morphName,
    relationModel: modelName,
    throughModel: '',
    throughForeignKey: '',
    pivotForeign: '',
    pivotKey: '',
    pivotTable: '' as TableNames,
  }
}

/**
 * Polymorphic pivot relations (`morphToMany` and its inverse
 * `morphedByMany`). Both share the same pivot-shape — `(target_id,
 * target_type, related_id)` — but the join direction differs. The
 * relation's name field captures which side the model is on so the
 * eager-loader can pick the right column pair.
 *
 * The pivot table defaults to `<morphName>` (e.g. `taggable` for tags),
 * with `<morphName>_id` and `<morphName>_type` as the polymorphic
 * columns; callers can override via the relation declaration object.
 */
function processPolymorphicPivot(
  relationInstance: unknown,
  model: Model,
  modelName: string,
  relation: 'morphToMany' | 'morphedByMany',
): RelationConfig {
  const rec = (typeof relationInstance === 'object' && relationInstance !== null)
    ? relationInstance as { model?: unknown, morphName?: unknown, pivotTable?: unknown, id?: unknown, type?: unknown }
    : undefined
  const relationModel = rec ? String(rec.model || '') : String(relationInstance)
  const morphName = rec?.morphName
    ? String(rec.morphName)
    : `${snakeCase(modelName)}able`
  const pivotTable = rec?.pivotTable
    ? String(rec.pivotTable)
    : morphName
  const idColumn = (typeof rec?.id === 'string' && rec.id) || `${morphName}_id`
  const typeColumn = (typeof rec?.type === 'string' && rec.type) || `${morphName}_type`

  return {
    relationship: relation,
    model: relationModel,
    table: '' as TableNames, // resolved during eager-load via target_type
    relationTable: '' as TableNames,
    foreignKey: idColumn,
    modelKey: typeColumn,
    relationName: morphName,
    relationModel: modelName,
    throughModel: '',
    throughForeignKey: '',
    pivotForeign: idColumn,
    pivotKey: typeColumn,
    pivotTable: pivotTable as TableNames,
  }
}

async function loadModels(modelName: string, relationModel: string): Promise<{ modelRelation: Model, modelPath: string, modelRelationPath: string }> {
  const modelRelationPath = findUserModel(`${relationModel}.ts`)
  const userModelPath = findUserModel(`${modelName}.ts`)
  const coreModelPath = findCoreModel(`${modelName}.ts`)
  const coreModelRelationPath = findCoreModel(`${relationModel}.ts`)

  if (!modelRelationPath && !coreModelRelationPath)
    throw new Error(`Model not found: ${relationModel}`)

  if (!userModelPath && !coreModelPath)
    throw new Error(`Model not found: ${modelName}`)

  let modelRelation: Model

  try {
    if (fs.existsSync(modelRelationPath))
      modelRelation = (await import(modelRelationPath)).default as Model
    else
      modelRelation = (await import(coreModelRelationPath)).default as Model
  }
  catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown error'
    throw new Error(`Failed to load model: ${relationModel}. Error: ${message}`)
  }

  const modelPath = fs.existsSync(userModelPath) ? userModelPath : coreModelPath

  return {
    modelRelation,
    modelPath,
    modelRelationPath: fs.existsSync(modelRelationPath) ? modelRelationPath : coreModelRelationPath,
  }
}

async function processHasThrough(relationInstance: ModelNames | BaseHasOneThrough<ModelNames>, model: Model, modelName: string, relation: string) {
  let relationModel = ''
  let relationName = ''
  let throughModel = ''
  let throughForeignKey = ''
  let declaredForeignKey = ''

  if (isString(relationInstance)) {
    relationModel = relationInstance
  }
  else {
    relationModel = relationInstance.model || (relationInstance as { target?: string }).target || ''
    relationName = relationInstance.relationName || ''
    throughModel = relationInstance.through || ''
    throughForeignKey = relationInstance.throughForeignKey || ''
    declaredForeignKey = relationInstance.foreignKey || ''
  }

  const { modelRelation, modelPath, modelRelationPath } = await loadModels(modelName, relationModel)

  const modelRelationTable = getTableName(modelRelation, modelRelationPath)
  const table = getTableName(model, modelPath)
  const modelRelationName = snakeCase(getModelName(modelRelation, modelRelationPath))
  const formattedModelName = snakeCase(modelName)
  const foreignKey = declaredForeignKey || `${formattedModelName}_id`

  const relationshipData: RelationConfig = {
    relationship: relation,
    model: relationModel,
    table: modelRelationTable as TableNames,
    relationTable: table as TableNames,
    foreignKey,
    modelKey: `${modelRelationName}_id`,
    relationName,
    relationModel: modelName,
    throughModel,
    throughForeignKey,
    pivotForeign: foreignKey,
    pivotKey: `${modelRelationName}_id`,
    pivotTable: table as TableNames,
  }

  return relationshipData
}

async function processBelongsToMany(relationInstance: ModelNames | BaseBelongsToMany<ModelNames>, model: Model, modelName: string, relation: string, relationName: string) {
  let relationModel = ''
  let pivotTable = ''
  let declaredFirstKey = ''
  let declaredSecondKey = ''

  const formattedModelName = snakeCase(modelName)

  if (isString(relationInstance)) {
    relationModel = relationInstance
  }
  else {
    relationModel = relationInstance.model
    pivotTable = relationInstance.pivotTable || ''
    declaredFirstKey = relationInstance.firstForeignKey || ''
    declaredSecondKey = relationInstance.secondForeignKey || ''
  }

  const { modelRelation, modelPath, modelRelationPath } = await loadModels(modelName, relationModel)

  const modelRelationTable = getTableName(modelRelation, modelRelationPath)
  const table = getTableName(model, modelPath)
  const modelRelationName = snakeCase(getModelName(modelRelation, modelRelationPath))
  const foreignKey = declaredFirstKey || `${formattedModelName}_id`
  const modelKey = declaredSecondKey || `${modelRelationName}_id`

  const relationshipData: RelationConfig = {
    relationship: relation,
    model: relationModel,
    table: modelRelationTable as TableNames,
    relationTable: table as TableNames,
    foreignKey,
    modelKey,
    relationName,
    relationModel: modelName,
    throughModel: '',
    throughForeignKey: '',
    pivotForeign: foreignKey,
    pivotKey: modelKey,
    pivotTable: pivotTable as TableNames,
  }

  return relationshipData
}

async function processMorphOne(relationInstance: ModelNames | MorphOne<ModelNames>, model: Model, modelName: string, relation: string): Promise<RelationConfig> {
  let relationModel = ''
  let morphName = ''
  let typeColumn = ''
  let idColumn = ''

  if (isString(relationInstance)) {
    relationModel = relationInstance
    morphName = `${snakeCase(modelName)}able`
  }
  else {
    relationModel = relationInstance.model
    morphName = relationInstance.morphName || `${snakeCase(modelName)}able`
    typeColumn = relationInstance.type || `${morphName}_type`
    idColumn = relationInstance.id || `${morphName}_id`
  }

  const { modelRelation, modelPath, modelRelationPath } = await loadModels(modelName, relationModel)

  const modelRelationTable = getTableName(modelRelation, modelRelationPath)
  const table = getTableName(model, modelPath)

  const relationshipData: RelationConfig = {
    relationship: relation,
    model: relationModel,
    table: modelRelationTable as TableNames,
    relationTable: table as TableNames,
    foreignKey: idColumn || `${morphName}_id`,
    modelKey: typeColumn || `${morphName}_type`,
    relationName: morphName,
    relationModel: modelName,
    throughModel: '',
    throughForeignKey: '',
    pivotForeign: '',
    pivotKey: '',
    pivotTable: table as TableNames,
  }

  return relationshipData
}

async function processHasOneAndMany(relationInstance: ModelNames | Relation<ModelNames>, model: Model, modelName: string, relation: string) {
  let relationModel = ''
  let relationName = ''

  if (isString(relationInstance)) {
    relationModel = relationInstance
  }
  else {
    relationModel = relationInstance.model
    relationName = relationInstance.relationName || ''
  }

  const { modelRelation, modelPath, modelRelationPath } = await loadModels(modelName, relationModel)

  const modelRelationTable = getTableName(modelRelation, modelRelationPath)
  const table = getTableName(model, modelPath)
  const modelRelationName = snakeCase(getModelName(modelRelation, modelRelationPath))
  const formattedModelName = snakeCase(modelName)

  const declaredKey = typeof relationInstance === 'string' ? '' : relationInstance.foreignKey || ''

  const relationshipData: RelationConfig = {
    relationship: relation,
    model: relationModel,
    table: modelRelationTable as TableNames,
    relationTable: table as TableNames,
    foreignKey: declaredKey || `${formattedModelName}_id`,
    modelKey: `${modelRelationName}_id`,
    relationName,
    relationModel: modelName,
    throughModel: '',
    throughForeignKey: '',
    pivotForeign: `${formattedModelName}_id`,
    pivotKey: `${modelRelationName}_id`,
    pivotTable: table as TableNames,
  }

  if (relation === 'belongsTo') {
    /*
     * On a `belongsTo` the key lives on the DECLARING table, which is what
     * `modelKey` names - `foreignKey` describes the other direction and has
     * nothing to point at here, so it is blanked.
     *
     * Which means an entry's declared `foreignKey` belongs on `modelKey`, not
     * on `foreignKey`. Without this it was dropped entirely and the column was
     * always derived as `<related>_id`, while `deriveFkColumns` in
     * generate-database-schema.ts and `belongsToColumn` in
     * @stacksjs/database both honoured the declaration: the schema and the
     * generated types got `from_field_id`, and the ORM then read `field_id`, a
     * column no migration had ever created.
     *
     * It is also what makes two relations to the same model expressible. A
     * move from one field to another, an edge between two nodes, a transfer
     * between two accounts: both entries collapsed onto one `modelKey` and the
     * second silently shadowed the first.
     */
    relationshipData.foreignKey = ''

    if (declaredKey)
      relationshipData.modelKey = declaredKey
  }

  return relationshipData
}

export function getRelationType(relation: string): string {
  const belongToType = /belongs/
  const hasType = /has/
  const throughType = /Through/
  const morphType = /morph/

  if (throughType.test(relation))
    return 'throughType'

  if (belongToType.test(relation))
    return 'belongsType'

  if (hasType.test(relation))
    return 'hasType'

  if (morphType.test(relation))
    return 'morphType'

  return ''
}

export function getRelationCount(relation: string): string {
  const singularRe = /One/
  const pluralRe = /Many/

  if (pluralRe.test(relation))
    return 'many'

  if (singularRe.test(relation))
    return 'one'

  return ''
}

export async function getPivotTables(
  model: Model,
  modelPath: string,
): Promise<{ table: string, firstForeignKey?: string, secondForeignKey?: string }[]> {
  const pivotTable = []

  if ('belongsToMany' in model) {
    for (const { relation: belongsToManyRelation } of normalizedBelongsToMany(model)) {
      let modelRelation: Model | undefined
      let relationModelName: string

      if (typeof belongsToManyRelation === 'string') {
        relationModelName = belongsToManyRelation
      }
      else {
        relationModelName = belongsToManyRelation?.model ?? ''
      }

      if (!relationModelName)
        continue

      const modelRelationPath = findUserModel(`${relationModelName}.ts`)
      const coreModelRelationPath = findCoreModel(`${relationModelName}.ts`)
      const resolvedRelationPath = (modelRelationPath && fs.existsSync(modelRelationPath))
        ? modelRelationPath
        : (coreModelRelationPath && fs.existsSync(coreModelRelationPath) ? coreModelRelationPath : '')

      if (resolvedRelationPath)
        modelRelation = (await import(resolvedRelationPath)).default as Model | undefined

      const modelRelationTableName = modelRelation
        ? getTableName(modelRelation, resolvedRelationPath)
        : snakeCase(plural(relationModelName))
      const tableName = getTableName(model, modelPath)

      if (!tableName || !modelRelationTableName)
        continue

      const modelPrimaryKey = model.primaryKey || 'id'
      const relationPrimaryKey = modelRelation?.primaryKey || 'id'

      const firstForeignKey
        = typeof belongsToManyRelation === 'object' && belongsToManyRelation.firstForeignKey
          ? belongsToManyRelation.firstForeignKey
          : `${singular(tableName)}_${modelPrimaryKey}`

      const secondForeignKey
        = typeof belongsToManyRelation === 'object' && belongsToManyRelation.secondForeignKey
          ? belongsToManyRelation.secondForeignKey
          : `${singular(modelRelationTableName)}_${relationPrimaryKey}`

      pivotTable.push({
        table:
          (typeof belongsToManyRelation === 'object' && belongsToManyRelation.pivotTable
            ? belongsToManyRelation.pivotTable
            : undefined) ?? getPivotTableName(tableName, modelRelationTableName),
        firstForeignKey,
        secondForeignKey,
      })
    }

    return pivotTable
  }

  return []
}

export async function fetchOtherModelRelations(modelName?: string): Promise<RelationConfig[]> {
  const modelFiles = globSync([path.userModelsPath('*.ts'), path.defaultsPath('app/Models/**/*.ts')], { absolute: true })

  const modelRelations: RelationConfig[] = []

  for (let i = 0; i < modelFiles.length; i++) {
    const modelFileElement = modelFiles[i] as string

    const modelFile = await import(modelFileElement)
    const otherModel = modelFile?.default as Model | undefined

    if (!otherModel)
      continue

    const otherModelName = getModelName(otherModel, modelFileElement)

    if (modelName === otherModelName)
      continue

    const relations = await getRelations(otherModel, otherModelName)

    if (!relations.length)
      continue

    const matchingRelations = relations.filter((relation: RelationConfig) => relation.model === modelName)

    if (matchingRelations.length)
      modelRelations.push(...matchingRelations)
  }

  return modelRelations
}

export function getHiddenAttributes(attributes: AttributesElements | undefined): string[] {
  if (attributes === undefined)
    return []

  return Object.keys(attributes).filter((key) => {
    return attributes[key]?.hidden === true
  })
}

export function getGuardedAttributes(model: Model): string[] {
  const attributes = model.attributes

  if (attributes === undefined)
    return []

  return Object.keys(attributes)
    .filter((key) => {
      return attributes[key]?.guarded === true
    })
    .map(attribute => snakeCase(attribute))
}

export function getFillableAttributes(model: Model, otherModelRelations: RelationConfig[]): string[] {
  const attributes: AttributesElements = model.attributes ?? {}
  const additionalCols: string[] = []

  const useBillable = model.traits?.billable === true
  const authTrait = model.traits?.useAuth ?? model.traits?.authenticatable
  const usePasskey = authTrait !== null && typeof authTrait === 'object' ? Boolean(authTrait.usePasskey) : false
  const useUuid = model.traits?.useUuid === true

  if (useBillable)
    additionalCols.push('stripe_id')

  if (useUuid)
    additionalCols.push('uuid')

  if (usePasskey)
    additionalCols.push(...['two_factor_secret', 'public_key'])

  const foreignKeys = otherModelRelations.map(otherModelRelation => otherModelRelation.foreignKey).filter(Boolean)

  const combined = [
    ...Object.keys(attributes)
      .filter(key => attributes[key]?.fillable === true)
      .map(attribute => snakeCase(attribute)),
    ...additionalCols,
    ...foreignKeys,
  ]

  return Array.from(new Set(combined))
}

function extractAttributeRuleMap(code: string, fieldKeys: string[]): Map<string, string> {
  const map = new Map<string, string>()
  if (!code || fieldKeys.length === 0)
    return map

  const attrMatch = /\battributes\s*:\s*\{/.exec(code)
  if (!attrMatch)
    return map

  // Walk the top-level keys inside `attributes: { ... }` tracking brace depth
  let pos = attrMatch.index + attrMatch[0].length
  let depth = 1
  const keyPositions: Array<{ key: string, start: number, end: number }> = []

  while (pos < code.length && depth > 0) {
    const ch = code[pos]

    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch
      const startQuote = pos
      pos++

      while (pos < code.length) {
        if (code[pos] === '\\') {
          pos += 2
          continue
        }

        if (code[pos] === quote) {
          pos++
          break
        }

        pos++
      }

      if (depth === 1) {
        const afterQuote = code.slice(pos).match(/^\s*:\s*\{/)

        if (afterQuote) {
          const key = code.slice(startQuote + 1, pos - 1)
          const blockStart = pos + afterQuote[0].length
          let blockDepth = 1
          let blockPos = blockStart

          while (blockPos < code.length && blockDepth > 0) {
            const c = code[blockPos]

            if (c === '\'' || c === '"' || c === '`') {
              const q = c
              blockPos++

              while (blockPos < code.length) {
                if (code[blockPos] === '\\') {
                  blockPos += 2
                  continue
                }

                if (code[blockPos] === q) {
                  blockPos++
                  break
                }

                blockPos++
              }
              continue
            }

            if (c === '{') blockDepth++
            else if (c === '}') blockDepth--
            blockPos++
          }

          keyPositions.push({ key, start: blockStart, end: blockPos - 1 })
          pos = blockPos
          continue
        }
      }
      continue
    }

    if (ch === '/' && code[pos + 1] === '/') {
      while (pos < code.length && code[pos] !== '\n') pos++
      continue
    }

    if (ch === '/' && code[pos + 1] === '*') {
      pos += 2
      while (pos < code.length && !(code[pos] === '*' && code[pos + 1] === '/')) pos++
      pos += 2
      continue
    }

    if (depth === 1 && /[A-Za-z_$]/.test(ch ?? '')) {
      const identMatch = /^([A-Za-z_$][\w$]*)\s*:\s*\{/.exec(code.slice(pos))

      if (identMatch) {
        const key = identMatch[1]!
        const blockStart = pos + identMatch[0].length
        let blockDepth = 1
        let blockPos = blockStart

        while (blockPos < code.length && blockDepth > 0) {
          const c = code[blockPos]

          if (c === '\'' || c === '"' || c === '`') {
            const q = c
            blockPos++

            while (blockPos < code.length) {
              if (code[blockPos] === '\\') {
                blockPos += 2
                continue
              }

              if (code[blockPos] === q) {
                blockPos++
                break
              }

              blockPos++
            }
            continue
          }

          if (c === '{') blockDepth++
          else if (c === '}') blockDepth--
          blockPos++
        }

        keyPositions.push({ key, start: blockStart, end: blockPos - 1 })
        pos = blockPos
        continue
      }
    }

    if (ch === '{') depth++
    else if (ch === '}') depth--
    pos++
  }

  for (const entry of keyPositions) {
    const block = code.slice(entry.start, entry.end)
    const ruleMatch = /rule\s*:.*$/m.exec(block)
    if (ruleMatch)
      map.set(entry.key, ruleMatch[0])
  }

  return map
}

export async function extractFields(model: Model, modelFile: string): Promise<ModelElement[]> {
  const fields: AttributesElements = model.attributes ?? {}

  const fieldKeys = Object.keys(fields)
  const rules: string[] = []
  // Guard against the model file having been moved/deleted since the
  // generator ran. Bun.file().text() throws an opaque ENOENT in that
  // case; catching it lets us produce a useful "no rules extracted"
  // result instead of failing the whole migration codegen run.
  const file = Bun.file(modelFile)
  let code = ''

  try {
    if (await file.exists()) code = await file.text()
  }
  catch {
    code = ''
  }

  const hasAttributesBlock = /\battributes\s*:\s*\{/.test(code)
  const ruleMap = extractAttributeRuleMap(code, fieldKeys)

  if (!hasAttributesBlock) {
    const regex = /rule\s*:.*$/gm
    let match: RegExpExecArray | null
    match = regex.exec(code)

    while (match !== null) {
      rules.push(match[0])
      match = regex.exec(code)
    }
  }

  const input = fieldKeys.map((field, index) => {
    const fieldExist: Attribute | undefined = fields[field]
    let defaultValue: Attribute['default'] | null = null
    let uniqueValue = false
    let hiddenValue = false
    let fillableValue = false
    let requiredValue = false

    if (fieldExist) {
      defaultValue = fieldExist.default ?? null
      uniqueValue = fieldExist.unique || false
      hiddenValue = fieldExist.hidden || false
      fillableValue = fieldExist.fillable || false
      requiredValue = fieldExist.nullable !== undefined
        ? !fieldExist.nullable
        : fieldExist.required ?? (fieldExist.validation?.rule as Validator<unknown> | undefined)?.isRequired ?? false
    }

    const rule = hasAttributesBlock ? (ruleMap.get(field) ?? '') : (rules[index] ?? '')

    return {
      field,
      default: defaultValue,
      unique: uniqueValue,
      hidden: hiddenValue,
      fillable: fillableValue,
      required: requiredValue,
      fieldArray: parseRule(rule),
    }
  }) as unknown as ModelElement[]

  return input
}

function parseRule(rule: string): FieldArrayElement | null {
  const schemaMatch = /rule\s*:\s*schema\.(.+)$/.exec(rule)
  if (!schemaMatch || !schemaMatch[1])
    return null

  // Strip trailing inline comments (outside quotes) and trailing comma/semicolon
  const raw = schemaMatch[1].trim()
  const entityMatch = /^([A-Za-z_$][\w$]*)\s*\(/.exec(raw)

  if (entityMatch) {
    const entity = entityMatch[1]!
    const openIdx = raw.indexOf('(')
    let depth = 0
    let closeIdx = -1
    let inQuote: string | null = null

    for (let i = openIdx; i < raw.length; i++) {
      const ch = raw[i]

      if (inQuote) {
        if (ch === '\\') {
          i++
          continue
        }

        if (ch === inQuote)
          inQuote = null
        continue
      }

      if (ch === '\'' || ch === '"' || ch === '`') {
        inQuote = ch
        continue
      }

      if (ch === '(') depth++
      else if (ch === ')') {
        depth--

        if (depth === 0) {
          closeIdx = i
          break
        }
      }
    }

    const inner = closeIdx > openIdx + 1 ? raw.slice(openIdx + 1, closeIdx).trim() : null
    return { entity, charValue: inner || null }
  }

  const bareMatch = /^([A-Za-z_$][\w$]*)/.exec(raw)
  if (!bareMatch || !bareMatch[1])
    return null

  return { entity: bareMatch[1], charValue: null }
}

export function mapEntity(attribute: ModelElement): string | undefined {
  const entity = attribute.fieldArray?.entity

  switch (entity) {
    case 'enum':
      return 'string | string[]'
    case 'date':
      return 'Date | string'
    case 'timestamp':
      return 'Date | string'
    case 'datetime':
      return 'Date | string'
    case 'float':
      return 'number'
    case 'double':
      return 'number'
    case 'decimal':
      return 'number'
    case 'integer':
      return 'number'
    case 'bigint':
      return 'number'
    default:
      return entity
  }
}

export function findCoreModel(modelName: string): string {
  const rootPath = path.join(path.defaultsPath('app/Models'), '/')

  const directPath = path.join(rootPath, modelName)
  if (fs.existsSync(directPath))
    return directPath

  const matches = globSync(`${rootPath}**/${modelName}`, {
    absolute: true,
  })

  return matches[0] ?? ''
}

export function findUserModel(modelName: string): string {
  const rootPath = path.join(path.userModelsPath('/'), '/')

  const directPath = path.join(rootPath, modelName)
  if (fs.existsSync(directPath))
    return directPath

  const matches = globSync(`${rootPath}**/${modelName}`, {
    absolute: true,
  })

  return matches[0] ?? ''
}

/**
 * A date-time string with no zone, read as UTC. That is the form this function
 * writes, so text it produced came back shifted by the server's offset from
 * UTC when passed through again: a stored timestamp re-saved on a server in
 * Los Angeles moved eight hours.
 */
function utcIfZoneless(value: string): string {
  const text = value.trim()
  return /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(text) ? `${text.replace(' ', 'T')}Z` : value
}

export function formatDate(date: Date | number | string): string {
  const d = typeof date === 'number' ? new Date(date) : typeof date === 'string' ? new Date(utcIfZoneless(date)) : date
  if (!(d instanceof Date) || Number.isNaN(d.getTime()))
    throw new Error(`Invalid date value: ${String(date)}`)

  return d.toISOString().replace('T', ' ').split('.')[0] ?? ''
}

export function extractDate(date: Date): string {
  if (!(date instanceof Date) || Number.isNaN(date.getTime()))
    throw new Error(`Invalid date value: ${String(date)}`)

  return date.toISOString().split('T')[0] ?? ''
}

export function toTimestamp(date: Date): number {
  if (!(date instanceof Date) || Number.isNaN(date.getTime()))
    throw new Error(`Invalid date value: ${String(date)}`)

  return date.getTime()
}
