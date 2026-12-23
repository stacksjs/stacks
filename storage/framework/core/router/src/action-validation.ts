/**
 * Declarative action input validation engine.
 *
 * Extracted from `stacks-router.ts` and loaded lazily on first validated
 * action or explicit `validateActionInput()` call so cold server startup
 * skips parsing ~25 KB of validator compilation and coercion code.
 */

import type { ActionValidations, ValidationResult } from '@stacksjs/actions'
import type { EnhancedRequest } from '@stacksjs/bun-router/runtime'
import './request-augmentation'

export interface CompiledFastValidator {
  accept: (value: unknown) => boolean
  ruleCount: number
  isRequired: boolean
}

export type ActionValidationEntry = [
  string,
  ActionValidations[string],
  ReturnType<typeof createValidationFieldLabel>?,
  CompiledFastValidator?,
]

export type CompiledActionValidationEntries = ActionValidationEntry[] & {
  hasConditionals?: boolean
  hasProtoKey?: boolean
  allFastAccept?: boolean
}

const EMPTY_VALIDATION_ERRORS = Object.freeze({}) as Record<string, string[]>
const VALID_ACTION_VALIDATION_RESULT = Object.freeze({
  valid: true,
  errors: EMPTY_VALIDATION_ERRORS,
}) as ValidationResult

const isNonEmptyString = (value: unknown): boolean => typeof value === 'string' && value.length > 0
const isFiniteNumber = (value: unknown): boolean => typeof value === 'number' && Number.isFinite(value)
const isBooleanValue = (value: unknown): boolean => typeof value === 'boolean'

interface InspectableValidatorRule {
  name?: string
  isRequired?: boolean
  rules?: Array<{ name?: string, message?: string, params?: Record<string, unknown> }>
  __conditionals?: unknown[]
}

let validationMessagesModule: typeof import('@stacksjs/validation/messages') | undefined

/** The custom-message helper, loaded the first time a field has a message object. */
function validationMessages(): typeof import('@stacksjs/validation/messages') {
  // eslint-disable-next-line ts/no-require-imports
  return validationMessagesModule ??= require('@stacksjs/validation/messages') as typeof import('@stacksjs/validation/messages')
}

function newInput(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>
}

function assignInput(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  for (const key of Object.keys(source))
    target[key] = source[key]
  return target
}

/**
 * Compile a zero-allocation acceptance check for standard primitive
 * ts-validation rules (`string`, `number`, `boolean` with optional length or
 * range bounds). Any failure or unrecognized rule falls back to
 * `rule.validate(value)` so error messages and custom rules stay identical.
 */
