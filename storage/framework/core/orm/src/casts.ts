import { getDatabaseDialect, parseSqlDate, parseSqlDateTime, sqlDateTime } from '@stacksjs/database/runtime'

export type CastType = 'string' | 'number' | 'boolean' | 'json' | 'datetime' | 'date' | 'array' | 'integer' | 'float'

/**
 * Simple single-column custom caster interface.
 */
export interface CasterInterface {
  get(value: unknown): unknown
  set(value: unknown): unknown
}

/**
 * Eloquent-style value-object / multi-attribute caster.
 *
 * `get(model, key, value, attributes)` can assemble a value object from one or
 * more columns (e.g. `new Address(attributes.street, attributes.city)`).
 * `set(model, key, value, attributes)` can return either a single scalar or a
 * plain record `{ street: ..., city: ... }` that spreads into multiple columns.
 */
export interface CastsAttributes<TGet = unknown, TSet = unknown> {
  get(model: Record<string, unknown>, key: string, value: unknown, attributes: Record<string, unknown>): TGet
  set(model: Record<string, unknown>, key: string, value: TSet, attributes: Record<string, unknown>): unknown | Record<string, unknown>
}

/**
 * Declarative enum cast definition:
 *   `casts: { status: { type: 'enum', values: StatusEnum } }`
 * Accepts TypeScript string/numeric enums, `as const` objects, or arrays of allowed values.
 */
export interface EnumCastDefinition<TEnum = Record<string, string | number> | readonly (string | number)[]> {
  readonly type: 'enum'
  readonly values: TEnum
}

export type CastDefinition = CastType | CasterInterface | CastsAttributes | EnumCastDefinition

export class InvalidEnumCastError extends TypeError {
  readonly attribute: string
  readonly value: unknown
  readonly allowed: ReadonlyArray<string | number>

  constructor(attribute: string, value: unknown, allowed: ReadonlyArray<string | number>) {
    super(`[ORM] Invalid enum value ${JSON.stringify(value)} for attribute "${attribute}". Allowed values: ${allowed.map(v => JSON.stringify(v)).join(', ')}`)
    this.name = 'InvalidEnumCastError'
    this.attribute = attribute
    this.value = value
    this.allowed = allowed
  }
}

const MAX_JSON_PARSE_FAILURE_SEEN = 1024
const jsonParseFailureSeen = new Set<string>()

function logJsonParseFailure(raw: unknown, err: unknown): void {
  const preview = typeof raw === 'string' ? raw.slice(0, 80) : String(raw)
  const key = `${typeof raw}:${preview}`
  if (jsonParseFailureSeen.has(key)) return

  if (jsonParseFailureSeen.size >= MAX_JSON_PARSE_FAILURE_SEEN) {
    const oldest = jsonParseFailureSeen.values().next().value
    if (oldest !== undefined) jsonParseFailureSeen.delete(oldest)
  }

  jsonParseFailureSeen.add(key)
  const message = err instanceof Error ? err.message : String(err)
  // eslint-disable-next-line no-console
  console.error(`[orm] JSON cast failed to parse value (returning null): ${message} - value preview: ${JSON.stringify(preview)}`)
}

