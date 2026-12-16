import type { IsRequired, RequiredMarker, Validator } from '@stacksjs/ts-validation'
import type { FieldMessages } from './messages'
import type { FieldRuleEntry, InferValidatorValue } from './object-with-context'
import { HttpError } from '@stacksjs/error-handling/http-error'
import { applyFieldMessages } from './messages'
import { objectWithContext } from './object-with-context'
import { beginValidation, reportError } from './reporter'

export type ValidationRuleDefinition =
  | Validator<any>
  | readonly Validator<any>[]
  | { rule: Validator<any> | readonly Validator<any>[], message?: FieldMessages }

export type ValidationRules = Record<string, ValidationRuleDefinition>

type UnwrapRuleDefinition<TDef> =
  TDef extends { rule: infer TRule } ? TRule : TDef

type IsRuleEntryRequired<TDef> =
  UnwrapRuleDefinition<TDef> extends readonly (infer TItem)[]
    ? (Extract<TItem, RequiredMarker> extends never ? false : true)
    : IsRequired<UnwrapRuleDefinition<TDef>>

type InferRuleEntryValue<TDef> = InferValidatorValue<UnwrapRuleDefinition<TDef>>

type SimplifyValidated<T> = T extends infer U ? { [K in keyof U]: U[K] } : never

/**
 * Statically infer the validated output object from a `validate(request, rules)`
 * rule map. Fields whose validator chain includes `.required()` become required
 * properties; other fields remain optional.
 */
export type InferValidationRules<TRules extends ValidationRules> =
  string extends keyof TRules
    ? Record<string, unknown>
    : SimplifyValidated<
      & { -readonly [K in keyof TRules as IsRuleEntryRequired<TRules[K]> extends true ? K : never]: InferRuleEntryValue<TRules[K]> }
      & { -readonly [K in keyof TRules as IsRuleEntryRequired<TRules[K]> extends true ? never : K]?: InferRuleEntryValue<TRules[K]> }
    >

export interface RequestLike {
  all?: () => Record<string, unknown> | Promise<Record<string, unknown>>
  jsonBody?: Record<string, unknown>
  formBody?: Record<string, unknown>
  query?: Record<string, unknown>
  params?: Record<string, unknown>
  url?: string
}

export interface ValidateOptions {
  /** Plain records are data. Select request mode for URL/query/params-only adapters. */
  source?: 'data' | 'request'
  /** Named error bag to record validation errors under (defaults to `'default'`). */
  errorBag?: string
  /** Optional human-readable attribute labels to substitute into error messages. */
  attributes?: Record<string, string>
}

export async function gatherRequestInput(
  source: RequestLike | Record<string, unknown>,
  options: ValidateOptions = {},
): Promise<Record<string, unknown>> {
  if (!source || typeof source !== 'object') throw new HttpError(422, 'Send an input object')
  if (options.source !== 'data' && typeof (source as RequestLike).all === 'function')
    return await (source as Required<Pick<RequestLike, 'all'>>).all()
  const native = options.source !== 'data' && source instanceof Request
  const adapter = options.source === 'request' || (options.source !== 'data' && (Object.hasOwn(source, 'jsonBody') || Object.hasOwn(source, 'formBody')))
  if (!native && !adapter) return source as Record<string, unknown>
  const request = source as RequestLike
  const appendMultiValue = (target: Record<string, unknown>, key: string, value: unknown): void => {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return
    if (Object.hasOwn(target, key)) {
      const prev = target[key]
      target[key] = Array.isArray(prev) ? [...prev, value] : [prev, value]
    }
    else {
      target[key] = value
    }
  }

  const input: Record<string, unknown> = Object.create(null)
  if (request.url) {
    try { new URL(request.url).searchParams.forEach((value, key) => { appendMultiValue(input, key, value) }) }
    catch { throw new HttpError(422, 'Invalid request URL') }
  }
  if (native && !['GET', 'HEAD'].includes(source.method) && source.body !== null) {
    const type = source.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
    try {
      if (type === 'application/json' || type?.endsWith('+json')) {
        const body: unknown = await source.json()
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Not an object')
        Object.assign(input, body)
      }
      else if (type === 'application/x-www-form-urlencoded' || type === 'multipart/form-data') {
        const formAccumulator: Record<string, unknown> = Object.create(null)
        for (const [key, value] of await source.formData()) appendMultiValue(formAccumulator, key, value)
        Object.assign(input, formAccumulator)
      }
      else throw new Error('Unsupported media type')
    }
    catch { throw new HttpError(422, 'Send a valid request body') }
  }
  for (const values of [request.query, request.jsonBody, request.formBody, request.params]) {
    if (values && typeof values === 'object') Object.assign(input, values)
  }
  return input
}

