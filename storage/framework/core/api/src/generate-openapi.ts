import { path } from '@stacksjs/path'
import type { SchemaObject } from './generate-types'
import type { OpenApiSecurityConfig, SecuritySchemeObject } from './openapi-security'
import { defaultSecuritySchemes, operationSecurity, securityResponses } from './openapi-security'

export interface OpenApiServer {
  url: string
  description?: string
}

export interface OpenApiTag {
  name: string
  description?: string
}

export interface OpenApiMediaObject {
  schema?: SchemaObject
  example?: unknown
  examples?: Record<string, { summary?: string, value: unknown }>
}

export interface OpenApiOperationObject {
  summary?: string
  description?: string
  operationId?: string
  tags?: string[]
  parameters?: Array<{ name: string, in: 'query' | 'header' | 'path' | 'cookie', required: boolean, schema: SchemaObject, description?: string, example?: unknown }>
  responses: Record<string, {
    description: string
    content?: Record<string, OpenApiMediaObject>
    headers?: Record<string, { description: string, schema?: SchemaObject }>
  }>
  requestBody?: { content: Record<string, OpenApiMediaObject>, required?: boolean }
  /** Alternatives, each an AND of schemes; `[]` marks a public operation. */
  security?: Array<Record<string, string[]>>
  /** Token abilities the operation requires (`abilities:` middleware). */
  'x-required-scopes'?: string[]
  /** OpenAPI 3.1 operation deprecation flag (emitted when route/group called `.deprecate()`). */
  deprecated?: boolean
  /** RFC 8594 Sunset HTTP-date or ISO timestamp when the deprecated endpoint will be removed. */
  'x-sunset'?: string
  /** Optional successor path/URL from `.deprecate({ successor })`. */
  'x-successor-version'?: string
}

export interface RouteDeprecationMetadata {
  deprecated?: boolean
  since?: string
  sunset?: string
  sunsetHttpDate?: string
  successor?: string
  docsUrl?: string
  message?: string
}

/**
 * Apply route/action deprecation metadata onto an OpenAPI operation object,
 * emitting `deprecated: true`, `x-sunset`, and optional `x-successor-version`.
 */
export function applyOperationDeprecation(
  op: OpenApiOperationObject,
  deprecation?: RouteDeprecationMetadata | boolean | null,
): OpenApiOperationObject {
  if (!deprecation)
    return op

  if (deprecation === true) {
    op.deprecated = true
    return op
  }

  if (deprecation.deprecated === false)
    return op

  op.deprecated = true
  const sunset = deprecation.sunsetHttpDate ?? deprecation.sunset
  if (sunset)
    op['x-sunset'] = sunset
  if (deprecation.successor)
    op['x-successor-version'] = deprecation.successor
  return op
}

export type OpenApiHttpMethod = 'get' | 'put' | 'post' | 'delete' | 'options' | 'head' | 'patch' | 'trace'

export interface OpenApiPathItem {
  get?: OpenApiOperationObject
  put?: OpenApiOperationObject
  post?: OpenApiOperationObject
  delete?: OpenApiOperationObject
  options?: OpenApiOperationObject
  head?: OpenApiOperationObject
  patch?: OpenApiOperationObject
  trace?: OpenApiOperationObject
  [method: string]: OpenApiOperationObject | undefined
}

export interface OpenApiSpec {
  openapi: string
  jsonSchemaDialect: string
  info: { title: string, version: string, description?: string }
  servers: OpenApiServer[]
  tags: OpenApiTag[]
  paths: Record<string, OpenApiPathItem>
  webhooks?: Record<string, OpenApiPathItem>
  components: { schemas: Record<string, SchemaObject>, securitySchemes?: Record<string, SecuritySchemeObject> }
}

export interface GenerateOpenApiOptions {
  write?: boolean
  /**
   * Produce the canonical, machine-independent document.
   *
   * The committed `storage/framework/api/openapi.json` is compared byte for
   * byte against a fresh generation, so anything that varies by machine or by
   * run makes the check either fail for everyone or pass for nobody. Portable
   * mode pins those inputs and refuses to emit a document it cannot vouch for.
   *
   * Defaults to true, because every path that produces or verifies the shared
   * artifact must agree. Only the live `GET /__openapi.json` route wants the
   * app-flavoured variant, and it opts out explicitly.
   */
  portable?: boolean
  /** Explicit server definitions; otherwise inferred from `config.app.url` (non-portable) or `'/'`. */
  servers?: OpenApiServer[]
  /** Optional OpenAPI 3.1 top-level webhooks map. */
  webhooks?: Record<string, OpenApiPathItem>
}

const ARRAY_ELEMENT_SYMBOL = Symbol.for('stacks.validation.arrayElement')

function stripRegexDelimiters(raw: unknown): string | undefined {
  if (raw instanceof RegExp) return raw.source
  if (typeof raw !== 'string' || !raw.length) return undefined
  // ts-validation serializes `/^[a-z]+$/i` via `regex.toString()`.
  const match = raw.match(/^\/(.+)\/[a-z]*$/)
  return match?.[1] ?? raw
}

/** Whether a validation rule represents a file / binary upload. */
export function isFileRule(rule: unknown): boolean {
  if (!rule || typeof rule !== 'object') return false

  const r = rule as Record<string, unknown>
  const ctorName = (r.constructor as { name?: string } | undefined)?.name
  if (ctorName === 'FileValidator') return true
  if (typeof r.mimeTypes === 'function' && typeof r.maxBytes === 'function') return true

  const rawType = (r.name as string | undefined) ?? (r._type as string | undefined)
  if (rawType === 'file' || rawType === 'binary' || rawType === 'blob') return true

  const rules = Array.isArray(r.rules) ? (r.rules as Array<Record<string, unknown>>) : []
  if (rules.some(entry => entry.name === 'file' || entry.name === 'image' || entry.name === 'mimes' || entry.name === 'mimeTypes'))
    return true
  // Also recognize array-of-files (`schema.array().each(schema.file())`)
  const itemRule = getArrayElementRule(r, rules)
  if (itemRule && isFileRule(itemRule)) return true

  return false
}

function getArrayElementRule(r: Record<string, unknown>, rules: Array<Record<string, unknown>>): unknown {
  const symRule = (r as Record<symbol, unknown>)[ARRAY_ELEMENT_SYMBOL]
  if (symRule && typeof symRule === 'object') return symRule
  if (r.elementRule && typeof r.elementRule === 'object') return r.elementRule
  if (r.itemRule && typeof r.itemRule === 'object') return r.itemRule
  if (r.items && typeof r.items === 'object') return r.items
  if (r._items && typeof r._items === 'object') return r._items

  const eachRule = rules.find(entry => entry.name === 'each')
  const paramRule = (eachRule?.params as Record<string, unknown> | undefined)?.rule
  if (paramRule && typeof paramRule === 'object') return paramRule

  return undefined
}

/**
 * Convert an OpenAPI 3.0 `nullable: true` schema fragment into OpenAPI 3.1
 * JSON Schema 2020-12 `type: [baseType, 'null']` syntax recursively.
 */