export const builtInCasters: Record<CastType, CasterInterface> = {
  string: {
    get: (v) => v != null ? String(v) : null,
    set: (v) => v != null ? String(v) : null,
  },
  number: {
    get: (v) => v != null ? Number(v) : null,
    set: (v) => v != null ? Number(v) : null,
  },
  integer: {
    get: (v) => {
      if (v == null) return null

      const n = Math.trunc(Number(v))
      return Object.is(n, -0) ? 0 : n
    },
    set: (v) => {
      if (v == null) return null

      const n = Math.trunc(Number(v))
      return Object.is(n, -0) ? 0 : n
    },
  },
  float: {
    get: (v) => v != null ? Number.parseFloat(String(v)) : null,
    set: (v) => v != null ? Number.parseFloat(String(v)) : null,
  },
  boolean: {
    get: (v) => v == null ? null : (v === 1 || v === '1' || v === true || v === 'true'),
    set: (v) => {
      if (v == null) return null

      const bool = v === true || v === 1 || v === '1' || v === 'true'
      return getDatabaseDialect() === 'postgres' ? bool : (bool ? 1 : 0)
    },
  },
  json: {
    get: (v) => {
      if (v == null) return null

      if (typeof v === 'string') {
        try {
          return JSON.parse(v)
        }
        catch (err) {
          logJsonParseFailure(v, err)
          return null
        }
      }

      return v
    },
    set: (v) => {
      if (v == null) return null

      if (typeof v === 'string') {
        try {
          JSON.parse(v)
          return v
        }
        catch {
          return JSON.stringify(v)
        }
      }

      return JSON.stringify(v)
    },
  },
  datetime: {
    get: (v) => v == null || v === '' ? null : v instanceof Date ? (Number.isNaN(v.getTime()) ? null : v) : parseSqlDateTime(v as string),
    set: (v) => v instanceof Date ? (Number.isNaN(v.getTime()) ? null : sqlDateTime(v)) : v,
  },
  date: {
    get: (v) => v == null || v === '' ? null : v instanceof Date ? (Number.isNaN(v.getTime()) ? null : v) : parseSqlDateTime(v as string),
    // parseSqlDate, not toISOString(): a Date at local midnight (how MySQL
    // returns a DATE, and how `new Date(y, m, d)` builds one) is the day
    // before in UTC on a host east of UTC, so every save moved it back a day.
    set: (v) => v instanceof Date ? parseSqlDate(v) : v,
  },
  array: {
    get: (v) => {
      if (v == null) return []
      if (Array.isArray(v)) return v

      if (typeof v === 'string') {
        try {
          const parsed = JSON.parse(v)
          return Array.isArray(parsed) ? parsed : []
        }
        catch {
          return []
        }
      }

      return []
    },
    set: (v) => {
      if (v == null) return null

      return Array.isArray(v) ? JSON.stringify(v) : v
    },
  },
}

/** Extract valid values from a TS enum object (ignoring reverse numeric mappings) or readonly array. */
export function extractEnumValues(enumSource: Record<string, string | number> | readonly (string | number)[]): Array<string | number> {
  if (Array.isArray(enumSource))
    return [...enumSource]

  const values: Array<string | number> = []
  const record = enumSource as Record<string, string | number>

  for (const [key, value] of Object.entries(record)) {
    // TypeScript numeric enums emit reverse keys `{ '0': 'Draft', Draft: 0 }`: skip the reverse string entry.
    if (typeof value === 'string' && Object.hasOwn(record, value) && typeof record[value] === 'number' && String(record[value]) === key)
      continue

    values.push(value)
  }

  return values
}

export type EnumCastSource = Record<string, string | number> | readonly (string | number)[]

/** Create a declarative enum cast definition for use in `defineModel({ casts: { ... } })`. */
export function enumCast<TEnum extends EnumCastSource>(
  values: TEnum,
): EnumCastDefinition<TEnum> {
  return { type: 'enum', values }
}

export function isEnumCastDefinition(cast: unknown): cast is EnumCastDefinition {
  return Boolean(cast && typeof cast === 'object' && (cast as { type?: unknown }).type === 'enum' && 'values' in (cast as object))
}

export function isMultiAttributeCaster(cast: unknown): cast is CastsAttributes {
  if (!cast || typeof cast !== 'object' || isEnumCastDefinition(cast)) return false

  const c = cast as { get?: unknown, set?: unknown }
  return typeof c.get === 'function' && typeof c.set === 'function' && (c.get.length >= 2 || c.set.length >= 2)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value instanceof Date) return false

  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export interface ResolvedModelCast {
  attr: string
  definition: CastDefinition
  kind: 'simple' | 'multi' | 'enum'
  caster: CasterInterface | CastsAttributes
  enumValues?: Set<string | number>
  enumList?: Array<string | number>
}

