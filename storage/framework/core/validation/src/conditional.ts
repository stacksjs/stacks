/**
 * Conditional validation rules — `.when()`, `.sometimes()`, `.prohibited*()`,
 * `.exclude*()`, `.requiredIf()`, `.requiredUnless()`, `.requiredWith*()`,
 * `.requiredWithout*()`.
 */

import type { RequiredMarker, ValidationResult, ValidationRule, Validator } from '@stacksjs/ts-validation'

export type MatchPredicate = unknown | ((value: unknown, parent?: Record<string, unknown>) => boolean)

/**
 * A single `.when()` clause attached to a field validator.
 */
export interface ConditionalRecord<V> {
  field: string
  match: unknown | ((value: unknown) => boolean)
  refine: (validator: V) => V
}

export type FieldCondition =
  | { kind: 'prohibited' }
  | { kind: 'prohibitedIf', field: string, match: MatchPredicate }
  | { kind: 'prohibitedUnless', field: string, match: MatchPredicate }
  | { kind: 'excludeIf', field: string, match: MatchPredicate }
  | { kind: 'excludeUnless', field: string, match: MatchPredicate }
  | { kind: 'requiredIf', field: string, match: MatchPredicate }
  | { kind: 'requiredUnless', field: string, match: MatchPredicate }
  | { kind: 'requiredWith', fields: string[] }
  | { kind: 'requiredWithAll', fields: string[] }
  | { kind: 'requiredWithout', fields: string[] }
  | { kind: 'requiredWithoutAll', fields: string[] }

export interface ValidatorWithConditionals<V extends Validator<never>> {
  __conditionals?: ConditionalRecord<V>[]
  __fieldConditions?: FieldCondition[]
}

export interface ConditionalAPI<V extends Validator<never>> {
  when: (
    field: string,
    match: unknown | ((value: unknown) => boolean),
    refine: (validator: V) => V,
  ) => V & ConditionalAPI<V>
  sometimes: () => V & ConditionalAPI<V>
  prohibited: () => V & ConditionalAPI<V>
  prohibitedIf: (field: string, valueOrFn: MatchPredicate) => V & ConditionalAPI<V>
  prohibitedUnless: (field: string, valueOrFn: MatchPredicate) => V & ConditionalAPI<V>
  excludeIf: (field: string, valueOrFn: MatchPredicate) => V & ConditionalAPI<V>
  excludeUnless: (field: string, valueOrFn: MatchPredicate) => V & ConditionalAPI<V>
  requiredIf: (field: string, valueOrFn: MatchPredicate) => V & ConditionalAPI<V>
  requiredUnless: (field: string, valueOrFn: MatchPredicate) => V & ConditionalAPI<V>
  requiredWith: (...fields: string[]) => V & ConditionalAPI<V>
  requiredWithAll: (...fields: string[]) => V & ConditionalAPI<V>
  requiredWithout: (...fields: string[]) => V & ConditionalAPI<V>
  requiredWithoutAll: (...fields: string[]) => V & ConditionalAPI<V>
}

type ConditionalValidator<V extends Validator<never>> = V
  & ConditionalAPI<V>
  & ValidatorWithConditionals<V>

function pushFieldCondition<V extends Validator<never>>(
  target: ConditionalValidator<V>,
  condition: FieldCondition,
): V & ConditionalAPI<V> {
  if (!target.__fieldConditions)
    target.__fieldConditions = []
  target.__fieldConditions.push(condition)
  return target
}

function when<V extends Validator<never>>(
  this: ConditionalValidator<V>,
  field: string,
  match: unknown | ((value: unknown) => boolean),
  refine: (validator: V) => V,
): V & ConditionalAPI<V> {
  if (!this.__conditionals) this.__conditionals = []
  this.__conditionals.push({ field, match, refine })
  return this
}

function sometimes<V extends Validator<never>>(this: ConditionalValidator<V>): V & ConditionalAPI<V> {
  this.optional()
  return this
}

function prohibitedMethod<V extends Validator<never>>(this: ConditionalValidator<V>): V & ConditionalAPI<V> {
  this.optional()
  return pushFieldCondition(this, { kind: 'prohibited' })
}

