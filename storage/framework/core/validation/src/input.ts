import { applyConditionals } from './conditional'

/** Validation failures at a custom action boundary retain their HTTP status. */
export class InputValidationError extends Error {
  readonly status = 422
}

export async function readJsonObject(request: { json: () => Promise<unknown> }): Promise<Record<string, unknown>> {
  let body: unknown
  try { body = await request.json() }
  catch { throw new InputValidationError('Send a valid JSON object') }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new InputValidationError('Send a JSON object')

  return body as Record<string, unknown>
}

export function parsePositiveId(value: unknown): number {
  if (typeof value !== 'string' && typeof value !== 'number') throw new InputValidationError('Invalid identifier')
  // Decimal digits only. `Number` also reads `0x10`, `1e3`, `0b11` and `+3`,
  // so `/posts/0x10` loaded post 16.
  if (typeof value === 'string' && !/^\d+$/.test(value.trim())) throw new InputValidationError('Invalid identifier')

  const id = Number(value)
  if (!Number.isSafeInteger(id) || id <= 0) throw new InputValidationError('Invalid identifier')

  return id
}

export function parseTextInput(value: unknown, field: string, required: true, maxLength?: number): string
export function parseTextInput(value: unknown, field: string, required?: boolean, maxLength?: number): string | null

export function parseTextInput(value: unknown, field: string, required = false, maxLength?: number): string | null {
  if (maxLength !== undefined && (!Number.isSafeInteger(maxLength) || maxLength < 0)) throw new RangeError('Text length must be a non-negative safe integer')
  if (value == null && !required) return null
  if (typeof value !== 'string') throw new InputValidationError(`${field} must be text`)

  const text = value.trim()
  // Characters, as a database column counts them: `.length` counts UTF-16
  // units, so 200 emoji were 400 and failed a 255-character limit.
  if (maxLength !== undefined && [...text].length > maxLength) throw new InputValidationError(`${field} is too long`)
  if (!text && required) throw new InputValidationError(`${field} is required`)

  return text || null
}

export function parseNumberInput(value: unknown, field: string, min: number, max: number, integer = false): number | null {
  // Infinite endpoints explicitly mean unbounded, but the interval must contain finite numbers.
  if (typeof min !== 'number' || typeof max !== 'number' || Number.isNaN(min) || Number.isNaN(max) || min > max || min === Infinity || max === -Infinity) throw new RangeError('Invalid numeric bounds')
  if (value == null || value === '') return null
  // A decimal number. `Number` also reads `0x10`, `0b11` and `0o7`, which a
  // number typed into a form never means, and text that is no number at all
  // was reported as out of range.
  if ((typeof value !== 'number' && typeof value !== 'string') || (typeof value === 'string' && !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())))
    throw new InputValidationError(`${field} must be a number`)

  const number = Number(value)
  if (!Number.isFinite(number) || number < min || number > max || (Number.isInteger(number) && !Number.isSafeInteger(number)) || (integer && !Number.isInteger(number))) throw new InputValidationError(`${field} is out of range`)

  return Object.is(number, -0) ? 0 : number
}

/**
 * Supports form booleans without treating arbitrary text or objects as consent.
 *
 * `on` is what a checked checkbox sends when it has no `value` attribute, and
 * `off` what some form libraries send for an unchecked one. Refusing them
 * made a plain `<input type="checkbox">` a 422, and callers patched it in.
 */
export function parseBooleanInput(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined
  if (value === true || value === 'true' || value === 1 || value === '1' || value === 'on') return true
  if (value === false || value === 'false' || value === 0 || value === '0' || value === 'off') return false

  throw new InputValidationError(`${field} must be a boolean`)
}

export interface InputValidatableModel {
  getDefinition: () => { attributes?: Record<string, { validation?: { rule?: { validate(value: unknown): { valid: boolean } } } }> }
}