function createEnumCaster(attr: string, values: Array<string | number>): {
  caster: CasterInterface
  enumValues: Set<string | number>
  enumList: Array<string | number>
} {
  const enumValues = new Set<string | number>(values)
  const validate = (v: unknown): unknown => {
    if (v == null) return null
    if (enumValues.has(v as string | number)) return v
    // Handle numeric enums serialized as strings by SQLite/drivers
    if (typeof v === 'string' && v.trim() !== '') {
      const asNum = Number(v)
      if (Number.isFinite(asNum) && enumValues.has(asNum))
        return asNum
    }

    throw new InvalidEnumCastError(attr, v, values)
  }
  return {
    caster: { get: validate, set: validate },
    enumValues,
    enumList: values,
  }
}

const resolvedModelCastsByDefinition = new WeakMap<object, ResolvedModelCast[]>()

export function resolveModelCasts(casts: Record<string, CastDefinition>): ResolvedModelCast[] {
  const attrs = Object.keys(casts)
  const cached = resolvedModelCastsByDefinition.get(casts)

  if (cached && cached.length === attrs.length) {
    let unchanged = true

    for (let index = 0; index < attrs.length; index++) {
      const attr = attrs[index]!

      if (cached[index]?.attr !== attr || cached[index]?.definition !== casts[attr]) {
        unchanged = false
        break
      }
    }

    if (unchanged) return cached
  }

  const resolved: ResolvedModelCast[] = attrs.map((attr) => {
    const definition = casts[attr]!

    if (typeof definition === 'string') {
      if (!Object.hasOwn(builtInCasters, definition))
        throw new Error(`[ORM] Unknown built-in cast type ${JSON.stringify(definition)} for attribute "${attr}"`)

      return { attr, definition, kind: 'simple', caster: builtInCasters[definition as CastType] }
    }

    if (isEnumCastDefinition(definition)) {
      const values = extractEnumValues(definition.values)
      const { caster, enumValues, enumList } = createEnumCaster(attr, values)
      return { attr, definition, kind: 'enum', caster, enumValues, enumList }
    }

    if (isMultiAttributeCaster(definition)) {
      return { attr, definition, kind: 'multi', caster: definition }
    }

    return { attr, definition, kind: 'simple', caster: definition as CasterInterface }
  })

  resolvedModelCastsByDefinition.set(casts, resolved)
  return resolved
}

/**
 * Apply casts in `get` or `set` direction to a plain attribute record.
 * Handles built-in casts, enum casts, single-attribute casters, and
 * multi-attribute `CastsAttributes` (expanding returned plain objects on `set`).
 */
export function castAttributes<T extends Record<string, unknown> | null | undefined>(
  row: T,
  casts: Record<string, CastDefinition>,
  direction: 'get' | 'set',
  model?: Record<string, unknown>,
): T {
  if (!row || typeof row !== 'object') return row

  const result: Record<string, unknown> = { ...row }

  for (const entry of resolveModelCasts(casts)) {
    const { attr, kind, caster } = entry

    if (kind === 'multi') {
      const multi = caster as CastsAttributes

      if (direction === 'set') {
        if (!Object.hasOwn(result, attr)) continue

        const setOut = multi.set.call(multi, model ?? result, attr, result[attr], result)

        if (isPlainRecord(setOut)) {
          if (!Object.hasOwn(setOut, attr)) delete result[attr]
          Object.assign(result, setOut)
        }
        else {
          result[attr] = setOut
        }
      }
      else {
        if (Object.hasOwn(result, attr)) {
          result[attr] = multi.get.call(multi, model ?? result, attr, result[attr], result)
        }
      }
    }
    else {
      if (Object.hasOwn(result, attr)) {
        result[attr] = (caster as CasterInterface)[direction].call(caster, result[attr])
      }
    }
  }

  return result as T
}

/**
 * Invoke a multi-attribute caster's `set` on an instance write (`inst.address = val`).
 * Returns `{ expanded: Record<string, unknown> }` when the caster returned a
 * multi-column map, or `{ value: unknown }` when it returned a single value.
 */
export function applyMultiAttributeSet(
  caster: CastsAttributes,
  model: Record<string, unknown>,
  key: string,
  value: unknown,
  attributes: Record<string, unknown>,
): { isMap: true, columns: Record<string, unknown> } | { isMap: false, value: unknown } {
  const out = caster.set.call(caster, model, key, value, attributes)
  if (isPlainRecord(out))
    return { isMap: true, columns: out }
  return { isMap: false, value: out }
}