function prohibitedIfMethod<V extends Validator<never>>(this: ConditionalValidator<V>, field: string, valueOrFn: MatchPredicate): V & ConditionalAPI<V> {
  return pushFieldCondition(this, { kind: 'prohibitedIf', field, match: valueOrFn })
}

function prohibitedUnlessMethod<V extends Validator<never>>(this: ConditionalValidator<V>, field: string, valueOrFn: MatchPredicate): V & ConditionalAPI<V> {
  return pushFieldCondition(this, { kind: 'prohibitedUnless', field, match: valueOrFn })
}

function excludeIfMethod<V extends Validator<never>>(this: ConditionalValidator<V>, field: string, valueOrFn: MatchPredicate): V & ConditionalAPI<V> {
  return pushFieldCondition(this, { kind: 'excludeIf', field, match: valueOrFn })
}

function excludeUnlessMethod<V extends Validator<never>>(this: ConditionalValidator<V>, field: string, valueOrFn: MatchPredicate): V & ConditionalAPI<V> {
  return pushFieldCondition(this, { kind: 'excludeUnless', field, match: valueOrFn })
}

function requiredIfMethod<V extends Validator<never>>(this: ConditionalValidator<V>, field: string, valueOrFn: MatchPredicate): V & ConditionalAPI<V> {
  return pushFieldCondition(this, { kind: 'requiredIf', field, match: valueOrFn })
}

function requiredUnlessMethod<V extends Validator<never>>(this: ConditionalValidator<V>, field: string, valueOrFn: MatchPredicate): V & ConditionalAPI<V> {
  return pushFieldCondition(this, { kind: 'requiredUnless', field, match: valueOrFn })
}

function requiredWithMethod<V extends Validator<never>>(this: ConditionalValidator<V>, ...fields: string[]): V & ConditionalAPI<V> {
  return pushFieldCondition(this, { kind: 'requiredWith', fields })
}

function requiredWithAllMethod<V extends Validator<never>>(this: ConditionalValidator<V>, ...fields: string[]): V & ConditionalAPI<V> {
  return pushFieldCondition(this, { kind: 'requiredWithAll', fields })
}

function requiredWithoutMethod<V extends Validator<never>>(this: ConditionalValidator<V>, ...fields: string[]): V & ConditionalAPI<V> {
  return pushFieldCondition(this, { kind: 'requiredWithout', fields })
}

function requiredWithoutAllMethod<V extends Validator<never>>(this: ConditionalValidator<V>, ...fields: string[]): V & ConditionalAPI<V> {
  return pushFieldCondition(this, { kind: 'requiredWithoutAll', fields })
}

/**
 * Mixin: add `.when()`, `.sometimes()`, `.prohibited*()`, `.exclude*()`,
 * and `.required*()` methods to a validator instance.
 */
export function withConditionals<V extends Validator<never>>(validator: V): V & ConditionalAPI<V> {
  const augmented = validator as V & ConditionalAPI<V> & ValidatorWithConditionals<V>

  augmented.when = when
  augmented.sometimes = sometimes
  augmented.prohibited = prohibitedMethod
  augmented.prohibitedIf = prohibitedIfMethod
  augmented.prohibitedUnless = prohibitedUnlessMethod
  augmented.excludeIf = excludeIfMethod
  augmented.excludeUnless = excludeUnlessMethod
  augmented.requiredIf = requiredIfMethod
  augmented.requiredUnless = requiredUnlessMethod
  augmented.requiredWith = requiredWithMethod
  augmented.requiredWithAll = requiredWithAllMethod
  augmented.requiredWithout = requiredWithoutMethod
  augmented.requiredWithoutAll = requiredWithoutAllMethod

  return augmented
}

/**
 * Whether a value is considered non-empty / present for conditional rules
 * (`prohibited*`, `requiredWith*`, `requiredWithout*`, `requiredIf`, etc.).
 */
export function isValuePresent(value: unknown): boolean {
  if (value === undefined || value === null || value === '')
    return false
  if (Array.isArray(value) && value.length === 0)
    return false

  return true
}