export function normalizeNullableSchema(schema: SchemaObject): SchemaObject {
  const out: SchemaObject = { ...schema }

  if (out.nullable === true) {
    delete out.nullable

    if (typeof out.type === 'string' && out.type !== 'null') {
      out.type = [out.type, 'null']
    }
    else if (Array.isArray(out.type) && !out.type.includes('null')) {
      out.type = [...out.type, 'null']
    }
  }
  else if (out.nullable === false) {
    delete out.nullable
  }

  if (out.properties && typeof out.properties === 'object') {
    const props: Record<string, SchemaObject> = {}
    for (const [key, value] of Object.entries(out.properties))
      props[key] = normalizeNullableSchema(value)
    out.properties = props
  }

  if (out.items && typeof out.items === 'object') {
    out.items = normalizeNullableSchema(out.items)
  }

  return out
}

/**
 * Map a Stacks validation rule to an OpenAPI 3.1 (JSON Schema 2020-12) schema fragment.
 *
 * A validator is not formally typed at this boundary, so this reads the shape
 * it actually has: `name` for the type, `rules[]` for the chained constraints
 * and their params, `allowedValues` for an enum, `schema` for nested objects,
 * `Symbol.for('stacks.validation.arrayElement')` for `array().each(...)`, and
 * `isRequired` for presence.
 * Best-effort - anything unrecognised falls through as `{ type: 'string' }` so
 * the spec stays valid even when the rule cannot be described precisely.
 */
export function ruleToSchema(rule: unknown): Record<string, unknown> {
  if (!rule || typeof rule !== 'object') return { type: 'string' }

  const r = rule as Record<string, unknown>

  const rules = Array.isArray(r.rules) ? (r.rules as Array<Record<string, unknown>>) : []
  const named = (name: string) => rules.find(entry => entry.name === name)
  const parameter = (name: string, key: string): number | undefined => {
    const value = (named(name)?.params as Record<string, unknown> | undefined)?.[key]
    return typeof value === 'number' ? value : undefined
  }
  const isNullable = r.isNullable === true || r.nullable === true || r._nullable === true || Boolean(named('nullable'))
  const applyNullable = (out: Record<string, unknown>): Record<string, unknown> => {
    if (isNullable && typeof out.type === 'string') {
      out.type = [out.type, 'null']
    }

    return out
  }

  // File / binary upload validator (`schema.file()`, `schema.binary()`, `schema.blob()`)
  if (isFileRule(r) && (r.name as string | undefined) !== 'array') {
    return applyNullable({ type: 'string', format: 'binary' })
  }

  const rawType = (r.name as string | undefined) ?? (r._type as string | undefined) ?? 'string'

  // Nested object shape (`schema.object({ ... })`)
  const objectShape = (r.schema ?? r.shape ?? r.properties ?? r._shape) as Record<string, unknown> | undefined

  if (rawType === 'object' || (objectShape && typeof objectShape === 'object' && !Array.isArray(objectShape))) {
    const out: Record<string, unknown> = { type: 'object' }

    if (objectShape && typeof objectShape === 'object' && !Array.isArray(objectShape)) {
      const properties: Record<string, unknown> = {}
      const required: string[] = []

      for (const [key, childRule] of Object.entries(objectShape)) {
        properties[key] = ruleToSchema(childRule)
        if (ruleIsRequired(childRule)) required.push(key)
      }

      out.properties = properties
      if (required.length > 0) out.required = required
    }

    return applyNullable(out)
  }

  // Array validator (`schema.array().each(...)`)
  if (rawType === 'array') {
    const out: Record<string, unknown> = { type: 'array' }
    const itemRule = getArrayElementRule(r, rules)

    if (itemRule) {
      out.items = ruleToSchema(itemRule)
    }

    const minItems = parameter('min', 'length') ?? parameter('min', 'min') ?? parameter('length', 'length') ?? (typeof r._min === 'number' ? r._min : undefined)
    const maxItems = parameter('max', 'length') ?? parameter('max', 'max') ?? parameter('length', 'length') ?? (typeof r._max === 'number' ? r._max : undefined)
    if (minItems !== undefined) out.minItems = minItems
    if (maxItems !== undefined) out.maxItems = maxItems
    return applyNullable(out)
  }

  // Date / datetime / timestamp / time types
  if (rawType === 'date' || rawType === 'datetime' || rawType === 'timestamp' || rawType === 'timestampTz') {
    return applyNullable({ type: 'string', format: 'date-time' })
  }

  if (rawType === 'time') {
    return applyNullable({ type: 'string', format: 'time' })
  }

  // Resolve JSON Schema primitive type
  let jsonType = rawType

  if (rawType === 'enum') {
    const allowed = Array.isArray(r.allowedValues) ? r.allowedValues : Array.isArray(r._enum) ? r._enum : null
    jsonType = allowed && allowed.length > 0 && allowed.every(v => typeof v === 'number') ? 'number' : 'string'
  }
  else if (rawType === 'integer' || rawType === 'bigint' || rawType === 'smallint' || rawType === 'unix') {
    jsonType = 'integer'
  }
  else if (rawType === 'number' && named('integer')) {
    jsonType = 'integer'
  }
  else if (rawType === 'float' || rawType === 'double' || rawType === 'decimal') {
    jsonType = 'number'
  }
  else if (rawType === 'text' || rawType === 'password' || rawType === 'json') {
    jsonType = 'string'
  }

  const out: Record<string, unknown> = { type: jsonType }

  const exactLength = parameter('length', 'length')
  const min = parameter('min', 'min') ?? parameter('min', 'length') ?? exactLength ?? (typeof r._min === 'number' ? r._min : undefined)
  const max = parameter('max', 'max') ?? parameter('max', 'length') ?? exactLength ?? (typeof r._max === 'number' ? r._max : undefined)

  // A string's bound is a length and a number's is a value. Emitting
  // `minimum: 3` for a string is not merely unhelpful, it is a constraint a
  // strict validator will try to enforce against text.
  if (min !== undefined) out[jsonType === 'string' ? 'minLength' : 'minimum'] = min
  if (max !== undefined) out[jsonType === 'string' ? 'maxLength' : 'maximum'] = max

  // Format constraints
  if (named('email') || r._email) out.format = 'email'
  if (named('url') || r._url) out.format = 'uri'
  if (named('uuid') || r._uuid) out.format = 'uuid'
  if (named('datetime') || named('dateTime') || r._dateTime) out.format = 'date-time'
  if (rawType === 'password') out.format = 'password'
  if (typeof r._format === 'string' && r._format) out.format = r._format

  // Pattern constraints (`matches`, `regex`, `pattern`)
  const patternRule = named('matches') ?? named('regex') ?? named('pattern')
  const patternParams = patternRule?.params as Record<string, unknown> | undefined
  const pattern = stripRegexDelimiters(patternParams?.pattern ?? patternParams?.regex ?? r._pattern)
  if (pattern !== undefined) out.pattern = pattern

  const allowed = Array.isArray(r.allowedValues) ? r.allowedValues : Array.isArray(r._enum) ? r._enum : null
  if (allowed) out.enum = allowed

  return applyNullable(out)
}

