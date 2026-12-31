/**
 * Declarative action input validation engine.
 *
 * Extracted from `stacks-router.ts` and loaded lazily on first validated
 * action or explicit `validateActionInput()` call so cold server startup
 * skips parsing ~25 KB of validator compilation and coercion code.
 */

import type { ActionValidationRuleObject, ActionValidations, ValidationResult } from '@stacksjs/actions'
import type { EnhancedRequest } from '@stacksjs/bun-router/runtime'
import type { CustomValidatorContext, RequestInstance } from '@stacksjs/types'
import type { ResolvedCustomValidatorCall, ValidatorResolveOptions } from '@stacksjs/validation/validator-resolver'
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
  hasCustomValidators?: boolean
}

function isCustomValidatorLike(value: unknown): boolean {
  return Boolean(
    value
    && typeof value === 'object'
    && (value as { __isStacksValidator?: unknown }).__isStacksValidator === true,
  )
}

function isCustomValidatorRuleRef(value: unknown): boolean {
  return typeof value === 'string' || Array.isArray(value) || isCustomValidatorLike(value)
}

function assertValidObjectRule(field: string, validation: ActionValidations[string]): void {
  if (!validation || typeof validation !== 'object' || Array.isArray(validation) || isCustomValidatorLike(validation))
    return

  const rawRule = (validation as ActionValidationRuleObject).rule
  if (rawRule === undefined || isCustomValidatorRuleRef(rawRule))
    return
  if (rawRule && typeof (rawRule as { validate?: unknown }).validate === 'function')
    return

  throw new TypeError(`[validation] Invalid rule for "${field}": expected a schema rule or custom validator reference.`)
}

export interface SyncValidationRule {
  validate: (value: unknown) => unknown
  isRequired?: boolean
  name?: string
}

export function entryRule(validation: ActionValidations[string]): SyncValidationRule | undefined {
  if (
    validation
    && typeof validation === 'object'
    && !Array.isArray(validation)
    && !isCustomValidatorLike(validation)
  ) {
    const rule = (validation as ActionValidationRuleObject).rule
    if (isCustomValidatorRuleRef(rule))
      return undefined

    return rule && typeof (rule as { validate?: unknown }).validate === 'function'
      ? rule as SyncValidationRule
      : undefined
  }

  return undefined
}

export function entryMessage(validation: ActionValidations[string]): string | Record<string, string> | undefined {
  if (
    validation
    && typeof validation === 'object'
    && !Array.isArray(validation)
    && !isCustomValidatorLike(validation)
  ) {
    return (validation as ActionValidationRuleObject).message
  }

  return undefined
}