export function compileFastValidator(rule: unknown): CompiledFastValidator | undefined {
  if (!rule || typeof rule !== 'object')
    return undefined
  const candidate = rule as InspectableValidatorRule
  if (candidate.__conditionals?.length)
    return undefined
  if (Object.hasOwn(candidate, 'validate'))
    return undefined
  const proto = Object.getPrototypeOf(candidate) as object | null
  if (!proto || Object.hasOwn(proto, 'validate'))
    return undefined
  const rules = candidate.rules
  const isRequired = candidate.isRequired
  if (!Array.isArray(rules) || typeof isRequired !== 'boolean' || rules.length === 0)
    return undefined

  if (candidate.name === 'string') {
    let minLen = isRequired ? 1 : 0
    let maxLen = Number.POSITIVE_INFINITY
    let exactLen = -1
    for (let i = 0; i < rules.length; i++) {
      const r = rules[i]!
      if (r.name === 'string')
        continue
      if (r.name === 'min' && typeof r.params?.min === 'number') {
        if (r.params.min > minLen)
          minLen = r.params.min
        continue
      }
      if (r.name === 'max' && typeof r.params?.max === 'number') {
        if (r.params.max < maxLen)
          maxLen = r.params.max
        continue
      }
      if (r.name === 'length' && typeof r.params?.length === 'number') {
        exactLen = r.params.length
        continue
      }
      return undefined
    }
    const accept = isRequired
      ? (exactLen === -1 && minLen === 1 && maxLen === Number.POSITIVE_INFINITY
          ? isNonEmptyString
          : (value: unknown) => typeof value === 'string' && value.length >= minLen && value.length <= maxLen && (exactLen === -1 || value.length === exactLen))
      : (exactLen === -1 && minLen === 0 && maxLen === Number.POSITIVE_INFINITY
          ? (value: unknown) => value === undefined || value === null || typeof value === 'string'
          : (value: unknown) => value === undefined || value === null || value === '' || (typeof value === 'string' && value.length >= minLen && value.length <= maxLen && (exactLen === -1 || value.length === exactLen)))
    return { accept, ruleCount: rules.length, isRequired }
  }

  if (candidate.name === 'number') {
    let minVal = Number.NEGATIVE_INFINITY
    let maxVal = Number.POSITIVE_INFINITY
    for (let i = 0; i < rules.length; i++) {
      const r = rules[i]!
      if (r.name === 'number')
        continue
      if (r.name === 'custom' && r.message === 'Must be a finite number')
        continue
      if (r.name === 'min' && typeof r.params?.min === 'number') {
        if (r.params.min > minVal)
          minVal = r.params.min
        continue
      }
      if (r.name === 'max' && typeof r.params?.max === 'number') {
        if (r.params.max < maxVal)
          maxVal = r.params.max
        continue
      }
      return undefined
    }
    const accept = isRequired
      ? (minVal === Number.NEGATIVE_INFINITY && maxVal === Number.POSITIVE_INFINITY
          ? isFiniteNumber
          : (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= minVal && value <= maxVal)
      : (minVal === Number.NEGATIVE_INFINITY && maxVal === Number.POSITIVE_INFINITY
          ? (value: unknown) => value === undefined || value === null || value === '' || (typeof value === 'number' && Number.isFinite(value))
          : (value: unknown) => value === undefined || value === null || value === '' || (typeof value === 'number' && Number.isFinite(value) && value >= minVal && value <= maxVal))
    return { accept, ruleCount: rules.length, isRequired }
  }

  if (candidate.name === 'boolean' && rules.length === 1 && rules[0]!.name === 'boolean') {
    const accept = isRequired
      ? isBooleanValue
      : (value: unknown) => value === undefined || value === null || value === '' || typeof value === 'boolean'
    return { accept, ruleCount: 1, isRequired }
  }

  return undefined
}

/** Cache route entries; predicates run through validate exactly once, including failures. */
export function compileActionValidationEntries(validations: ActionValidations): CompiledActionValidationEntries {
  const entries = Object.entries(validations).map(([field, validation]) => [
    field,
    validation,
    undefined,
    compileFastValidator(validation.rule),
  ] as ActionValidationEntry) as CompiledActionValidationEntries
  let hasConditionals = false
  let hasProtoKey = false
  let allFastAccept = entries.length > 0
  for (let i = 0; i < entries.length; i++) {
    const [field, validation, , fast] = entries[i]!
    if (field === '__proto__')
      hasProtoKey = true
    if ((validation.rule as { __conditionals?: unknown[] }).__conditionals?.length)
      hasConditionals = true
    if (!fast)
      allFastAccept = false
  }
  entries.hasConditionals = hasConditionals
  entries.hasProtoKey = hasProtoKey
  entries.allFastAccept = allFastAccept
  return entries
}

export function createValidationFieldLabel(field: string): { label: string, decorate: (message: string) => string } {
  const label = field
    .replace(/[-_]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/^./, c => c.toUpperCase())
  const lowerField = field.toLowerCase()
  return {
    label,
    decorate: (message: string) => {
      if (message.toLowerCase().startsWith(lowerField) || message.includes(label))
        return message
      if (message.startsWith('This field '))
        return `${label} ${message.slice('This field '.length)}`
      return `${label} ${/^[A-Z][a-z]/.test(message) ? message[0]!.toLowerCase() + message.slice(1) : message}`
    },
  }
}

export function validateActionInputSync(
  req: EnhancedRequest,
  validations: ActionValidations,
  compiledEntries?: CompiledActionValidationEntries,
  mayHaveRouteParams = true,
  reuseSuccessResult = false,
  requestHasQuery: boolean = req.url.includes('?'),
): ValidationResult {
  let errors: Record<string, string[]> | undefined
  const entries: CompiledActionValidationEntries = compiledEntries ?? Object.entries(validations)
  const validated: Record<string, unknown> = compiledEntries && !compiledEntries.hasProtoKey
    ? {}
    : newInput()
  let valid = true

  const directJsonBody = !requestHasQuery
    && !mayHaveRouteParams
    && !req.formBody
    && !req.files
    && !(compiledEntries ? compiledEntries.hasConditionals : true)
    && req.jsonBody
    && typeof req.jsonBody === 'object'
    && !Array.isArray(req.jsonBody)
    ? req.jsonBody as Record<string, unknown>
    : undefined

  if (directJsonBody && compiledEntries?.allFastAccept) {
    let allPassed = true
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!
      const field = entry[0]
      const rule = entry[1].rule as unknown as InspectableValidatorRule
      const fast = entry[3]!
      if (rule.rules?.length !== fast.ruleCount || rule.isRequired !== fast.isRequired) {
        allPassed = false
        break
      }
      const value = Object.hasOwn(directJsonBody, field) ? directJsonBody[field] : undefined
      if (!fast.accept(value)) {
        allPassed = false
        break
      }
      if (value !== undefined)
        validated[field] = value
    }
    if (allPassed) {
      ;(req as EnhancedRequest & { _validatedInput?: Record<string, unknown> })._validatedInput = validated
      return reuseSuccessResult
        ? VALID_ACTION_VALIDATION_RESULT
        : { valid: true, errors: {} }
    }
  }

  const input = directJsonBody ?? getRequestInput(req, entries, mayHaveRouteParams, requestHasQuery)

  for (let entryIndex = 0; entryIndex < entries.length; entryIndex++) {
    const entry = entries[entryIndex]!
    const field = entry[0]
    const validation = entry[1]
    const value = directJsonBody
      ? (Object.hasOwn(directJsonBody, field) ? directJsonBody[field] : undefined)
      : input[field]
    let rule = validation.rule
    const fast = entry[3]
    if (fast) {
      const inspectable = rule as unknown as InspectableValidatorRule
      if (inspectable.rules?.length === fast.ruleCount && inspectable.isRequired === fast.isRequired && fast.accept(value)) {
        if (value !== undefined)
          validated[field] = value
        continue
      }
    }
    let result: { valid: boolean, errors?: Array<{ message: string }> | Record<string, Array<{ message: string }>>, value?: unknown } | undefined

    try {
      if ((compiledEntries === undefined || compiledEntries.hasConditionals) && (rule as { __conditionals?: unknown[] }).__conditionals?.length)
        // eslint-disable-next-line ts/no-require-imports
        rule = (require('@stacksjs/validation/conditional') as typeof import('@stacksjs/validation/conditional')).applyConditionals(rule, input)
      result = validation.message && typeof validation.message === 'object'
        ? validationMessages().validateRule(rule, value) as typeof result
        : rule.validate(value)
    }
    catch {
      result = { valid: false, errors: [{ message: `${field} validation failed` }] }
    }

    if (result && !result.valid) {
      valid = false
      const fieldErrors: string[] = []
      const { label, decorate } = entry[2] ??= createValidationFieldLabel(field)

      const reported = Array.isArray(result.errors) ? result.errors : Object.values(result.errors ?? {}).flat()
      if (reported.length > 0) {
        if (validation.message && typeof validation.message === 'object')
          fieldErrors.push(...validationMessages().fieldErrorMessages(rule, value, reported, validation.message, field, decorate))
        else if (validation.message)
          fieldErrors.push(validation.message)
        else
          reported.forEach(err => fieldErrors.push(decorate(err.message)))
      }
      else {
        fieldErrors.push(validation.message ? (typeof validation.message === 'string' ? validation.message : `${label} is invalid`) : `${label} is invalid`)
      }

      ;(errors ??= Object.create(null))[field] = fieldErrors
    }
    else if (value !== undefined) {
      validated[field] = result && Object.hasOwn(result, 'value') ? result.value : value
    }
  }

  if (valid) {
    ;(req as EnhancedRequest & { _validatedInput?: Record<string, unknown> })._validatedInput = validated
  }

  if (valid && reuseSuccessResult)
    return VALID_ACTION_VALIDATION_RESULT

  return {
    valid,
    errors: errors ?? {},
  }
}