/** Whether a rule says the field must be present. */
export function ruleIsRequired(rule: unknown): boolean {
  if (!rule || typeof rule !== 'object') return false

  const r = rule as Record<string, unknown>

  return Boolean(r.isRequired ?? r._required)
}

function snakeCase(value: string): string {
  return value.replace(/([a-z\d])([A-Z])/g, '$1_$2').replace(/([A-Z])([A-Z][a-z])/g, '$1_$2').toLowerCase()
}

export interface OpenApiModelAttribute {
  hidden?: boolean
  required?: boolean
  validation?: { rule?: unknown }
  [key: string]: unknown
}

export interface OpenApiModelDefinition {
  traits?: {
    useUuid?: boolean
    useTimestamps?: boolean | object
    useSoftDeletes?: boolean | { cascade?: readonly string[] }
    useApi?: boolean | { uri?: string, prefix?: string, [key: string]: unknown }
    [key: string]: unknown
  }
  attributes?: Record<string, OpenApiModelAttribute>
  belongsTo?: readonly unknown[]
  [key: string]: unknown
}

/** Convert a defineModel() definition into its public response schema. */
export function modelDefinitionToSchema(model: OpenApiModelDefinition): SchemaObject {
  const properties: Record<string, SchemaObject> = {
    id: { type: 'integer' },
  }
  const required = ['id']

  if (model.traits?.useUuid) {
    properties.uuid = { type: 'string', format: 'uuid' }
    required.push('uuid')
  }

  for (const [name, attribute] of Object.entries(model.attributes ?? {})) {
    if (attribute.hidden === true) continue

    const key = snakeCase(name)
    properties[key] = ruleToSchema(attribute.validation?.rule) as SchemaObject
    if (attribute.required === true) required.push(key)
  }

  for (const relation of model.belongsTo ?? []) {
    if (typeof relation !== 'string' || !relation.trim()) continue

    const key = `${snakeCase(relation.trim())}_id`
    properties[key] ??= { type: 'integer' }
  }

  if (model.traits?.useTimestamps !== false) {
    properties.created_at = { type: 'string', format: 'date-time' }
    properties.updated_at = { type: 'string', format: 'date-time' }
  }

  if (model.traits?.useSoftDeletes)
    properties.deleted_at = { type: ['string', 'null'], format: 'date-time' }

  const result: SchemaObject = { type: 'object', properties, required: [...new Set(required)] }
  const example = generateSchemaExample(result)
  if (example !== undefined) result.example = example
  return result
}

/**
 * Infer a human-readable OpenAPI tag from a route path (or explicit action metadata).
 * Examples:
 * - `/api/posts` -> `'Posts'`
 * - `/api/v1/blog-posts/{id}` -> `'Blog Posts'`
 * - `/health` -> `'Health'`
 */
export function inferRouteTag(oasPath: string, action?: Record<string, unknown> | null): string {
  const explicitTags = action?.tags
  if (Array.isArray(explicitTags) && typeof explicitTags[0] === 'string' && explicitTags[0].trim())
    return explicitTags[0].trim()
  if (typeof action?.tag === 'string' && action.tag.trim())
    return action.tag.trim()

  const segments = oasPath
    .split('/')
    .map(segment => segment.trim())
    .filter(Boolean)

  let index = 0
  if (segments[index]?.toLowerCase() === 'api') index++
  if (segments[index] && /^v\d+$/i.test(segments[index]!)) index++

  const candidate = segments.slice(index).find(segment => !segment.startsWith('{') && !segment.startsWith(':'))
  if (!candidate) return 'General'

  return candidate
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, char => char.toUpperCase())
}

/**
 * Deterministically generate a representative example value for an OpenAPI schema.
 * Keeps canonical documents reproducible across machines while giving Scalar UI
 * and API consumers concrete payloads out of the box.
 */
export function generateSchemaExample(schema: SchemaObject, depth = 0): unknown {
  if (!schema || typeof schema !== 'object' || depth > 5) return undefined
  if (schema.example !== undefined) return schema.example
  if (Array.isArray(schema.examples) && schema.examples.length > 0) return schema.examples[0]
  if (schema.default !== undefined) return schema.default
  if (schema.const !== undefined) return schema.const
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0]

  const primaryType = Array.isArray(schema.type)
    ? (schema.type.find(t => t !== 'null') ?? schema.type[0])
    : schema.type

  if (primaryType === 'null') return null
  if (primaryType === 'boolean') return true

  if (primaryType === 'integer') {
    const min = typeof schema.minimum === 'number' ? Math.ceil(schema.minimum) : 1
    const max = typeof schema.maximum === 'number' ? Math.floor(schema.maximum) : undefined
    return max !== undefined ? Math.min(min, max) : min
  }

  if (primaryType === 'number') {
    const min = typeof schema.minimum === 'number' ? schema.minimum : 1
    const max = typeof schema.maximum === 'number' ? schema.maximum : undefined
    return max !== undefined ? Math.min(min, max) : min
  }

  if (primaryType === 'string') {
    if (schema.format === 'binary') return undefined
    if (schema.format === 'email') return 'user@example.com'
    if (schema.format === 'uri' || schema.format === 'url') return 'https://example.com'
    if (schema.format === 'uuid') return '550e8400-e293-41d4-a716-446655440000'
    if (schema.format === 'date-time') return '2025-01-15T12:00:00.000Z'
    if (schema.format === 'date') return '2025-01-15'
    if (schema.format === 'time') return '12:00:00'
    if (schema.format === 'password') return '********'

    let value = 'example'
    if (typeof schema.minLength === 'number' && value.length < schema.minLength)
      value = value.padEnd(schema.minLength, 'x')
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength)
      value = value.slice(0, schema.maxLength)
    return value
  }

  if (primaryType === 'array') {
    if (!schema.items) return []

    const itemExample = generateSchemaExample(schema.items, depth + 1)
    return itemExample === undefined ? [] : [itemExample]
  }

  if (primaryType === 'object' || schema.properties) {
    if (!schema.properties) return undefined

    const obj: Record<string, unknown> = {}

    for (const [key, propSchema] of Object.entries(schema.properties)) {
      const propExample = generateSchemaExample(propSchema, depth + 1)
      if (propExample !== undefined) obj[key] = propExample
    }

    return obj
  }

  return undefined
}

/**
 * Build an OpenAPI 3.1 `requestBody` from an action's `validations` map,
 * automatically selecting `multipart/form-data` whenever any field contains a
 * file/binary upload rule, and attaching a generated example for JSON bodies.
 */
/**
 * The schema of one `validations` entry, with the entry's own `description`
 * and `example` beside what the rule says.
 *
 * A rule knows what a field accepts (a string of at most 80 characters
 * matching a pattern) and nothing about what it is for, so a parameter
 * documented from the rule alone reads `proximity: string` and leaves the
 * caller to guess the format. The words sit on the entry next to `message`,
 * the same object the validator runs, so they cannot describe a field the
 * action no longer takes.
 */
function isCustomValidatorRefLike(value: unknown): boolean {
  if (typeof value === 'string' || Array.isArray(value))
    return true

  return Boolean(value && typeof value === 'object' && (value as { __isStacksValidator?: unknown }).__isStacksValidator === true)
}

