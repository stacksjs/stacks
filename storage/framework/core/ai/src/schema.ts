/** Shared JSON shape validation for AI output and MCP input. Supports type, enum, const,
 * properties, required, additionalProperties:false, items, bounds, pattern, format
 * (email, uri/url, uuid, date-time, date), and combinators (anyOf, oneOf, allOf).
 * This is a constrained schema vocabulary, not a general JSON Schema engine. */
function typeMatches(value: unknown, type: string): boolean {
  if (type === 'array') return Array.isArray(value)
  if (type === 'integer') return typeof value === 'number' && Number.isInteger(value)
  if (type === 'object') return typeof value === 'object' && value !== null && !Array.isArray(value)
  if (type === 'null') return value === null

  return typeof value === type && (type !== 'number' || Number.isFinite(value))
}

const MAX_SCHEMA_DEPTH = 32
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i
const URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31)
    return false

  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

function validateStringFormat(value: string, format: string): boolean {
  switch (format) {
    case 'email':
      return EMAIL_RE.test(value) && !value.includes('..')
    case 'uri':
    case 'url': {
      if (!URI_SCHEME_RE.test(value))
        return false
      try {
        // eslint-disable-next-line no-new
        new URL(value)
        return true
      }
      catch {
        return false
      }
    }
    case 'uuid':
      return UUID_RE.test(value)
    case 'date': {
      const m = DATE_RE.exec(value)
      if (!m) return false
      return isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))
    }
    case 'date-time': {
      const m = DATE_TIME_RE.exec(value)
      if (!m) return false
      const year = Number(m[1])
      const month = Number(m[2])
      const day = Number(m[3])
      const hour = Number(m[4])
      const minute = Number(m[5])
      const second = Number(m[6])
      return isValidCalendarDate(year, month, day)
        && hour >= 0 && hour <= 23
        && minute >= 0 && minute <= 59
        && second >= 0 && second <= 60
        && !Number.isNaN(Date.parse(value.replace(' ', 'T')))
    }
    default:
      // Unknown formats are ignored per JSON Schema specification.
      return true
  }
}