function getSiblingValue(
  parent: Record<string, unknown> | null | undefined,
  field: string,
): unknown {
  if (!parent)
    return undefined
  if (Object.hasOwn(parent, field))
    return parent[field]

  if (field.includes('.')) {
    let cur: unknown = parent

    for (const part of field.split('.')) {
      if (cur === null || cur === undefined || typeof cur !== 'object' || !Object.hasOwn(cur, part))
        return undefined

      cur = (cur as Record<string, unknown>)[part]
    }

    return cur
  }

  return undefined
}

function matchesField(
  parent: Record<string, unknown> | null | undefined,
  field: string,
  match: MatchPredicate,
): boolean {
  if (parent === null || parent === undefined)
    return false

  const siblingValue = getSiblingValue(parent, field)
  if (typeof match === 'function')
    return Boolean((match as (value: unknown, parent?: Record<string, unknown>) => boolean)(siblingValue, parent))

  return siblingValue === match
}

export function shouldApplyConditional<V>(
  record: ConditionalRecord<V>,
  parent: Record<string, unknown> | null | undefined,
): boolean {
  if (parent === null || parent === undefined) return false

  const siblingValue = getSiblingValue(parent, record.field)

  if (typeof record.match === 'function') {
    return Boolean((record.match as (value: unknown) => boolean)(siblingValue))
  }

  return siblingValue === record.match
}

export interface FieldConditionEvaluation {
  excluded: boolean
  prohibited: boolean
  forceRequired: boolean
}

export function evaluateFieldConditions(
  validator: object,
  parent: Record<string, unknown> | null | undefined,
): FieldConditionEvaluation {
  const conditions = (validator as { __fieldConditions?: FieldCondition[] }).__fieldConditions
  if (!conditions || conditions.length === 0)
    return { excluded: false, prohibited: false, forceRequired: false }

  let excluded = false
  let prohibited = false
  let forceRequired = false

  for (const cond of conditions) {
    switch (cond.kind) {
      case 'excludeIf':
        if (matchesField(parent, cond.field, cond.match))
          excluded = true
        break
      case 'excludeUnless':
        if (!matchesField(parent, cond.field, cond.match))
          excluded = true
        break
      case 'prohibited':
        prohibited = true
        break
      case 'prohibitedIf':
        if (matchesField(parent, cond.field, cond.match))
          prohibited = true
        break
      case 'prohibitedUnless':
        if (!matchesField(parent, cond.field, cond.match))
          prohibited = true
        break
      case 'requiredIf':
        if (matchesField(parent, cond.field, cond.match))
          forceRequired = true
        break
      case 'requiredUnless':
        if (!matchesField(parent, cond.field, cond.match))
          forceRequired = true
        break
      case 'requiredWith':
        if (cond.fields.some(f => isValuePresent(getSiblingValue(parent, f))))
          forceRequired = true
        break
      case 'requiredWithAll':
        if (cond.fields.length > 0 && cond.fields.every(f => isValuePresent(getSiblingValue(parent, f))))
          forceRequired = true
        break
      case 'requiredWithout':
        if (cond.fields.some(f => !isValuePresent(getSiblingValue(parent, f))))
          forceRequired = true
        break
      case 'requiredWithoutAll':
        if (cond.fields.length > 0 && cond.fields.every(f => !isValuePresent(getSiblingValue(parent, f))))
          forceRequired = true
        break
    }
  }

  return { excluded, prohibited, forceRequired }
}

export function applyConditionals<V extends object>(
  base: V,
  parent: Record<string, unknown> | null | undefined,
): V {
  const records = (base as V & { __conditionals?: ConditionalRecord<V>[] }).__conditionals
  if (!records || records.length === 0) return base

  let working: V | null = null

  for (const record of records) {
    if (!shouldApplyConditional(record, parent)) continue

    if (working === null) working = cloneValidator(base)
    const refined: V = record.refine(working)

    if (refined !== working) {
      // A replacement can be a reusable schema. Keep prior field constraints
      // without mutating that schema or evaluating shared predicates twice.
      const previous = (working as ValidatorWithConditionals<Validator<never>>).__fieldConditions
      working = cloneValidator(refined)

      if (previous?.length) {
        const next = working as ValidatorWithConditionals<Validator<never>>
        next.__fieldConditions = [...new Set([...previous, ...(next.__fieldConditions ?? [])])]
      }
    }
  }

  return working ?? base
}