function resolveWildcardPattern(field: string, patterns: Record<string, unknown>): string | undefined {
  if (Object.hasOwn(patterns, field))
    return field
  const concreteParts = field.split('.')
  for (const pattern of Object.keys(patterns)) {
    if (!pattern.includes('*'))
      continue
    const patternParts = pattern.split('.')
    if (patternParts.length !== concreteParts.length)
      continue
    if (patternParts.every((seg, i) => seg === '*' || seg === concreteParts[i]))
      return pattern
  }
  return undefined
}

function expandWildcardMessages(
  errors: Record<string, { message: string }[]>,
  ruleObject: Record<string, FieldRuleEntry>,
  messages: Record<string, FieldMessages>,
): { expandedRules: Record<string, Validator<any>>, expandedMessages: Record<string, FieldMessages> } {
  const expandedRules: Record<string, Validator<any>> = Object.create(null)
  const expandedMessages: Record<string, FieldMessages> = Object.create(null)

  for (const [key, entry] of Object.entries(ruleObject)) {
    expandedRules[key] = Array.isArray(entry) ? entry[0] : (entry as Validator<any>)
  }
  for (const [key, msg] of Object.entries(messages)) {
    expandedMessages[key] = msg
  }

  for (const errorField of Object.keys(errors)) {
    if (!Object.hasOwn(expandedRules, errorField)) {
      const matched = resolveWildcardPattern(errorField, ruleObject)
      if (matched) {
        const entry = ruleObject[matched]
        expandedRules[errorField] = Array.isArray(entry) ? entry[0] : (entry as Validator<any>)
      }
    }
    if (!Object.hasOwn(expandedMessages, errorField)) {
      const matched = resolveWildcardPattern(errorField, messages)
      const matchedMessage = matched ? messages[matched] : undefined
      if (matchedMessage !== undefined)
        expandedMessages[errorField] = matchedMessage
    }
  }

  return { expandedRules, expandedMessages }
}