const MAX_REGEX_PATTERN_LENGTH = 256
const MAX_REGEX_CACHE_ENTRIES = 512
const NESTED_QUANTIFIER_RE = /\([^)]*[+*][^)]*\)[+*{]|(?:[+*]|\{\d+,\d*\})\)?[+*{]/
const compiledPatternCache = new Map<string, RegExp>()

export function compileSafePattern(pattern: string): RegExp {
  if (pattern.length > MAX_REGEX_PATTERN_LENGTH)
    throw new RangeError(`Schema regex pattern exceeds maximum length of ${MAX_REGEX_PATTERN_LENGTH} characters`)
  if (NESTED_QUANTIFIER_RE.test(pattern))
    throw new RangeError('Schema regex pattern contains unsafe nested quantifiers')

  const cached = compiledPatternCache.get(pattern)
  if (cached) return cached

  const compiled = new RegExp(pattern)

  if (compiledPatternCache.size >= MAX_REGEX_CACHE_ENTRIES) {
    const oldest = compiledPatternCache.keys().next().value
    if (oldest !== undefined) compiledPatternCache.delete(oldest)
  }

  compiledPatternCache.set(pattern, compiled)
  return compiled
}

export type JsonSchemaType = 'string' | 'number' | 'integer' | 'boolean' | 'null' | 'array' | 'object'

export interface JsonSchemaObject {
  type?: JsonSchemaType | readonly JsonSchemaType[] | (string & {}) | readonly string[]
  const?: unknown
  enum?: readonly unknown[]
  pattern?: string
  minLength?: number
  maxLength?: number
  format?: string
  minimum?: number
  maximum?: number
  minItems?: number
  maxItems?: number
  items?: JsonSchemaObject
  required?: readonly string[]
  properties?: Readonly<Record<string, JsonSchemaObject>>
  additionalProperties?: boolean | JsonSchemaObject
  allOf?: readonly JsonSchemaObject[]
  anyOf?: readonly JsonSchemaObject[]
  oneOf?: readonly JsonSchemaObject[]
  [key: string]: unknown
}

/**
 * Constrained JSON Schema literal shape (without a bare index signature) used
 * to distinguish literal schemas passed for compile-time inference from
 * explicit target data types in generic overloads like `defineTool` and
 * `generateObject`.
 */
export type TypedJsonSchema =
  | { readonly type: JsonSchemaType | readonly JsonSchemaType[], readonly description?: string }
  | { readonly properties: Readonly<Record<string, JsonSchemaObject>>, readonly required?: readonly string[], readonly description?: string }
  | { readonly enum: readonly unknown[], readonly description?: string }
  | { readonly const: unknown, readonly description?: string }
  | { readonly anyOf: readonly JsonSchemaObject[], readonly description?: string }
  | { readonly oneOf: readonly JsonSchemaObject[], readonly description?: string }

type InferPrimitiveJsonType<T> =
  T extends 'string' ? string
    : T extends 'number' | 'integer' ? number
      : T extends 'boolean' ? boolean
        : T extends 'null' ? null
          : T extends 'array' ? unknown[]
            : T extends 'object' ? Record<string, unknown>
              : unknown

type SimplifySchema<T> = { [K in keyof T]: T[K] } & {}

type InferObjectSchema<
  Props extends Readonly<Record<string, JsonSchemaObject>>,
  Req extends string,
> = string extends keyof Props
  ? Record<string, unknown>
  : SimplifySchema<
      { [K in keyof Props & Req]: InferJsonSchema<Props[K]> }
      & { [K in Exclude<keyof Props, Req>]?: InferJsonSchema<Props[K]> }
    >

/**
 * Zero-codegen TypeScript type inference for the constrained JSON Schema
 * vocabulary validated by {@link validateSchema}.
 */
export type InferJsonSchema<S> =
  S extends { readonly const: infer C }
    ? C
    : S extends { readonly enum: readonly (infer E)[] }
      ? E
      : S extends { readonly anyOf: readonly (infer U)[] }
        ? InferJsonSchema<U>
        : S extends { readonly oneOf: readonly (infer U)[] }
          ? InferJsonSchema<U>
          : S extends { readonly properties: infer Props extends Readonly<Record<string, JsonSchemaObject>> }
            ? InferObjectSchema<
                Props,
                S extends { readonly required: readonly (infer R extends string)[] } ? R : never
              >
            : S extends { readonly type: 'array', readonly items: infer Item }
              ? Array<InferJsonSchema<Item>>
              : S extends { readonly type: readonly (infer T)[] }
                ? InferPrimitiveJsonType<T>
                : S extends { readonly type: infer T extends JsonSchemaType }
                  ? InferPrimitiveJsonType<T>
                  : Record<string, unknown>

export function validateSchema(value: unknown, schema: JsonSchemaObject, path = '$', depth = 0): string[] {
  if (depth > MAX_SCHEMA_DEPTH)
    return [`${path} exceeds maximum nesting depth (${MAX_SCHEMA_DEPTH})`]

  const errors: string[] = []

  if (schema.type) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type]
    if (!allowed.some((type: string) => typeMatches(value, type)))
      return [`${path} must be ${allowed.join(' or ')}`]
  }

  if (Object.hasOwn(schema, 'const') && !Object.is(schema.const, value))
    errors.push(`${path} must equal ${String(schema.const)}`)
  if (schema.enum && !schema.enum.some((candidate: unknown) => Object.is(candidate, value)))
    errors.push(`${path} must be one of ${schema.enum.join(', ')}`)

  if (typeof value === 'string') {
    const length = [...value].length

    if (schema.pattern) {
      try {
        if (!compileSafePattern(String(schema.pattern)).test(value))
          errors.push(`${path} does not match the required pattern`)
      }
      catch {
        errors.push(`${path} has an invalid or unsafe pattern`)
      }
    }

    if (schema.minLength !== undefined && length < schema.minLength)
      errors.push(`${path} must contain at least ${schema.minLength} characters`)
    if (schema.maxLength !== undefined && length > schema.maxLength)
      errors.push(`${path} must contain at most ${schema.maxLength} characters`)
    if (typeof schema.format === 'string' && !validateStringFormat(value, schema.format))
      errors.push(`${path} must be a valid ${schema.format}`)
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum)
      errors.push(`${path} must be at least ${schema.minimum}`)
    if (schema.maximum !== undefined && value > schema.maximum)
      errors.push(`${path} must be at most ${schema.maximum}`)
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems)
      errors.push(`${path} must contain at least ${schema.minItems} items`)
    if (schema.maxItems !== undefined && value.length > schema.maxItems)
      errors.push(`${path} must contain at most ${schema.maxItems} items`)
    const itemSchema = schema.items

    if (itemSchema) {
      value.forEach((item, index) => errors.push(...validateSchema(item, itemSchema, `${path}[${index}]`, depth + 1)))
    }
  }

  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>

    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(record, key))
        errors.push(`${path}.${key} is required`)
    }

    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      if (Object.hasOwn(record, key))
        errors.push(...validateSchema(record[key], child as JsonSchemaObject, `${path}.${key}`, depth + 1))
    }

    if (schema.additionalProperties === false) {
      const known = new Set(Object.keys(schema.properties ?? {}))

      for (const key of Object.keys(record)) {
        if (!known.has(key))
          errors.push(`${path}.${key} is not allowed`)
      }
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      if (branch && typeof branch === 'object')
        errors.push(...validateSchema(value, branch as JsonSchemaObject, path, depth + 1))
    }
  }

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const matched = schema.anyOf.some((branch: unknown) =>
      branch && typeof branch === 'object' && validateSchema(value, branch as JsonSchemaObject, path, depth + 1).length === 0,
    )
    if (!matched)
      errors.push(`${path} does not match any allowed schema in anyOf`)
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const matchCount = schema.oneOf.filter((branch: unknown) =>
      branch && typeof branch === 'object' && validateSchema(value, branch as JsonSchemaObject, path, depth + 1).length === 0,
    ).length
    if (matchCount !== 1)
      errors.push(`${path} must match exactly one schema in oneOf (matched ${matchCount})`)
  }

  return errors
}