export function cloneValidator<V>(v: V): V {
  const clone = Object.create(Object.getPrototypeOf(v))
  Object.assign(clone, v)
  const rules = (v as unknown as { rules?: unknown[] }).rules
  if (Array.isArray(rules)) (clone as unknown as { rules: unknown[] }).rules = rules.slice()
  const conditionals = (v as unknown as { __conditionals?: ConditionalRecord<Validator<never>>[] }).__conditionals
  if (Array.isArray(conditionals)) (clone as unknown as { __conditionals: ConditionalRecord<Validator<never>>[] }).__conditionals = conditionals.slice()
  const fieldConditions = (v as unknown as { __fieldConditions?: FieldCondition[] }).__fieldConditions
  if (Array.isArray(fieldConditions)) (clone as unknown as { __fieldConditions: FieldCondition[] }).__fieldConditions = fieldConditions.slice()
  return clone as V
}

/**
 * Lightweight standalone conditional validator for direct use in rule objects
 * (e.g. `{ secret: prohibitedIf('role', 'guest') }`).
 */
function createStandaloneConditionalValidator(): Validator<unknown> & ConditionalAPI<Validator<unknown>> {
  const rules: ValidationRule<unknown>[] = []
  const base: Validator<unknown> = {
    name: 'custom',
    isRequired: false,
    getRules() {
      return rules
    },
    test(value: unknown) {
      return this.validate(value).valid
    },
    required() {
      this.isRequired = true
      return this as typeof this & RequiredMarker
    },
    optional() {
      this.isRequired = false
      return this
    },
    validate(value: unknown): ValidationResult {
      if (this.isRequired && !isValuePresent(value)) {
        return {
          valid: false,
          errors: [{ message: 'value is required', rule: 'required' } as { message: string }],
        }
      }

      return { valid: true, errors: [] }
    },
  }
  return withConditionals(base)
}

// Standalone Laravel-style conditional rule helpers
export function prohibited(): Validator<unknown> & ConditionalAPI<Validator<unknown>> {
  return createStandaloneConditionalValidator().prohibited()
}

export function prohibitedIf(field: string, valueOrFn: MatchPredicate): Validator<unknown> & ConditionalAPI<Validator<unknown>> {
  return createStandaloneConditionalValidator().prohibitedIf(field, valueOrFn)
}

export function prohibitedUnless(field: string, valueOrFn: MatchPredicate): Validator<unknown> & ConditionalAPI<Validator<unknown>> {
  return createStandaloneConditionalValidator().prohibitedUnless(field, valueOrFn)
}

export function excludeIf(field: string, valueOrFn: MatchPredicate): Validator<unknown> & ConditionalAPI<Validator<unknown>> {
  return createStandaloneConditionalValidator().excludeIf(field, valueOrFn)
}

export function excludeUnless(field: string, valueOrFn: MatchPredicate): Validator<unknown> & ConditionalAPI<Validator<unknown>> {
  return createStandaloneConditionalValidator().excludeUnless(field, valueOrFn)
}

export function requiredIf(field: string, valueOrFn: MatchPredicate): Validator<unknown> & ConditionalAPI<Validator<unknown>> {
  return createStandaloneConditionalValidator().requiredIf(field, valueOrFn)
}

export function requiredUnless(field: string, valueOrFn: MatchPredicate): Validator<unknown> & ConditionalAPI<Validator<unknown>> {
  return createStandaloneConditionalValidator().requiredUnless(field, valueOrFn)
}

export function requiredWith(...fields: string[]): Validator<unknown> & ConditionalAPI<Validator<unknown>> {
  return createStandaloneConditionalValidator().requiredWith(...fields)
}

export function requiredWithAll(...fields: string[]): Validator<unknown> & ConditionalAPI<Validator<unknown>> {
  return createStandaloneConditionalValidator().requiredWithAll(...fields)
}

export function requiredWithout(...fields: string[]): Validator<unknown> & ConditionalAPI<Validator<unknown>> {
  return createStandaloneConditionalValidator().requiredWithout(...fields)
}

export function requiredWithoutAll(...fields: string[]): Validator<unknown> & ConditionalAPI<Validator<unknown>> {
  return createStandaloneConditionalValidator().requiredWithoutAll(...fields)
}