function extractInlineValidatorEntry(def: unknown): { rule?: unknown, description?: unknown, example?: unknown } {
  if (!def || typeof def !== 'object')
    return {}

  if ((def as { __isStacksValidator?: unknown }).__isStacksValidator === true) {
    const validator = def as { rule?: unknown, description?: unknown, example?: unknown }
    return {
      rule: resolveInlineSyncRule(validator.rule),
      description: validator.description,
      example: validator.example,
    }
  }

  const entry = def as { rule?: unknown, validator?: unknown, validators?: unknown[], description?: unknown, example?: unknown }
  if (entry.rule !== undefined && !isCustomValidatorRefLike(entry.rule))
    return entry

  const candidate = isCustomValidatorRefLike(entry.rule)
    ? entry.rule
    : (entry.validator ?? (Array.isArray(entry.validators) ? entry.validators[0] : undefined))

  if (candidate && typeof candidate === 'object' && (candidate as { __isStacksValidator?: unknown }).__isStacksValidator === true) {
    const validator = candidate as { rule?: unknown, description?: unknown, example?: unknown }
    return {
      rule: resolveInlineSyncRule(validator.rule),
      description: entry.description ?? validator.description,
      example: entry.example ?? validator.example,
    }
  }

  return entry
}

function resolveInlineSyncRule(rule: unknown): unknown {
  if (typeof rule !== 'function')
    return rule

  try {
    // eslint-disable-next-line ts/no-require-imports
    const { schema } = require('@stacksjs/validation/schema') as { schema: unknown }
    return (rule as (s: unknown) => unknown)(schema)
  }
  catch {
    return undefined
  }
}

/**
 * Resolve named/array custom validator references in an action's `validations`
 * object into `{ rule, description, example }` entries for OpenAPI generation.
 */
export async function resolveValidationsForOpenApi(
  validations: Record<string, unknown>,
  resolverOptions?: import('@stacksjs/validation/validator-resolver').ValidatorResolveOptions,
): Promise<Record<string, unknown>> {
  const entries = Object.entries(validations)
  const needsResolution = entries.some(([, def]) => {
    if (isCustomValidatorRefLike(def))
      return true

    if (def && typeof def === 'object') {
      const obj = def as { __isStacksValidator?: unknown, rule?: unknown, validator?: unknown, validators?: unknown }
      if (isCustomValidatorRefLike(obj.rule))
        return true
      if (obj.rule === undefined && (obj.validator !== undefined || Array.isArray(obj.validators)))
        return true
    }

    return false
  })
  if (!needsResolution)
    return validations

  const [{ resolveFieldCustomValidators }, { resolveValidatorSyncRule }] = await Promise.all([
    import('@stacksjs/validation/validator-resolver'),
    import('@stacksjs/validation/custom-validator'),
  ])

  const resolved: Record<string, unknown> = {}

  for (const [field, def] of entries) {
    if (def && typeof def === 'object' && !Array.isArray(def) && (def as { __isStacksValidator?: unknown }).__isStacksValidator !== true) {
      const ruleProp = (def as { rule?: unknown }).rule

      if (ruleProp !== undefined && !isCustomValidatorRefLike(ruleProp)) {
        resolved[field] = def
        continue
      }
    }

    try {
      const calls = await resolveFieldCustomValidators(def as never, resolverOptions)
      const firstWithRule = calls.find(c => resolveValidatorSyncRule(c.validator) !== undefined) ?? calls[0]
      const rule = firstWithRule ? resolveValidatorSyncRule(firstWithRule.validator) : undefined
      const base = def && typeof def === 'object' && !Array.isArray(def) && (def as { __isStacksValidator?: unknown }).__isStacksValidator !== true
        ? def as { description?: unknown, example?: unknown }
        : {}
      resolved[field] = {
        ...(rule ? { rule } : {}),
        ...(base.description !== undefined
          ? { description: base.description }
          : firstWithRule?.validator.description !== undefined
            ? { description: firstWithRule.validator.description }
            : {}),
        ...(base.example !== undefined
          ? { example: base.example }
          : firstWithRule?.validator.example !== undefined
            ? { example: firstWithRule.validator.example }
            : {}),
      }
    }
    catch {
      // Unresolvable validator during spec generation degrades to default string schema rather than breaking OpenAPI output.
      resolved[field] = def
    }
  }

  return resolved
}

export function validationFieldSchema(def: unknown): SchemaObject {
  const entry = extractInlineValidatorEntry(def)
  const schema = ruleToSchema(entry.rule) as SchemaObject
  if (typeof entry.description === 'string' && entry.description.trim())
    schema.description = entry.description.trim()
  if (entry.example !== undefined)
    schema.example = entry.example
  return schema
}

/**
 * The query parameters of a GET, HEAD or DELETE, one per `validations` entry.
 * A name in `taken` (a path parameter) is skipped: it is the same value, and
 * declaring it twice makes the document invalid.
 */
export function validationQueryParameters(validations: Record<string, unknown>, taken: Iterable<string> = []): NonNullable<OpenApiOperationObject['parameters']> {
  const skip = new Set(taken)
  const parameters: NonNullable<OpenApiOperationObject['parameters']> = []

  for (const [field, def] of Object.entries(validations)) {
    if (skip.has(field)) continue

    const rule = extractInlineValidatorEntry(def).rule
    const { description, example, ...schema } = validationFieldSchema(def)
    parameters.push({
      name: field,
      in: 'query',
      required: ruleIsRequired(rule),
      schema: schema as SchemaObject,
      ...(typeof description === 'string' ? { description } : {}),
      ...(example !== undefined ? { example } : {}),
    })
  }

  return parameters
}

export function buildRequestBody(validations: Record<string, unknown>): NonNullable<OpenApiOperationObject['requestBody']> {
  const fields = Object.entries(validations).map(([field, def]) => {
    const rule = extractInlineValidatorEntry(def).rule
    return {
      field,
      schema: validationFieldSchema(def),
      required: ruleIsRequired(rule),
      isFile: isFileRule(rule),
    }
  })

  const schema: SchemaObject = { type: 'object', properties: {}, required: [] }
  const props = schema.properties!
  const required = schema.required!

  for (const field of fields) {
    props[field.field] = field.schema
    if (field.required) required.push(field.field)
  }

  if (required.length === 0) delete schema.required

  const isMultipart = fields.some(field => field.isFile || field.schema.format === 'binary')
  const mediaType = isMultipart ? 'multipart/form-data' : 'application/json'
  const media: OpenApiMediaObject = { schema }

  if (!isMultipart) {
    const example = generateSchemaExample(schema)
    if (example !== undefined) media.example = example
  }

  return {
    required: required.length > 0,
    content: { [mediaType]: media },
  }
}

function modelApiPath(model: OpenApiModelDefinition): string | null {
  const api = model.traits?.useApi
  if (!api || typeof api !== 'object' || !api.uri) return null

  const prefix = String(api.prefix || '').replace(/^\/+|\/+$/g, '')
  const uri = String(api.uri).replace(/^\/+|\/+$/g, '')
  return `/api/${prefix ? `${prefix}/` : ''}${uri}`
}

