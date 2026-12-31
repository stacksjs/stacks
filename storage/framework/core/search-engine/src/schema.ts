import type { SearchCollectionSchema, SearchFieldType } from '@stacksjs/types'
import type { Settings } from 'meilisearch'

/** Every type a declared schema may use, kept in step with `SearchFieldType`. */
export const SEARCH_FIELD_TYPES: readonly SearchFieldType[] = [
  'string',
  'string[]',
  'int32',
  'int32[]',
  'int64',
  'int64[]',
  'float',
  'float[]',
  'bool',
  'bool[]',
  'geopoint',
  'geopoint[]',
  'object',
  'object[]',
  'string*',
  'auto',
]

export type NumericSearchFieldType = 'int32' | 'int64' | 'float'

export interface SchemaSettingsResult {
  settings: Settings
  ignored: string[]
}

const NUMERIC_TYPES: ReadonlySet<string> = new Set<NumericSearchFieldType>(['int32', 'int64', 'float'])

/** A declared schema that cannot be created, naming the offending field. */
export class SearchSchemaError extends Error {
  constructor(public readonly index: string, public readonly field: string | undefined, detail: string) {
    super(`[search] schema for "${index}"${field ? `, field "${field}"` : ''}: ${detail}`)
    this.name = 'SearchSchemaError'
  }
}

/**
 * Refuse a schema the engine would refuse, before anything is sent, and with
 * the field named: an unknown type, a duplicate name, a default sorting field
 * that is missing, optional or not numeric.
 */
export function validateSearchSchema(index: string, schema: SearchCollectionSchema): void {
  if (!schema || !Array.isArray(schema.fields) || schema.fields.length === 0)
    throw new SearchSchemaError(index, undefined, '`fields` must be a non-empty array')

  const seen = new Set<string>()

  for (const field of schema.fields) {
    const name = field?.name
    if (typeof name !== 'string' || name.trim() === '')
      throw new SearchSchemaError(index, undefined, `every field needs a name, got ${JSON.stringify(field)}`)
    if (seen.has(name))
      throw new SearchSchemaError(index, name, 'is declared more than once')

    seen.add(name)
    if (!SEARCH_FIELD_TYPES.includes(field.type))
      throw new SearchSchemaError(index, name, `unknown type ${JSON.stringify(field.type)}; expected one of ${SEARCH_FIELD_TYPES.join(', ')}`)
    if (name === 'id' && field.type !== 'string')
      throw new SearchSchemaError(index, name, 'the document id must be typed `string`')

    for (const flag of ['facet', 'index', 'sort', 'optional', 'infix', 'store'] as const) {
      if (field[flag] !== undefined && typeof field[flag] !== 'boolean')
        throw new SearchSchemaError(index, name, `\`${flag}\` must be a boolean`)
    }
  }

  if (schema.defaultSortingField !== undefined) {
    const field = schema.fields.find(f => f.name === schema.defaultSortingField)
    if (!field)
      throw new SearchSchemaError(index, schema.defaultSortingField, '`defaultSortingField` names a field the schema does not declare')
    if (!NUMERIC_TYPES.has(field.type))
      throw new SearchSchemaError(index, field.name, `\`defaultSortingField\` must be int32, int64 or float, not ${field.type}`)
    if (field.optional)
      throw new SearchSchemaError(index, field.name, '`defaultSortingField` cannot be optional')
  }

  for (const [key, list] of [['tokenSeparators', schema.tokenSeparators], ['symbolsToIndex', schema.symbolsToIndex]] as const) {
    if (list === undefined) continue
    if (!Array.isArray(list) || list.some(ch => typeof ch !== 'string' || ch.length !== 1))
      throw new SearchSchemaError(index, undefined, `\`${key}\` must be a list of single characters`)
  }
}

/**
 * The parts of a declared schema a schemaless engine can express as index
 * settings, and what it has to leave out.
 *
 * Searchable: indexed text fields. Filterable: facets and geo fields.
 * Sortable: fields declared `sort`, and geo fields. Everything else
 * (`index: false` aside, which just keeps a field out of `searchable`) is
 * reported in `ignored` so the driver can say so.
 */
export function settingsFromSchema(schema: SearchCollectionSchema, geoAttribute?: string): SchemaSettingsResult {
  const searchable: string[] = []
  const filterable: string[] = []
  const sortable: string[] = []
  const ignored: string[] = []

  for (const field of schema.fields) {
    if (field.name === 'id') continue

    const geo = field.type.startsWith('geopoint')
    const name = geo && geoAttribute ? geoAttribute : field.name
    if (field.index !== false && (field.type === 'string' || field.type === 'string[]' || field.type === 'string*'))
      searchable.push(field.name)
    if (field.facet || geo) filterable.push(name)
    if (field.sort || geo) sortable.push(name)
    if (field.infix) ignored.push(`${field.name}.infix`)
    if (field.locale) ignored.push(`${field.name}.locale`)
    if (field.store === false) ignored.push(`${field.name}.store`)
  }

  if (schema.defaultSortingField) ignored.push('defaultSortingField')

  const settings: Settings = {}
  if (searchable.length) settings.searchableAttributes = searchable
  if (filterable.length) settings.filterableAttributes = [...new Set(filterable)]
  if (sortable.length) settings.sortableAttributes = [...new Set(sortable)]
  return { settings, ignored }
}