export async function validateActionInput(req: EnhancedRequest, validations: ActionValidations): Promise<ValidationResult> {
  const syncResult = validateActionInputSync(req, validations)
  if (!syncResult.valid)
    return syncResult

  const asyncEntries = Object.entries(validations).filter(([, validation]) =>
    typeof (validation.rule as { validateAsync?: unknown })?.validateAsync === 'function',
  )
  if (asyncEntries.length === 0)
    return syncResult

  const compiledEntries = compileActionValidationEntries(validations)
  const input = getRequestInput(req, compiledEntries, true, req.url.includes('?'))
  let errors: Record<string, string[]> | undefined
  for (const [field, validation] of asyncEntries) {
    const rule = validation.rule as unknown as { validateAsync: (value: unknown, column?: string) => Promise<{ valid: boolean, errors?: Array<{ message: string }> }> }
    let result: { valid: boolean, errors?: Array<{ message: string }> }
    try {
      result = await rule.validateAsync(input[field], columnForField(field))
    }
    catch (err) {
      const status = (err as { status?: unknown, statusCode?: unknown } | null)?.status
        ?? (err as { statusCode?: unknown } | null)?.statusCode
      const isValidationThrow = status === 422 || (err instanceof Error && err.name === 'ValidationError')
      if (!isValidationThrow)
        throw err
      result = { valid: false, errors: [{ message: err instanceof Error && err.message ? err.message : `${field} validation failed` }] }
    }
    if (result.valid) continue
    const { decorate } = createValidationFieldLabel(field)
    const messages = typeof validation.message === 'string'
      ? [validation.message]
      : (result.errors ?? [{ message: 'is invalid' }]).map(error => decorate(error.message))
    ;(errors ??= Object.create(null))[field] = messages
  }
  if (errors) {
    delete (req as EnhancedRequest & { _validatedInput?: Record<string, unknown> })._validatedInput
    return { valid: false, errors }
  }
  return syncResult
}