/**
 * Try to resolve an action's validations object given its handler
 * path string (e.g. 'Actions/CreatePostAction'). Returns `null` on
 * any resolution failure so generation never crashes the spec build.
 */
type ResponseMap = Record<string, {
  description: string
  content?: Record<string, OpenApiMediaObject>
  headers?: Record<string, { description: string, schema?: SchemaObject }>
}>

/**
 * The answers an operation documents: the defaults, plus whatever the action
 * says about itself.
 *
 * **Merged over the defaults rather than replacing them.** An action that
 * documents its 200 and its 404 still answers 422 for a bad request and 500
 * when something breaks, and a document that drops those because the author
 * wrote down two is less accurate than one that never let them write anything.
 *
 * A row without a `description` is ignored. A status with no sentence beside it
 * is one a reader skims past, and emitting it makes the document longer without
 * making it more useful.
 *
 * Headers apply to every answer, which is what a header on a response *is*:
 * rate-limit headers ride on the 200 and on the 429 alike, and a client reading
 * them only on success backs off exactly when it should not.
 */
export function describedResponses(action: Record<string, unknown> | null, base: ResponseMap): ResponseMap {
  const responses: ResponseMap = { ...base }
  const documented = action?.responses

  if (documented && typeof documented === 'object') {
    for (const [status, answer] of Object.entries(documented as Record<string, unknown>)) {
      const shape = answer as { description?: unknown, schema?: unknown, contentType?: unknown, example?: unknown }

      if (!shape || typeof shape !== 'object' || typeof shape.description !== 'string')
        continue

      // An error body is often not plain JSON: `application/problem+json`
      // (RFC 9457) is the usual case, and a client keys its parser on it.
      const contentType = typeof shape.contentType === 'string' && shape.contentType ? shape.contentType : 'application/json'
      const normalizedSchema = shape.schema && typeof shape.schema === 'object'
        ? normalizeNullableSchema(shape.schema as SchemaObject)
        : undefined
      responses[String(status)] = {
        description: shape.description,
        ...(normalizedSchema
          ? {
              content: {
                [contentType]: {
                  schema: normalizedSchema,
                  ...(shape.example !== undefined ? { example: shape.example } : {}),
                },
              },
            }
          : {}),
      }
    }
  }

  // The default 422 describes the router's own validation body. An action with
  // a `validationResponse` answers a failed validation in a shape of its own,
  // under whatever status it chose, so the default would document a response
  // it never sends. It stays only if the action documents a 422 itself.
  const ownValidation = typeof action?.validationResponse === 'function'
  const documents422 = !!documented && typeof documented === 'object' && '422' in (documented as Record<string, unknown>)
  if (ownValidation && !documents422)
    delete responses['422']

  const headers = action?.responseHeaders

  if (headers && typeof headers === 'object') {
    const described: Record<string, { description: string, schema?: SchemaObject }> = {}

    for (const [name, header] of Object.entries(headers as Record<string, unknown>)) {
      const shape = header as { description?: unknown, schema?: unknown }

      if (!shape || typeof shape !== 'object' || typeof shape.description !== 'string')
        continue

      described[name] = {
        description: shape.description,
        ...(shape.schema && typeof shape.schema === 'object' ? { schema: shape.schema as SchemaObject } : {}),
      }
    }

    if (Object.keys(described).length > 0) {
      for (const status of Object.keys(responses))
        responses[status] = { ...responses[status]!, headers: described }
    }
  }

  return responses
}

/**
 * The action a route was registered with, or null.
 *
 * Was `loadActionValidations`, which returned only the validations and threw
 * everything else away - so documenting a response meant either a second
 * import of the same file or a second convention for where the answer lives.
 * Returning the action lets one read answer both questions.
 */
async function loadAction(handlerPath: string): Promise<Record<string, unknown> | null> {
  /*
   * Any handler that resolves to a file under `app/` or the framework
   * defaults, not only one whose path happens to contain `Actions`.
   *
   * That substring check quietly excluded every action registered from a
   * sibling directory - `'Mcp/McpAction'`, `'Git/ReceivePack'` - which is a
   * layout the override model explicitly supports. `..` is refused because a
   * handler string is data from a route file and this ends in an `import`.
   */
  if (typeof handlerPath !== 'string' || !handlerPath || handlerPath.includes('..')) return null

  try {
    const { path: p } = await import('@stacksjs/path')
    const candidates = [
      p.appPath(`${handlerPath}.ts`),
      p.defaultsPath(`app/${handlerPath}.ts`),
    ]

    for (const candidate of candidates) {
      try {
        const file = Bun.file(candidate)
        if (!(await file.exists())) continue

        const mod = await import(candidate)
        const action = (mod as { default?: unknown }).default

        return action && typeof action === 'object' ? (action as Record<string, unknown>) : null
      }
      catch { /* try next candidate */ }
    }
  }

  catch { /* path package or fs unavailable — best-effort */ }
  return null
}

/**
 * Build an OpenAPI 3.0 spec from the live route registry.
 *
 * The previous shape called `route.routes()` (which doesn't exist —
 * `routes` is a getter, not a callable) and read fields like
 * `route.url`, `route.statusCode`, `route.responseSchema` that the
 * underlying bun-router doesn't actually expose. This rewrite uses
 * `listRegisteredRoutes()` (the canonical introspection helper) and
 * derives request schemas from each action's `validations` block when
 * available.
 *
 * Without `Action.validations`, the spec lists the path + parameters
 * but omits a request body schema — that's still useful for clients
 * that just want to know what endpoints exist.
 */