/** Validate supplied fields only, so partial updates use the model's own rules. */
export function validateModelInput(model: InputValidatableModel, values: Record<string, unknown>): void {
  const attributes = model.getDefinition().attributes ?? {}
  const context: Record<string, unknown> = Object.assign(Object.create(null), values)

  for (const field of Object.keys(attributes)) {
    const column = field.replace(/([a-z\d])([A-Z])/g, '$1_$2').replace(/([A-Z])([A-Z][a-z])/g, '$1_$2').toLowerCase()

    if (Object.hasOwn(values, field) || Object.hasOwn(values, column)) {
      context[field] = context[column] = Object.hasOwn(values, field) ? values[field] : values[column]
    }
  }

  for (const [field, value] of Object.entries(values)) {
    const attribute = Object.prototype.hasOwnProperty.call(attributes, field) ? field : Object.keys(attributes).find(key => key === field || key.replace(/([a-z\d])([A-Z])/g, '$1_$2').replace(/([A-Z])([A-Z][a-z])/g, '$1_$2').toLowerCase() === field)
    const rule = attribute ? attributes[attribute]?.validation?.rule : undefined
    if (rule && !applyConditionals(rule, context).validate(value).valid) throw new InputValidationError(`Invalid ${field.replaceAll('_', ' ')}`)
  }
}

/** Membership guard for boundaries that provide their own protocol error response. */
export function isEnumInput<const T extends readonly string[]>(value: unknown, choices: T): value is T[number] {
  return typeof value === 'string' && choices.includes(value)
}

/** Exact enum membership without turning objects or numbers into text. */
export function parseEnumInput<const T extends readonly string[]>(value: unknown, field: string, choices: T): T[number] {
  if (!isEnumInput(value, choices)) throw new InputValidationError(`${field} must be ${choices.join(', ')}`)

  return value
}

/** Validate a bounded enum list as an ordered set, without silently dropping invalid entries. */
export function parseEnumListInput<const T extends readonly string[]>(value: unknown, field: string, choices: T, minItems = 1, maxItems = 100): T[number][] {
  if (!Number.isSafeInteger(minItems) || !Number.isSafeInteger(maxItems) || minItems < 0 || maxItems < minItems) throw new RangeError('Invalid enum list bounds')
  if (!Array.isArray(value) || value.length < minItems || value.length > maxItems) throw new InputValidationError(`${field} must contain ${minItems} to ${maxItems} entries`)

  const unique = [...new Set(Array.from(value, item => parseEnumInput(item, field, choices)))]
  if (unique.length < minItems) throw new InputValidationError(`${field} must contain at least ${minItems} distinct entries`)

  return unique
}

/** A JSON record boundary for nested action input, without accepting arrays or class instances. */
export function parseObjectInput(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new InputValidationError(`${field} must be a JSON object`)

  return value as Record<string, unknown>
}

/** Validate the entire collection before callers inspect or persist any item. */
export function parseArrayInput(value: unknown, field: string, minItems = 0, maxItems = 100): unknown[] {
  if (!Number.isSafeInteger(minItems) || !Number.isSafeInteger(maxItems) || minItems < 0 || maxItems < minItems) throw new RangeError('Invalid array bounds')
  if (!Array.isArray(value) || value.length < minItems || value.length > maxItems) throw new InputValidationError(`${field} must contain ${minItems} to ${maxItems} entries`)

  return value
}

/** Bounded recipient/resource selections retain unique safe IDs in their input order. */
export function parsePositiveIdListInput(value: unknown, field: string, minItems = 1, maxItems = 100): number[] {
  const items = parseArrayInput(value, field, minItems, maxItems)
  let ids: number[]
  try { ids = Array.from(items, parsePositiveId) }
  catch (error) {
    if (error instanceof InputValidationError) throw new InputValidationError(`${field} contains an invalid identifier`)

    throw error
  }

  const unique = [...new Set(ids)]
  if (unique.length < minItems) throw new InputValidationError(`${field} must contain at least ${minItems} distinct entries`)

  return unique
}

/** Decode SQL/form booleans. The caller explicitly chooses the fallback for absent or corrupt data. */
export function storedBoolean(value: unknown, fallback: boolean): boolean {
  if (value == null) return fallback

  try { return parseBooleanInput(value, 'Stored value') ?? fallback }
  catch (error) {
    if (error instanceof InputValidationError) return fallback

    throw error
  }
}

/** The nullable adapter for record serializers and optional identifiers. */
export function positiveIdOrNull(value: unknown): number | null {
  try { return parsePositiveId(value) }
  catch (error) {
    if (error instanceof InputValidationError) return null

    throw error
  }
}