/**
 * The column a field is checked against when `Rule.unique('users')` names none:
 * the field itself, or the last named part of a nested one (`items.0.sku`).
 * The rule was called without it and asked for a column called `value`.
 */
export function columnForField(field: string): string | undefined {
  return field.split('.').filter(part => part !== '*' && !/^\d+$/.test(part)).pop()
}

export function modelValidationRules(model: any): ActionValidations | undefined {
  if (!model?.attributes || typeof model.attributes !== 'object')
    return

  const rules: ActionValidations = {}
  for (const [field, attribute] of Object.entries(model.attributes)) {
    const validation = (attribute as { validation?: ActionValidations[string] } | null | undefined)?.validation
    if (validation?.rule)
      rules[field] = validation
  }
  return Object.keys(rules).length > 0 ? rules : undefined
}

export function getRequestInput(
  req: EnhancedRequest,
  validationEntries?: ActionValidationEntry[],
  mayHaveRouteParams = true,
  requestHasQuery: boolean = req.url.includes('?'),
): Record<string, unknown> {
  let input: Record<string, unknown> | undefined
  let mayNeedCoercion = false

  if (requestHasQuery) {
    const q = req.query
    if (q) {
      for (const key in q) {
        ;(input ??= newInput())[key] = q[key]
        mayNeedCoercion = true
      }
    }
    else {
      const url = new URL(req.url)
      url.searchParams.forEach((value, key) => {
        ;(input ??= newInput())[key] = value
        mayNeedCoercion = true
      })
    }
  }

  if (req.jsonBody && typeof req.jsonBody === 'object' && !Array.isArray(req.jsonBody)) {
    input = assignInput(input ?? newInput(), req.jsonBody as Record<string, unknown>)
  }
  else if (req.formBody && typeof req.formBody === 'object') {
    input = assignInput(input ?? newInput(), req.formBody as Record<string, unknown>)
    mayNeedCoercion = true
  }

  let hasRouteParams = false
  if (mayHaveRouteParams && req.params) {
    for (const key in req.params) {
      if (!Object.hasOwn(req.params, key)) continue
      ;(input ??= newInput())[key] = req.params[key]
      hasRouteParams = true
      mayNeedCoercion = true
    }
  }

  if (
    !requestHasQuery
    && !mayHaveRouteParams
    && req.jsonBody
    && typeof req.jsonBody === 'object'
    && !Array.isArray(req.jsonBody)
    && !req.formBody
    && !req.files
  ) {
    req._allInputCache = input
  }

  if (req.files && typeof req.allFiles === 'function') {
    try {
      const files = req.allFiles() as Record<string, unknown>
      for (const key of Object.keys(files ?? {})) {
        const values = input ??= newInput()
        if (!(key in values)) values[key] = files[key]
      }
    }
    catch {
      // allFiles() reads parsed multipart state — if parsing failed,
      // skip file merge rather than fail the whole validation pass.
    }
  }

  if (!validationEntries)
    return input ?? {}

  input ??= {}

  let coerced = false
  if (mayNeedCoercion) {
    for (const [field, validation] of validationEntries) {
      const value = input[field]
      if (typeof value !== 'string') continue

      const validatorName = (validation.rule as { name?: string })?.name
      if (validatorName === 'number') {
        const trimmed = value.trim()
        if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed)) {
          const n = Number(trimmed)
          if (Number.isFinite(n)) {
            input[field] = n
            coerced = true
          }
        }
      }
      else if (validatorName === 'boolean') {
        if (value === 'true' || value === '1' || value === 'on') {
          input[field] = true
          coerced = true
        }
        else if (value === 'false' || value === '0') {
          input[field] = false
          coerced = true
        }
      }
      else if (validatorName === 'array') {
        input[field] = value === '' ? [] : [value]
        coerced = true
      }
    }
  }

  if (
    !coerced
    && !req.formBody
    && !req.files
    && !hasRouteParams
  ) {
    req._allInputCache = input
  }

  return input
}