export async function generateOpenApi(options: GenerateOpenApiOptions = {}): Promise<OpenApiSpec> {
  const portable = options.portable ?? true
  const { listRegisteredRoutes } = await import('@stacksjs/router')

  // `buddy generate:openapi` runs as its own one-shot CLI process — unlike
  // the real dev/prod server (see storage/framework/core/server/src/start.ts),
  // nothing has imported routes/api.ts (or the framework defaults, or the
  // useApi-generated ORM routes) yet, so routeMiddlewareRegistry is empty
  // and listRegisteredRoutes() below returns nothing. Load routes the same
  // way the server does, just without actually calling serve(). Best-effort
  // and idempotent-safe: if this ever runs inside an already-booted process
  // (routes already loaded), re-importing is a silent no-op per each
  // module's own import-cache semantics, not a duplicate-registration error.
  // A portable artifact has to describe the same API on every machine, and
  // some routes register only when the deployment is local: the framework's
  // `/install` and `/test-error` diagnostics do, deliberately, and an unset
  // environment name counts as local. So the generating machine silently
  // decided the contents. A developer whose `.env` resolves to a real
  // deployment emitted a spec without them; CI, which cannot decrypt `.env`
  // and therefore has no name at all, emitted one with them; and
  // `docs:artifacts:check` compared whichever was committed against its own
  // regeneration and called it stale. The gate could not be green in both
  // places at once, so it blocked every release until someone bypassed it.
  //
  // Pinned for the load rather than filtered from the output: the diagnostic
  // routes are never registered in the first place, so the spec, the types
  // and the client agree without any of them having to carry a list of which
  // paths are dev-only. The live `GET /__openapi.json` route asks for
  // `portable: false` and still describes the app as it is actually running.
  const pinnedEnv = portable ? process.env.APP_ENV : undefined
  const hadPinnedEnv = portable && 'APP_ENV' in process.env
  if (portable)
    process.env.APP_ENV = 'production'

  // Restored in a finally: a caller that catches the refusals below must not
  // be left with an APP_ENV this function set for its own route load.
  try {
    try {
      // Asked for rather than imported: `app/Routes.ts` is a manifest of which
      // route files to load, and it is optional - an app whose routes all live
      // in `routes/api.ts` is described completely by the default. Importing
      // the path directly threw "Cannot find module" for such an app, and the
      // refusal below then reported a broken route registry for a project that
      // simply did not carry the file.
      const { appRouteRegistry, loadRoutes } = await import('@stacksjs/router')
      await loadRoutes(await appRouteRegistry())
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // Warning and carrying on means a broken route registry silently yields a
      // SMALLER spec, and a smaller spec is indistinguishable from "routes were
      // deleted" in review. Refuse when the document is meant to be canonical.
      if (portable)
        throw new Error(`[generateOpenApi] Refusing to emit a partial spec: failed to load routes/api.ts + framework routes: ${message}`)

      console.warn(`[generateOpenApi] Failed to load routes/api.ts + framework routes: ${message}`)
    }

    try {
      // Package first, relative second. Each resolves in exactly one layout: the
      // specifier is the only form an installed app can follow (a spec generated
      // there used to silently omit every model's CRUD endpoints), and the
      // relative path is the only form that works on a clean checkout of THIS
      // repository, where `@stacksjs/orm`'s dist has not been built yet.
      // The specifier is held in a variable on purpose. Bun resolves a LITERAL
      // one while transpiling the module, so an unresolvable literal takes this
      // whole file down before any `try` around the await can run — which is how
      // a clean checkout (no built dist behind `@stacksjs/orm/routes`) produced a
      // spec missing far more than the ORM routes. Through a variable it is a
      // runtime resolution, and a runtime failure is catchable.
      const ormRoutesPackage = '@stacksjs/orm/routes'

      try {
        await import(ormRoutesPackage)
      }
      catch {
        await import('../../orm/routes')
      }
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (portable)
        throw new Error(`[generateOpenApi] Refusing to emit a partial spec: failed to load useApi-generated ORM routes: ${message}`)

      console.warn(`[generateOpenApi] Failed to load useApi-generated ORM routes: ${message}`)
    }
  }
  finally {
    if (portable) {
      if (hadPinnedEnv)
        process.env.APP_ENV = pinnedEnv
      else
        delete process.env.APP_ENV
    }
  }

  // The models whose APIs were generated, chosen exactly as `orm/routes` chose
  // them (`security.api.models`, `STACKS_MODEL_APIS`), so the spec documents no
  // schema for a model whose routes the app switched off. stacksjs/stacks#2866.
  let modelRegistry: Record<string, OpenApiModelDefinition> = {}
  let openapiSecurity: OpenApiSecurityConfig = {}

  try {
    const registryPackage = '@stacksjs/orm/model-registry'
    let registryModule: typeof import('../../orm/src/model-registry')

    try {
      registryModule = await import(registryPackage) as typeof registryModule
    }
    catch {
      registryModule = await import('../../orm/src/model-registry')
    }

    const registry = await registryModule.loadModelRegistryWithOrigins({
      defaultsRoot: path.defaultsPath('app/Models'),
      userRoot: path.projectPath('app/Models'),
    })
    let securityApi: { models?: unknown } | undefined

    try {
      securityApi = (await import(path.projectPath('config/security.ts'))).default?.api
      openapiSecurity = (securityApi as { openapi?: OpenApiSecurityConfig } | undefined)?.openapi ?? {}
    }
    catch {
      // No config/security.ts: the default selection, as orm/routes does.
    }

    const selection = registryModule.resolveModelApiSelection(securityApi?.models, process.env.STACKS_MODEL_APIS)
    modelRegistry = registryModule.selectApiModels(registry, selection).models
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (portable)
      throw new Error(`[generateOpenApi] Refusing to emit model-free schemas: ${message}`)

    console.warn(`[generateOpenApi] Failed to load model schemas: ${message}`)
  }

  // Convert `:id` to OpenAPI `{id}` up front, because that converted string is
  // what becomes a `spec.paths` key and therefore what has to be sorted. The
  // two orderings genuinely differ: `/api/queries/:id` sorts BEFORE
  // `/api/queries/dashboard` (`:` is 0x3A) while `/api/queries/{id}` sorts
  // AFTER it (`{` is 0x7B).
  const toOasPath = (p: string): string => p.replace(/(^|\/):(\w+)(?=$|\/)/g, '$1{$2}')

  // Sort before anything reads the list. Route registration order follows
  // import order, so without this the operationId collision suffixes below
  // (`_get`, `_get_2`) attach to whichever duplicate happened to register
  // first, and `spec.paths` serializes in that same incidental order. Two
  // machines then produce different bytes from identical sources.
  //
  // Plain comparison, not localeCompare: collation is locale-dependent, which
  // is exactly the class of variation this exists to remove.
  const routes = [...listRegisteredRoutes()]
    .map(route => ({ route, oasPath: toOasPath(route.path), method: route.method.toLowerCase() }))
    .sort((a, b) => {
      if (a.oasPath !== b.oasPath) return a.oasPath < b.oasPath ? -1 : 1

      return a.method < b.method ? -1 : a.method > b.method ? 1 : 0
    })

  if (portable && routes.length === 0) {
    throw new Error(
      '[generateOpenApi] Refusing to emit an empty spec: no routes were registered. '
      + 'This usually means route loading failed silently rather than that the app has no API.',
    )
  }

  // The live route reports the app's own name (config/app.ts `name`, which is
  // `env.APP_NAME ?? 'Stacks'`), because a developer pointing SwaggerUI at
  // their dev server wants to see their app.
  //
  // The canonical artifact must NOT: APP_NAME is per-machine and per-.env, so
  // whoever regenerated last would stamp their environment into a tracked file
  // and every other contributor's check would then disagree.
  let appName = 'Stacks API'
  let appUrl: string | undefined

  if (!portable) {
    try {
      const { config } = await import('@stacksjs/config')
      if (config.app?.name) appName = `${config.app.name} API`

      if (typeof config.app?.url === 'string' && config.app.url.trim()) {
        const rawUrl = config.app.url.trim()
        appUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`
      }
    }
    catch { /* best-effort — keep the generic fallback */ }
  }

  const { info, servers } = documentHeader(openapiSecurity, { appName, appUrl, servers: options.servers })

  // The login cookie's name, for the cookie scheme. From committed config, so
  // it is the same on every machine.
  let cookieName = 'auth-token'
  let apiKeyHeader = 'X-Api-Key'

  try {
    const { config } = await import('@stacksjs/config')
    const authConfig = config.auth as { cookie?: { name?: unknown }, apiKeys?: { header?: unknown } } | undefined
    if (typeof authConfig?.cookie?.name === 'string' && authConfig.cookie.name.length > 0) cookieName = authConfig.cookie.name
    if (typeof authConfig?.apiKeys?.header === 'string' && authConfig.apiKeys.header.length > 0) apiKeyHeader = authConfig.apiKeys.header
  }
  catch { /* the default names */ }
  const availableSchemes: Record<string, SecuritySchemeObject> = { ...defaultSecuritySchemes(cookieName, apiKeyHeader), ...openapiSecurity.securitySchemes }
  const usedSchemes = new Set<string>()
  const usedTags = new Set<string>()

  const spec: OpenApiSpec = {
    openapi: '3.1.0',
    jsonSchemaDialect: 'https://spec.openapis.org/oas/3.1/dialect/base',
    info,
    servers,
    tags: [],
    paths: {},
    ...(options.webhooks && Object.keys(options.webhooks).length > 0 ? { webhooks: options.webhooks } : {}),
    components: { schemas: {} },
  }

  const modelApis = Object.values(modelRegistry)
    .map(model => ({ name: String(model.name), path: modelApiPath(model), schema: modelDefinitionToSchema(model) }))
    .filter((entry): entry is { name: string, path: string, schema: SchemaObject } => entry.path !== null)
    .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)

  for (const model of modelApis) spec.components.schemas[model.name] = model.schema

  const operationIds = new Set<string>()

  for (const { route: r, oasPath, method } of routes) {
    if (!spec.paths[oasPath]) spec.paths[oasPath] = {}

    const paramNames: string[] = []

    for (const m of r.path.matchAll(/\{(\w+)\}/g)) {
      if (m[1]) paramNames.push(m[1])
    }

    for (const m of r.path.matchAll(/(?:^|\/):(\w+)(?=$|\/)/g)) {
      if (m[1]) paramNames.push(m[1])
    }

    // Try to resolve the action behind this route via the route name —
    // most projects use the convention `route.<METHOD>('/path', 'Actions/<Name>').name('foo')`
    // and the action lives at `app/Actions/<Name>.ts`. We only attempt
    // this for non-GET requests, since GET typically has no body.
    const preferredOperationId = r.name ?? `${method}_${oasPath.replace(/[^a-z0-9]/gi, '_')}`
    let operationId = preferredOperationId

    if (operationIds.has(operationId)) {
      operationId = `${preferredOperationId}_${method}`
      let suffix = 2
      while (operationIds.has(operationId)) operationId = `${preferredOperationId}_${method}_${suffix++}`
    }

    operationIds.add(operationId)
    const op: OpenApiPathItem[string] = {
      summary: r.name ?? r.path,
      operationId,
      parameters: paramNames.map(name => ({
        name,
        in: 'path',
        required: true,
        schema: { type: 'string' },
      })),
      responses: {
        200: {
          description: 'Successful response',
          content: { 'application/json': { schema: { type: 'object' } } },
        },
        422: { description: 'Validation failed' },
        500: { description: 'Server error' },
      },
    }

    const modelApi = modelApis.find(model => oasPath === model.path || oasPath === `${model.path}/{id}`)

    if (modelApi) {
      const dataSchema: SchemaObject = oasPath === modelApi.path && method === 'get'
        ? { type: 'array', items: modelApi.schema }
        : modelApi.schema
      const responseSchema: SchemaObject = { type: 'object', properties: { data: dataSchema }, required: ['data'] }
      const responseExample = generateSchemaExample(responseSchema)
      op.responses[200]!.content = {
        'application/json': {
          schema: responseSchema,
          ...(responseExample !== undefined ? { example: responseExample } : {}),
        },
      }

      if (method === 'post' && oasPath === modelApi.path) {
        op.responses[201] = { ...op.responses[200]!, description: 'Created' }
        delete op.responses[200]
      }
    }

    /*
     * The action, from the handler the route was registered with.
     *
     * This used to title-case the route *name* into a guessed file path
     * (`posts.store` → `Actions/PostsStoreAction`), which meant an input schema
     * appeared only for routes that both carried a name and happened to follow
     * that convention. Every other endpoint was documented as accepting
     * nothing - not "unknown", *nothing* - and a client generated from the
     * document therefore took no arguments and could not call them.
     *
     * `handler` is the string the route was actually registered with, so this
     * is a lookup rather than a guess. An inline function handler has no file
     * to read, and reports nothing, which is honest.
     */
    /*
     * A route registered with the action object itself - the typed-router form
     * - already has it in hand and there is no file to look for. Preferred
     * over the handler string for exactly that reason, and it is what keeps
     * typed routes from being documented as taking no input at all.
     */
    const action = (r as { action?: Record<string, unknown> }).action
      ?? (r.handler ? await loadAction(r.handler) : null)
    const validations = action && typeof action.validations === 'object' && action.validations !== null
      ? action.validations as Record<string, unknown>
      : null

    const explicitTags = Array.isArray(action?.tags)
      ? (action.tags as unknown[]).filter((t): t is string => typeof t === 'string' && t.trim().length > 0).map(t => t.trim())
      : []
    const opTags = explicitTags.length > 0 ? explicitTags : [inferRouteTag(oasPath, action)]
    op.tags = opTags
    for (const tag of opTags) usedTags.add(tag)

    op.responses = describedResponses(action, op.responses)

    const routeDeprecation = (r as { deprecation?: RouteDeprecationMetadata }).deprecation
      ?? (action?.deprecation as RouteDeprecationMetadata | undefined)
      ?? (action?.deprecated === true ? true : undefined)
    if (routeDeprecation)
      applyOperationDeprecation(op, routeDeprecation)

    // Who may call it, from the middleware on the route (stacksjs/stacks#3576).
    // A route with none authenticating is marked public explicitly, so a
    // client knows to send nothing rather than guessing.
    const security = operationSecurity(r.middleware, openapiSecurity)
    op.security = security.security

    for (const requirement of security.security) {
      for (const scheme of Object.keys(requirement)) usedSchemes.add(scheme)
    }

    if (security.scopes.length > 0) op['x-required-scopes'] = security.scopes

    for (const [status, response] of Object.entries(securityResponses(security))) {
      if (!op.responses[status]) op.responses[status] = response
    }

    /*
     * Headers the request carries, for endpoints whose inputs are not fields.
     *
     * An upload whose body is the file has nothing in `validations` to publish
     * - its name and its digest arrive as headers - so without these it
     * documents nothing at all and a caller reads the source instead. Declared
     * before the query parameters below, because a header is an input the same
     * way a query string is and the two lists are one list in OpenAPI.
     */
    const requestHeaders = (action as { requestHeaders?: Record<string, unknown> })?.requestHeaders

    if (requestHeaders && typeof requestHeaders === 'object') {
      for (const [name, header] of Object.entries(requestHeaders)) {
        const shape = header as { description?: unknown, required?: unknown, schema?: unknown }

        if (!shape || typeof shape !== 'object' || typeof shape.description !== 'string')
          continue

        op.parameters?.push({
          name,
          in: 'header',
          description: shape.description,
          required: shape.required === true,
          schema: (shape.schema && typeof shape.schema === 'object' ? shape.schema : { type: 'string' }) as SchemaObject,
        })
      }
    }

    if (validations && Object.keys(validations).length > 0) {
      const resolvedValidations = await resolveValidationsForOpenApi(validations)
      const documentDeleteBody = (action as { documentDeleteBody?: boolean })?.documentDeleteBody === true

      if (method === 'get' || method === 'head' || (method === 'delete' && !documentDeleteBody)) {
        /*
         * Query parameters, not a body.
         *
         * A GET with a body is a request most intermediaries drop silently, so
         * a document that describes one produces a client that appears to work
         * locally and loses its arguments behind the first proxy. DELETE goes
         * the same way for the same reason.
         *
         * Path parameters are already in the list and win: a field that
         * appears in both is the same value, and declaring it twice makes the
         * document invalid.
         */
        op.parameters?.push(...validationQueryParameters(resolvedValidations, paramNames))
      }
      else {
        op.requestBody = buildRequestBody(resolvedValidations)
      }
    }

    spec.paths[oasPath][method] = op
  }

  spec.tags = [...usedTags]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map(name => ({ name }))

  const securitySchemes = Object.fromEntries([...usedSchemes].sort().map(name => {
    const scheme = availableSchemes[name]
    if (!scheme)
      throw new Error(`[generateOpenApi] Middleware is mapped to the security scheme "${name}", which config/security.ts api.openapi.securitySchemes does not define.`)

    return [name, scheme]
  }))
  if (Object.keys(securitySchemes).length > 0) spec.components.securitySchemes = securitySchemes

  if (options.write !== false) {
    // Persist for build pipelines that want the file on disk; in dev,
    // the live route at GET /__openapi.json regenerates on every hit so
    // schema changes don't require a rebuild step.
    /*
     * `Bun.write` rather than a writer, because a writer does not truncate.
     *
     * A document that gets *shorter* - a route removed, a schema simplified -
     * was being written over a longer one, leaving the tail of the previous
     * file after the closing brace. The result parses as valid JSON followed by
     * garbage, so every consumer fails at once with "extra data" and no clue
     * which of them wrote it. The types and the client always used
     * `Bun.write`, which is why they never had this and the document did; all
     * three are written the same way now.
     */
    for (const artifact of await renderOpenApiArtifacts(spec))
      await Bun.write(path.frameworkPath(artifact.path), artifact.content)
  }

  return spec
}

/**
 * The document's `info` and `servers`.
 *
 * `servers` passed to the generator win, then `api.openapi.servers` and
 * `api.openapi.info` from config/security.ts, then what the environment says
 * (`appName` and `appUrl`, which the portable document leaves at their
 * defaults because `APP_NAME` and `APP_URL` differ per machine). Declared
 * config is committed, so it holds in the portable document too.
 */
export function documentHeader(
  declared: Pick<OpenApiSecurityConfig, 'info' | 'servers'>,
  environment: { appName: string, appUrl?: string, servers?: OpenApiServer[] },
): { info: OpenApiSpec['info'], servers: OpenApiServer[] } {
  const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.trim() : undefined
  const declaredServers = Array.isArray(declared.servers) ? declared.servers.filter(server => text(server?.url)) : []
  const description = text(declared.info?.description)
  return {
    info: {
      title: text(declared.info?.title) ?? environment.appName,
      version: text(declared.info?.version) ?? '1.0.0',
      ...(description ? { description } : {}),
    },
    servers: environment.servers && environment.servers.length > 0
      ? environment.servers
      : declaredServers.length > 0
        ? declaredServers
        : environment.appUrl
          ? [{ url: environment.appUrl, description: 'Application server' }]
          : [{ url: '/', description: 'Current server' }],
  }
}

/** One generated file: its path under `storage/framework/` and its content. */
export interface OpenApiArtifact {
  path: string
  content: string
}

/**
 * The document, its types and its client, as `generateOpenApi` writes them.
 *
 * The types and the client come from the same document in the same step.
 * Emitting them from a separate command is how they drift: the document
 * gets regenerated by whoever added a route, the client does not, and the
 * mismatch surfaces as a client that cannot call an endpoint that plainly
 * exists.
 */
export async function renderOpenApiArtifacts(spec: OpenApiSpec): Promise<OpenApiArtifact[]> {
  const { renderOpenApiTypes } = await import('./generate-types')
  const { renderApiClient } = await import('./generate-client')
  return [
    { path: 'api/openapi.json', content: JSON.stringify(spec, null, 2) },
    { path: 'api/api-types.ts', content: renderOpenApiTypes(spec) },
    { path: 'api/client.ts', content: renderApiClient(spec, { name: spec.info.title }) },
  ]
}

/**
 * What a published document needs beyond being valid JSON: an id and a
 * summary on every operation, ids that are unique, path parameters marked
 * required, and at least one error response, so a generated client has a
 * branch for failure. Returns one line per problem.
 */
export function lintOpenApi(spec: Pick<OpenApiSpec, 'paths'>): string[] {
  const problems: string[] = []
  const ids = new Map<string, string>()

  for (const [route, item] of Object.entries(spec.paths ?? {})) {
    for (const [method, operation] of Object.entries(item)) {
      if (!operation || typeof operation !== 'object') continue

      const where = `${method.toUpperCase()} ${route}`
      if (!operation.operationId) problems.push(`${where}: no operationId`)
      else if (ids.has(operation.operationId)) problems.push(`${where}: operationId ${operation.operationId} is also used by ${ids.get(operation.operationId)}`)
      else ids.set(operation.operationId, where)
      if (!operation.summary) problems.push(`${where}: no summary`)

      for (const parameter of operation.parameters ?? []) {
        if (parameter.in === 'path' && !parameter.required) problems.push(`${where}: path parameter ${parameter.name} is not required`)
      }

      if (!Object.keys(operation.responses ?? {}).some(status => /^[45]\d\d$/.test(status)))
        problems.push(`${where}: no error response`)
    }
  }

  return problems
}

/** The outcome of {@link checkOpenApi}. */
export interface OpenApiCheck {
  /** Generated files whose committed copy differs from a fresh generation (paths under `storage/framework/`). */
  stale: string[]
  /** {@link lintOpenApi} problems in the fresh document. */
  problems: string[]
}

/**
 * Compare the committed document, types and client with a fresh portable
 * generation, and lint the document. For CI: a route or validation that
 * changed without `buddy generate:openapi-spec` being run shows up as stale.
 */
export async function checkOpenApi(options: Omit<GenerateOpenApiOptions, 'write'> = {}): Promise<OpenApiCheck> {
  const spec = await generateOpenApi({ ...options, write: false })
  const stale: string[] = []

  for (const artifact of await renderOpenApiArtifacts(spec)) {
    const file = Bun.file(path.frameworkPath(artifact.path))
    const committed = await file.exists() ? await file.text() : null
    if (committed !== artifact.content) stale.push(artifact.path)
  }

  return { stale, problems: lintOpenApi(spec) }
}