function applyAttributeLabels(
  errors: Record<string, { message: string }[]>,
  attributes?: Record<string, string>,
): void {
  if (!attributes || Object.keys(attributes).length === 0)
    return
  for (const [field, entries] of Object.entries(errors)) {
    const label = Object.hasOwn(attributes, field)
      ? attributes[field]
      : (() => {
          const matched = resolveWildcardPattern(field, attributes)
          return matched && Object.hasOwn(attributes, matched) ? attributes[matched] : undefined
        })()
    if (!label)
      continue
    for (const entry of entries) {
      if (entry.message.includes(':attribute') || entry.message.includes(`:${field}`)) {
        entry.message = entry.message
          .replaceAll(`:${field}`, label)
          .replaceAll(':attribute', label)
      }
      else {
        entry.message = entry.message.replace(
          new RegExp(`\\b${field.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g'),
          () => label,
        )
      }
    }
  }
}

function valueAtPath(input: Record<string, unknown>, field: string): string {
  if (Object.hasOwn(input, field)) {
    const v = input[field]
    return v === undefined || v === null ? '' : String(v)
  }
  let cur: unknown = input
  for (const part of field.split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object' || !Object.hasOwn(cur, part))
      return ''
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur === undefined || cur === null ? '' : String(cur)
}

/** Validate once and return declared, supplied fields only, including nested object shapes, wildcards, and async rules. */
export async function validate<const TRules extends ValidationRules>(
  request: RequestLike | Record<string, unknown>,
  rules: TRules,
  options?: ValidateOptions,
): Promise<InferValidationRules<TRules>>
export async function validate<T>(
  request: RequestLike | Record<string, unknown>,
  rules: ValidationRules,
  options?: ValidateOptions,
): Promise<T>
export async function validate<T = Record<string, unknown>>(
  request: RequestLike | Record<string, unknown>,
  rules: ValidationRules,
  options: ValidateOptions = {},
): Promise<T> {
  const bagName = options.errorBag ?? 'default'
  beginValidation(bagName)
  const input = await gatherRequestInput(request, options)
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(422, 'Send an input object')

  const ruleObject: Record<string, FieldRuleEntry> = Object.create(null)
  const messages: Record<string, FieldMessages> = Object.create(null)
  for (const [field, definition] of Object.entries(rules)) {
    if (!definition) continue
    if (!Array.isArray(definition) && 'rule' in definition) {
      ruleObject[field] = definition.rule
      if (definition.message) messages[field] = definition.message
    }
    else {
      ruleObject[field] = definition as FieldRuleEntry
    }
  }

  const result = await objectWithContext(ruleObject).validateAsync(input)
  if (!result.valid) {
    const errors = result.errors as Record<string, { message: string }[]>
    const { expandedRules, expandedMessages } = expandWildcardMessages(errors, ruleObject, messages)
    applyFieldMessages(errors, expandedRules, expandedMessages, input)
    applyAttributeLabels(errors, options.attributes)

    const reported = Object.entries(errors).flatMap(([field, entries]) =>
      entries.map(error => ({ field, message: error.message, value: valueAtPath(input, field) })),
    )
    reportError(reported, bagName)

    const flatErrors = Object.fromEntries(
      Object.entries(errors).map(([field, entries]) => [field, entries.map(error => error.message)]),
    )
    const detail: Record<string, unknown> = bagName !== 'default'
      ? { errors: flatErrors, errorBag: bagName }
      : { errors: flatErrors }
    throw new HttpError(422, 'Validation failed', detail)
  }

  // Run nested async validation rules (such as FileValidator.mime() / .clean())
  // on nested object shapes and array elements that require inspecting bytes or
  // calling scanners asynchronously.
  const arrayElementSymbol = Symbol.for('stacks.validation.arrayElement')
  const asyncErrors: Record<string, { message: string }[]> = Object.create(null)
  const runAsyncRule = async (fieldPath: string, rule: unknown, value: unknown, isTopLevel: boolean): Promise<void> => {
    if (value === undefined || value === null || !rule || typeof rule !== 'object')
      return

    const getShape = (rule as { getShape?: () => Record<string, unknown> }).getShape
    if (typeof getShape === 'function' && typeof value === 'object' && !Array.isArray(value)) {
      const shape = getShape.call(rule)
      if (shape && typeof shape === 'object') {
        for (const [childKey, childRule] of Object.entries(shape)) {
          await runAsyncRule(`${fieldPath}.${childKey}`, childRule, (value as Record<string, unknown>)[childKey], false)
        }
      }
      return
    }

    if (Array.isArray(rule)) {
      for (const entry of rule) {
        await runAsyncRule(fieldPath, entry, value, isTopLevel)
      }
      return
    }

    if (!isTopLevel) {
      const validateAsync = (rule as { validateAsync?: (val: unknown) => Promise<{ valid: boolean, errors?: Array<{ message: string }> }> }).validateAsync
      if (typeof validateAsync === 'function') {
        const asyncResult = await validateAsync.call(rule, value)
        if (!asyncResult.valid) {
          asyncErrors[fieldPath] = asyncResult.errors ?? [{ message: 'is invalid' }]
        }
        return
      }
    }

    const elementRule = (rule as Record<symbol, unknown>)[arrayElementSymbol]
    if (elementRule && Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        await runAsyncRule(`${fieldPath}.${i}`, elementRule, value[i], false)
      }
    }
  }

  for (const [field, rule] of Object.entries(ruleObject)) {
    const value = (result.value as Record<string, unknown> | undefined)?.[field] ?? input[field]
    await runAsyncRule(field, rule, value, true)
  }

  if (Object.keys(asyncErrors).length > 0) {
    const { expandedRules, expandedMessages } = expandWildcardMessages(asyncErrors, ruleObject, messages)
    applyFieldMessages(asyncErrors, expandedRules, expandedMessages, input)
    applyAttributeLabels(asyncErrors, options.attributes)

    const reported = Object.entries(asyncErrors).flatMap(([field, entries]) =>
      entries.map(error => ({ field, message: error.message, value: valueAtPath(input, field) })),
    )
    reportError(reported, bagName)

    const flatErrors = Object.fromEntries(
      Object.entries(asyncErrors).map(([field, entries]) => [field, entries.map(error => error.message)]),
    )
    const detail: Record<string, unknown> = bagName !== 'default'
      ? { errors: flatErrors, errorBag: bagName }
      : { errors: flatErrors }
    throw new HttpError(422, 'Validation failed', detail)
  }

  return result.value as T
}

/**
 * Validate input and record any errors into a named error bag (`bagName`).
 */
export async function validateWithBag<const TRules extends ValidationRules>(
  bagName: string,
  request: RequestLike | Record<string, unknown>,
  rules: TRules,
  options?: Omit<ValidateOptions, 'errorBag'>,
): Promise<InferValidationRules<TRules>>
export async function validateWithBag<T>(
  bagName: string,
  request: RequestLike | Record<string, unknown>,
  rules: ValidationRules,
  options?: Omit<ValidateOptions, 'errorBag'>,
): Promise<T>
export async function validateWithBag<T = Record<string, unknown>>(
  bagName: string,
  request: RequestLike | Record<string, unknown>,
  rules: ValidationRules,
  options: Omit<ValidateOptions, 'errorBag'> = {},
): Promise<T> {
  return await validate<T>(request, rules, { ...options, errorBag: bagName })
}