export function entryHasCustomValidators(validation: ActionValidations[string]): boolean {
  if (isCustomValidatorRuleRef(validation))
    return true

  if (validation && typeof validation === 'object') {
    const obj = validation as ActionValidationRuleObject
    return isCustomValidatorRuleRef(obj.rule)
      || obj.validator !== undefined
      || (Array.isArray(obj.validators) && obj.validators.length > 0)
  }

  return false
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
  const entries = Object.entries(validations).map(([field, validation]) => {
    const hasCustom = entryHasCustomValidators(validation)
    const rule = entryRule(validation)
    return [
      field,
      validation,
      undefined,
      hasCustom ? undefined : compileFastValidator(rule),
    ] as ActionValidationEntry
  }) as CompiledActionValidationEntries
  let hasConditionals = false
  let hasProtoKey = false
  let hasCustomValidators = false
  let allFastAccept = entries.length > 0

  for (let i = 0; i < entries.length; i++) {
    const [field, validation, , fast] = entries[i]!
    if (field === '__proto__')
      hasProtoKey = true
    if (entryHasCustomValidators(validation))
      hasCustomValidators = true
    const rule = entryRule(validation)
    if ((rule as { __conditionals?: unknown[] } | undefined)?.__conditionals?.length)
      hasConditionals = true
    if (!fast)
      allFastAccept = false
  }

  entries.hasConditionals = hasConditionals
  entries.hasProtoKey = hasProtoKey
  entries.hasCustomValidators = hasCustomValidators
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
      const rule = entryRule(entry[1]) as unknown as InspectableValidatorRule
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
    assertValidObjectRule(field, validation)
    const value = directJsonBody
      ? (Object.hasOwn(directJsonBody, field) ? directJsonBody[field] : undefined)
      : input[field]
    let rule = entryRule(validation)

    if (!rule) {
      if (value !== undefined)
        validated[field] = value
      continue
    }

    const message = entryMessage(validation)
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
        rule = applyConditionalRule(rule, input)
      result = (message && typeof message === 'object'
        ? validationMessages().validateRule(rule, value)
        : rule.validate(value)) as typeof result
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
        if (message && typeof message === 'object')
          fieldErrors.push(...validationMessages().fieldErrorMessages(rule, value, reported, message, field, decorate))
        else if (message)
          fieldErrors.push(message)
        else
          reported.forEach(err => fieldErrors.push(decorate(err.message)))
      }
      else {
        fieldErrors.push(message ? (typeof message === 'string' ? message : `${label} is invalid`) : `${label} is invalid`)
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

function applyConditionalRule<TRule>(
  rule: TRule,
  input: Record<string, unknown>,
): TRule {
  type ConditionalMod = typeof import('@stacksjs/validation/conditional')
  // eslint-disable-next-line ts/no-require-imports
  const mod = require('@stacksjs/validation/conditional') as ConditionalMod
  return mod.applyConditionals(rule as unknown as Parameters<ConditionalMod['applyConditionals']>[0], input) as unknown as TRule
}

function isValidationThrowError(err: unknown): boolean {
  const status = (err as { status?: unknown, statusCode?: unknown } | null)?.status
    ?? (err as { statusCode?: unknown } | null)?.statusCode
  return status === 422 || (err instanceof Error && err.name === 'ValidationError')
}

function runSyncRuleCheck(
  field: string,
  ruleInput: SyncValidationRule,
  value: unknown,
  input: Record<string, unknown>,
  message: string | Record<string, string> | undefined,
  fallbackMessage?: string,
): { valid: boolean, errors: string[], hasValue: boolean, value: unknown } {
  let rule = ruleInput
  let result: { valid: boolean, errors?: Array<{ message: string }> | Record<string, Array<{ message: string }>>, value?: unknown } | undefined
  try {
    if ((rule as { __conditionals?: unknown[] }).__conditionals?.length)
      rule = applyConditionalRule(rule, input)
    result = (message && typeof message === 'object'
      ? validationMessages().validateRule(rule, value)
      : rule.validate(value)) as typeof result
  }
  catch {
    result = { valid: false, errors: [{ message: `${field} validation failed` }] }
  }

  if (result && !result.valid) {
    const { label, decorate } = createValidationFieldLabel(field)
    const fieldErrors: string[] = []
    const reported = Array.isArray(result.errors) ? result.errors : Object.values(result.errors ?? {}).flat()

    if (reported.length > 0) {
      if (message && typeof message === 'object')
        fieldErrors.push(...validationMessages().fieldErrorMessages(rule, value, reported, message, field, decorate))
      else if (typeof message === 'string')
        fieldErrors.push(message)
      else if (fallbackMessage)
        fieldErrors.push(fallbackMessage)
      else
        reported.forEach(err => fieldErrors.push(decorate(err.message)))
    }
    else {
      fieldErrors.push(typeof message === 'string' ? message : (fallbackMessage ?? `${label} is invalid`))
    }

    return { valid: false, errors: fieldErrors, hasValue: false, value: undefined }
  }

  return {
    valid: true,
    errors: [],
    hasValue: Boolean(result && Object.hasOwn(result, 'value')),
    value: result && Object.hasOwn(result, 'value') ? result.value : value,
  }
}

export interface ActionPayloadValidationOptions {
  /** Optional HTTP request passed through to custom validator context (`request?: RequestInstance`). */
  request?: RequestInstance
  /** Restrict validation to these fields (used by Precognition). */
  onlyFields?: readonly string[]
  /** Override validator resolution directories (used by isolated tests). */
  resolverOptions?: ValidatorResolveOptions
}

export interface ActionPayloadValidationResult extends ValidationResult {
  validated: Record<string, unknown>
}

interface ResolvedFieldPlan {
  field: string
  validation: ActionValidations[string]
  outerRule?: SyncValidationRule
  outerMessage?: string | Record<string, string>
  customCalls: Array<ResolvedCustomValidatorCall & {
    syncRule?: SyncValidationRule
  }>
}

async function resolveValidationPlans(
  validations: ActionValidations,
  options?: { onlyFields?: readonly string[], resolverOptions?: ValidatorResolveOptions },
): Promise<ResolvedFieldPlan[]> {
  const only = options?.onlyFields && options.onlyFields.length > 0
    ? new Set(options.onlyFields)
    : null
  const entries = Object.entries(validations).filter(([field]) => !only || only.has(field))
  const hasAnyCustom = entries.some(([, v]) => entryHasCustomValidators(v))
  const customMods = hasAnyCustom ? await (await import('./custom-validator-loader')).loadCustomValidatorModules() : undefined
  const customMod = customMods?.custom
  const resolverMod = customMods?.resolver

  const plans: ResolvedFieldPlan[] = []

  for (const [field, validation] of entries) {
    assertValidObjectRule(field, validation)
    const outerRule = entryRule(validation)
    const outerMessage = entryMessage(validation)
    const rawCalls = resolverMod && entryHasCustomValidators(validation)
      ? await resolverMod.resolveFieldCustomValidators(validation, options?.resolverOptions)
      : []
    const customCalls = rawCalls.map(call => ({
      ...call,
      syncRule: customMod!.resolveValidatorSyncRule(call.validator) as SyncValidationRule | undefined,
    }))
    plans.push({ field, validation, outerRule, outerMessage, customCalls })
  }

  return plans
}

async function executeValidationPlans(
  plans: ResolvedFieldPlan[],
  rawInput: Record<string, unknown>,
  request?: RequestInstance,
): Promise<ActionPayloadValidationResult> {
  const validated = newInput()
  let syncErrors: Record<string, string[]> | undefined

  // Phase 1: run ALL synchronous schema rules (including each custom validator's
  // optional `rule`) before invoking any async `validate()` / `transform()` hook.
  for (const plan of plans) {
    const { field, outerRule, outerMessage, customCalls } = plan
    const value = Object.hasOwn(rawInput, field) ? rawInput[field] : undefined

    if (outerRule) {
      const check = runSyncRuleCheck(field, outerRule, value, rawInput, outerMessage)

      if (!check.valid) {
        ;(syncErrors ??= Object.create(null))[field] = check.errors
        continue
      }

      if (value !== undefined)
        validated[field] = check.hasValue ? check.value : value
    }

    if (customCalls.length > 0) {
      const outerOptionalOmitted = outerRule !== undefined && outerRule.isRequired !== true && value === undefined

      for (const call of customCalls) {
        if (outerOptionalOmitted && !call.validator.runWhenEmpty)
          continue

        if (!call.syncRule) {
          if (value !== undefined && !outerRule && !Object.hasOwn(validated, field))
            validated[field] = value
          continue
        }

        if (value === undefined && !call.validator.runWhenEmpty && call.syncRule.isRequired !== true)
          continue

        const check = runSyncRuleCheck(field, call.syncRule, value, rawInput, outerMessage, call.validator.message)

        if (!check.valid) {
          ;(syncErrors ??= Object.create(null))[field] = check.errors
          break
        }

        if (value !== undefined && !outerRule && !Object.hasOwn(validated, field))
          validated[field] = check.hasValue ? check.value : value
      }
    }
  }

  if (syncErrors)
    return { valid: false, errors: syncErrors, validated: {} }

  // Phase 2: run optional explicit `transform()`, custom validator `validate()`,
  // and any `rule.validateAsync()` across all fields, collecting every failing field.
  const currentData = assignInput(newInput(), rawInput)
  let asyncErrors: Record<string, string[]> | undefined

  for (const plan of plans) {
    const { field, outerRule, outerMessage, customCalls } = plan
    const outerOptionalOmitted = outerRule !== undefined && outerRule.isRequired !== true && currentData[field] === undefined
    let fieldFailed = false

    for (const call of customCalls) {
      let value = Object.hasOwn(currentData, field) ? currentData[field] : undefined
      if ((value === undefined || outerOptionalOmitted) && !call.validator.runWhenEmpty)
        continue

      const ctx: CustomValidatorContext = {
        field,
        data: currentData,
        request,
        args: call.args,
      }

      if (typeof call.validator.transform === 'function') {
        value = await call.validator.transform(value, ctx)
        currentData[field] = value
        validated[field] = value
      }

      let outcome: unknown

      try {
        outcome = await call.validator.validate(value, ctx)
      }
      catch (err) {
        if (!isValidationThrowError(err))
          throw err

        outcome = err instanceof Error && err.message ? err.message : `${field} validation failed`
      }

      if (outcome === true || outcome === undefined)
        continue

      const { decorate } = createValidationFieldLabel(field)
      let messages: string[]

      if (typeof outerMessage === 'string') {
        messages = [outerMessage]
      }
      else if (typeof outcome === 'string') {
        messages = [outcome]
      }
      else if (Array.isArray(outcome)) {
        const filtered = outcome.filter((item): item is string => typeof item === 'string' && item.length > 0)
        if (filtered.length === 0)
          continue

        messages = filtered
      }
      else {
        messages = [call.validator.message ?? decorate('is invalid')]
      }

      ;(asyncErrors ??= Object.create(null))[field] = messages
      fieldFailed = true
      break
    }

    if (!fieldFailed && typeof (outerRule as { validateAsync?: unknown } | undefined)?.validateAsync === 'function') {
      const asyncRule = outerRule as unknown as { validateAsync: (value: unknown, column?: string) => Promise<{ valid: boolean, errors?: Array<{ message: string }> }> }
      let result: { valid: boolean, errors?: Array<{ message: string }> }

      try {
        result = await asyncRule.validateAsync(currentData[field], columnForField(field))
      }
      catch (err) {
        if (!isValidationThrowError(err))
          throw err

        result = { valid: false, errors: [{ message: err instanceof Error && err.message ? err.message : `${field} validation failed` }] }
      }

      if (!result.valid) {
        const { decorate } = createValidationFieldLabel(field)
        const messages = typeof outerMessage === 'string'
          ? [outerMessage]
          : (result.errors ?? [{ message: 'is invalid' }]).map(error => decorate(error.message))
        ;(asyncErrors ??= Object.create(null))[field] = messages
      }
    }
  }

  if (asyncErrors)
    return { valid: false, errors: asyncErrors, validated: {} }

  return { valid: true, errors: {}, validated }
}

/**
 * Validate a plain payload object against `ActionValidations` (sync-first, then
 * async custom validators and `validateAsync` rules). Works without an HTTP
 * request (e.g. `invocation: 'event'` actions).
 */
export async function validateActionPayload(
  data: Record<string, unknown>,
  validations: ActionValidations,
  options?: ActionPayloadValidationOptions,
): Promise<ActionPayloadValidationResult> {
  const plans = await resolveValidationPlans(validations, {
    onlyFields: options?.onlyFields,
    resolverOptions: options?.resolverOptions,
  })
  return executeValidationPlans(plans, data, options?.request)
}

/**
 * Full async action validation pipeline for requests whose `ActionValidations`
 * include custom `app/Validators/*` references.
 */
export async function validateActionInputWithCustomValidators(
  req: EnhancedRequest,
  validations: ActionValidations,
  options?: {
    onlyFields?: readonly string[]
    mayHaveRouteParams?: boolean
    requestHasQuery?: boolean
    resolverOptions?: ValidatorResolveOptions
  },
): Promise<ValidationResult> {
  const plans = await resolveValidationPlans(validations, {
    onlyFields: options?.onlyFields,
    resolverOptions: options?.resolverOptions,
  })
  const coercionEntries: ActionValidationEntry[] = plans.map((plan) => {
    const effectiveRule = plan.outerRule ?? plan.customCalls.find(c => c.syncRule)?.syncRule
    return [plan.field, effectiveRule ? { rule: effectiveRule } : plan.validation] as ActionValidationEntry
  })
  const input = getRequestInput(
    req,
    coercionEntries,
    options?.mayHaveRouteParams ?? true,
    options?.requestHasQuery ?? req.url.includes('?'),
  )
  const result = await executeValidationPlans(plans, input, req as unknown as RequestInstance)

  if (!result.valid) {
    delete (req as EnhancedRequest & { _validatedInput?: Record<string, unknown> })._validatedInput
    return { valid: false, errors: result.errors }
  }

  ;(req as EnhancedRequest & { _validatedInput?: Record<string, unknown> })._validatedInput = result.validated
  return { valid: true, errors: {} }
}

export async function validateActionInput(
  req: EnhancedRequest,
  validations: ActionValidations,
  options?: { resolverOptions?: ValidatorResolveOptions },
): Promise<ValidationResult> {
  const compiledEntries = compileActionValidationEntries(validations)
  if (compiledEntries.hasCustomValidators) {
    return validateActionInputWithCustomValidators(req, validations, {
      resolverOptions: options?.resolverOptions,
    })
  }

  const syncResult = validateActionInputSync(req, validations, compiledEntries)
  if (!syncResult.valid)
    return syncResult

  const asyncEntries = Object.entries(validations).filter(([, validation]) =>
    typeof (entryRule(validation) as { validateAsync?: unknown } | undefined)?.validateAsync === 'function',
  )
  if (asyncEntries.length === 0)
    return syncResult

  const input = getRequestInput(req, compiledEntries, true, req.url.includes('?'))
  let errors: Record<string, string[]> | undefined

  for (const [field, validation] of asyncEntries) {
    const rule = entryRule(validation) as unknown as { validateAsync: (value: unknown, column?: string) => Promise<{ valid: boolean, errors?: Array<{ message: string }> }> }
    const message = entryMessage(validation)
    let result: { valid: boolean, errors?: Array<{ message: string }> }

    try {
      result = await rule.validateAsync(input[field], columnForField(field))
    }
    catch (err) {
      if (!isValidationThrowError(err))
        throw err

      result = { valid: false, errors: [{ message: err instanceof Error && err.message ? err.message : `${field} validation failed` }] }
    }

    if (result.valid) continue

    const { decorate } = createValidationFieldLabel(field)
    const messages = typeof message === 'string'
      ? [message]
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

export function modelValidationRules(
  model: { attributes?: Record<string, { validation?: ActionValidations[string] } | null | undefined> } | null | undefined,
): ActionValidations | undefined {
  if (!model?.attributes || typeof model.attributes !== 'object')
    return

  const rules: ActionValidations = {}

  for (const [field, attribute] of Object.entries(model.attributes)) {
    const validation = (attribute as { validation?: ActionValidations[string] } | null | undefined)?.validation
    if (validation && (entryRule(validation) || entryHasCustomValidators(validation)))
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

      const validatorName = (entryRule(validation) as { name?: string } | undefined)?.name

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
