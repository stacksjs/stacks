/**
 * Object validator with cross-field context — backs the Stacks
 * `schema.object(...)` so `.when()`, `.prohibited*()`, `.exclude*()`,
 * `.required*()` clauses, dot-wildcard array keys (`items.*.email`, `tags.*`),
 * rule lists (`[schema.string().email(), Rule.unique('users', 'email')]`),
 * and async validators (`validateAsync` / `validateObjectWithContext`)
 * work seamlessly together.
 */

import type { RequiredMarker, ValidationResult, ValidationRule, Validator } from '@stacksjs/ts-validation'
import { rememberValidatedValue } from './validated-value'
import { validationFailure, validateRule } from './messages'
import {
  applyConditionals,
  cloneValidator,
  evaluateFieldConditions,
  isValuePresent,
  withConditionals,
} from './conditional'
import type { ConditionalAPI } from './conditional'

export type FieldRuleEntry = Validator<never> | readonly Validator<never>[]
export type ValidatorShape = Readonly<Record<string, FieldRuleEntry>>

/** Resolve the value accepted by one validator or rule tuple. */
export type InferValidatorValue<TValidator> =
  TValidator extends Validator<infer TValue>
    ? TValue
    : TValidator extends readonly [Validator<infer TFirst>, ...unknown[]]
      ? TFirst
      : TValidator extends readonly Validator<infer TItem>[]
        ? TItem
        : never

/** Resolve an object value directly from its validator shape. */
export type InferObjectShape<TShape extends ValidatorShape> = {
  -readonly [TKey in keyof TShape]: InferValidatorValue<TShape[TKey]>
}

export interface ObjectWithContextValidator<TShape extends ValidatorShape> extends Validator<InferObjectShape<TShape>> {
  readonly name: 'object'
  validate: (value: InferObjectShape<TShape>) => ValidationResult
  validateAsync: (value: unknown) => Promise<ValidationResult & { value?: InferObjectShape<TShape> }>
  getShape: () => TShape
  required: () => this & RequiredMarker
  optional: () => this
  isPartOfShape: boolean
  shape: <TNextShape extends ValidatorShape>(shape: TNextShape) => ObjectWithContextValidator<TNextShape>
  strict: (strict?: boolean) => this
  custom: (validationFn: (value: InferObjectShape<TShape>) => boolean, message: string) => this
  addRule: (rule: ValidationRule<InferObjectShape<TShape>>) => this
  setFieldName: (name: string) => this
  setIsPartOfShape: (isPartOfShape: boolean) => this
}

export interface ExpandedWildcardTarget {
  concretePath: string
  segments: Array<string | number>
  value: unknown
  present: boolean
  localParent: Record<string, unknown>
}

function isWildcardOrNestedKey(key: string, parent: Record<string, unknown>): boolean {
  if (key.includes('*'))
    return true
  if (key.includes('.') && !Object.hasOwn(parent, key))
    return true

  return false
}

interface WildcardInvalidPath {
  path: string
  message: string
  rule: string
  localParent: Record<string, unknown>
}

interface WildcardMissingPath {
  segments: Array<string | number>
  path: string
  localParent: Record<string, unknown>
}

interface DetailedWildcardExpansion {
  targets: ExpandedWildcardTarget[]
  invalidPaths: WildcardInvalidPath[]
  missingPaths: WildcardMissingPath[]
  emptyArrays: Array<Array<string | number>>
}

function expandWildcardTargetsDetailed(
  pattern: string,
  parent: Record<string, unknown>,
): DetailedWildcardExpansion {
  const parts = pattern.split('.')
  const targets: ExpandedWildcardTarget[] = []
  const invalidPaths: WildcardInvalidPath[] = []
  const missingPaths: WildcardMissingPath[] = []
  const emptyArrays: Array<Array<string | number>> = []

  const walk = (
    current: unknown,
    index: number,
    concreteParts: Array<string | number>,
    localParent: Record<string, unknown>,
  ): void => {
    const seg = parts[index]
    if (seg === undefined)
      return

    const isLast = index === parts.length - 1

    if (seg === '*') {
      if (!Array.isArray(current)) {
        if (current === undefined || current === null) {
          missingPaths.push({
            segments: concreteParts,
            path: [...concreteParts, ...parts.slice(index)].join('.'),
            localParent,
          })
        }
        else {
          const arrayPath = concreteParts.length > 0 ? concreteParts.join('.') : pattern
          invalidPaths.push({
            path: arrayPath,
            message: `The ${arrayPath} field must be an array.`,
            rule: 'array',
            localParent,
          })
        }

        return
      }

      if (!current.length) emptyArrays.push(concreteParts)

      for (let i = 0; i < current.length; i++) {
        const nextParts: Array<string | number> = [...concreteParts, i]
        const item = current[i]

        if (isLast) {
          targets.push({
            concretePath: nextParts.join('.'),
            segments: nextParts,
            value: item,
            present: true,
            localParent: (item !== null && typeof item === 'object' && !Array.isArray(item))
              ? (item as Record<string, unknown>)
              : localParent,
          })
        }
        else {
          const nextParent = (item !== null && typeof item === 'object' && !Array.isArray(item))
            ? (item as Record<string, unknown>)
            : localParent
          walk(item, index + 1, nextParts, nextParent)
        }
      }

      return
    }

    if (current === null || current === undefined || typeof current !== 'object' || Array.isArray(current)) {
      if (isLast) {
        const nextParts: Array<string | number> = [...concreteParts, seg]
        targets.push({
          concretePath: nextParts.join('.'),
          segments: nextParts,
          value: undefined,
          present: false,
          localParent,
        })
      }
      else {
        missingPaths.push({
          segments: concreteParts,
          path: [...concreteParts, ...parts.slice(index)].join('.'),
          localParent,
        })
      }

      return
    }

    const record = current as Record<string, unknown>
    const hasProp = Object.hasOwn(record, seg)
    const nextVal = hasProp ? record[seg] : undefined
    const nextParts: Array<string | number> = [...concreteParts, seg]

    if (isLast) {
      targets.push({
        concretePath: nextParts.join('.'),
        segments: nextParts,
        value: nextVal,
        present: hasProp,
        localParent: record,
      })
    }
    else {
      walk(nextVal, index + 1, nextParts, record)
    }
  }

  walk(parent, 0, [], parent)
  return { targets, invalidPaths, missingPaths, emptyArrays }
}

/**
 * Expand a dot-wildcard pattern like `'items.*.email'` or `'tags.*'` against
 * `parent` into concrete per-index targets (`'items.0.email'`, `'tags.0'`, etc.).
 */
export function expandWildcardTargets(
  pattern: string,
  parent: Record<string, unknown>,
): ExpandedWildcardTarget[] {
  return expandWildcardTargetsDetailed(pattern, parent).targets
}

function defineOwn(target: Record<string | number, unknown> | unknown[], key: string | number, value: unknown): void {
  if (typeof key === 'number' || Array.isArray(target)) {
    ;(target as Record<string | number, unknown>)[key] = value
  }
  else {
    Object.defineProperty(target, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    })
  }
}

function setDeepValue(target: Record<string, unknown>, segments: Array<string | number>, value: unknown, onlyIfMissing = false): void {
  if (segments.length === 0)
    return

  let cursor: Record<string | number, unknown> = target

  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!
    const nextSeg = segments[i + 1]
    const existing = typeof seg === 'number' ? cursor[seg] : (Object.hasOwn(cursor, seg) ? cursor[seg] : undefined)

    if (existing === undefined || existing === null || typeof existing !== 'object') {
      defineOwn(cursor, seg, typeof nextSeg === 'number' ? [] : {})
    }

    cursor = cursor[seg] as Record<string | number, unknown>
  }

  const lastSeg = segments[segments.length - 1]!
  if (!onlyIfMissing || !Object.hasOwn(cursor, lastSeg))
    defineOwn(cursor, lastSeg, value)
}

function preserveWildcardRow(target: Record<string, unknown>, segments: Array<string | number>): void {
  const index = segments.findLastIndex(segment => typeof segment === 'number')
  if (index >= 0)
    setDeepValue(target, segments.slice(0, index + 1), {}, true)
}

function normalizeRuleList(entry: FieldRuleEntry): Validator<never>[] {
  return Array.isArray(entry) ? [...entry] : [entry as Validator<never>]
}

interface SingleFieldOutcome {
  excluded: boolean
  valid: boolean
  errors: Record<string, { message: string }[]> | { message: string }[]
  value: unknown
}

function runSyncFieldValidators(
  ruleList: Validator<never>[],
  fieldKey: string,
  fieldValue: unknown,
  checks: AsyncCheck[],
  parent: Record<string, unknown>,
  fallbackParent?: Record<string, unknown>,
): SingleFieldOutcome {
  // Check field conditions across all rules in the list first
  let excluded = false
  let prohibited = false
  let forceRequired = false

  const contextParent = fallbackParent && fallbackParent !== parent
    ? { ...fallbackParent, ...parent }
    : parent

  const selected = ruleList.map(rule => applyConditionals(rule, contextParent))

  for (const baseChild of selected) {
    const evalResult = evaluateFieldConditions(baseChild, contextParent)
    if (evalResult.excluded) excluded = true
    if (evalResult.prohibited) prohibited = true
    if (evalResult.forceRequired) forceRequired = true
  }

  if (excluded)
    return { excluded: true, valid: true, errors: [], value: undefined }

  if (prohibited) {
    if (isValuePresent(fieldValue)) {
      return {
        excluded: false,
        valid: false,
        errors: [validationFailure(`The ${fieldKey} field is prohibited.`, 'prohibited')],
        value: fieldValue,
      }
    }

    return { excluded: false, valid: true, errors: [], value: fieldValue }
  }

  if (forceRequired && !isValuePresent(fieldValue)) {
    return {
      excluded: false,
      valid: false,
      errors: [validationFailure(`The ${fieldKey} field is required.`, 'required')],
      value: fieldValue,
    }
  }

  let currentValue = fieldValue

  for (let child of selected) {
    if (forceRequired && !child.isRequired) {
      child = cloneValidator(child)
      if (typeof child.required === 'function')
        child.required()
      else
        child.isRequired = true
    }

    const result = validateRule(child, currentValue)
    if (!result.valid) {
      return {
        excluded: false,
        valid: false,
        errors: result.errors as Record<string, { message: string }[]> | { message: string }[],
        value: currentValue,
      }
    }

    const projected = 'value' in result ? result.value : currentValue
    collectChecks(checks, child, currentValue, projected, fieldKey)
    currentValue = projected
  }

  return { excluded: false, valid: true, errors: [], value: currentValue }
}

const ARRAY_ELEMENT_SYMBOL = Symbol.for('stacks.validation.arrayElement')
const OBJECT_SYMBOL = Symbol.for('stacks.validation.contextObject')

type AsyncCapableValidator = Validator<never> & {
  validateAsync?: (value: unknown, fieldName?: string) => Promise<ValidationResult>
  [ARRAY_ELEMENT_SYMBOL]?: AsyncCapableValidator
  [OBJECT_SYMBOL]?: boolean
}

interface AsyncCheck {
  path: string
  run: () => Promise<ValidationResult>
}

// A projected object is unique to this validation, even for a reused input or
// schema. Carry its selected checks through array.each() without re-evaluating
// conditions or traversing the original input again after an await.
const checksKey = Symbol.for('stacks.validation.pendingChecks')
const pendingChecks = ((globalThis as Record<symbol, unknown>)[checksKey] ??= new WeakMap()) as WeakMap<object, AsyncCheck[]>

function collectChecks(checks: AsyncCheck[], rule: AsyncCapableValidator, input: unknown, projected: unknown, path: string): void {
  if (input === undefined || input === null) return

  const element = rule[ARRAY_ELEMENT_SYMBOL]

  if (element && Array.isArray(input) && Array.isArray(projected)) {
    for (let i = 0; i < input.length; i++)
      collectChecks(checks, element, input[i], projected[i], `${path}.${i}`)
  }
  else if (rule[OBJECT_SYMBOL]) {
    if (projected && typeof projected === 'object') {
      for (const check of pendingChecks.get(projected) ?? [])
        checks.push({ path: `${path}.${check.path}`, run: check.run })
    }
  }
  else if (typeof rule.validateAsync === 'function') {
    const column = path.split('.').filter(part => !/^\d+$/.test(part)).pop()
    checks.push({ path, run: () => rule.validateAsync!(input, column) })
  }
}

export function objectWithContext<const TShape extends ValidatorShape = Record<string, never>>(
  initialShape?: TShape,
): ObjectWithContextValidator<TShape> & ConditionalAPI<ObjectWithContextValidator<TShape>> {
  type ObjectState = ObjectWithContextValidator<TShape> & {
    schema: ValidatorShape
    strictMode: boolean
    rules: ValidationRule<InferObjectShape<TShape>>[]
    fieldName?: string
    [OBJECT_SYMBOL]: true
  }
  const validator: ObjectState = {
    name: 'object',
    [OBJECT_SYMBOL]: true,
    isRequired: true,
    schema: initialShape ?? {},
    strictMode: false,
    rules: [],
    getRules() {
      return this.rules
    },
    test(value: InferObjectShape<TShape>) {
      return this.validate(value).valid
    },
    isPartOfShape: false,

    shape<TNextShape extends ValidatorShape>(next: TNextShape) {
      this.schema = next
      return this as unknown as ObjectWithContextValidator<TNextShape>
    },

    getShape() {
      return this.schema as TShape
    },

    strict(strict = true) {
      this.strictMode = strict
      return this
    },

    addRule(rule) {
      this.rules = [...this.rules, rule]
      return this
    },

    custom(validationFn, message) {
      return this.addRule({ name: 'custom', test: validationFn, message })
    },

    setFieldName(name: string) {
      this.fieldName = name
      return this
    },

    setIsPartOfShape(isPartOfShape: boolean) {
      this.isPartOfShape = isPartOfShape
      return this
    },

    required() {
      this.isRequired = true
      return this as unknown as ObjectChain & RequiredMarker
    },

    optional() {
      this.isRequired = false
      return this as unknown as ObjectChain
    },

    validate(value: unknown): ValidationResult {
      const isEmpty = value === undefined || value === null
      if (!this.isRequired && isEmpty) {
        return { valid: true, errors: this.isPartOfShape ? {} : [] }
      }

      if (this.isRequired && isEmpty) {
        const error = validationFailure('value is required', 'required')
        return this.isPartOfShape
          ? { valid: false, errors: { object: [error] } }
          : { valid: false, errors: [error] }
      }

      if (typeof value !== 'object' || Array.isArray(value)) {
        const message = 'Must be an object'
        return this.isPartOfShape
          ? { valid: false, errors: { object: [{ message }] } }
          : { valid: false, errors: [{ message }] }
      }

      const parent = value as Record<string, unknown>
      const errors: Record<string, { message: string }[]> = Object.create(null)
      const cleaned: Record<string, unknown> = {}
      const checks: AsyncCheck[] = []
      const declaredRoots = new Set<string>()
      let hasErrors = false

      for (const key of Object.keys(this.schema)) {
        const entry = this.schema[key]
        if (!entry) continue

        const ruleList = normalizeRuleList(entry)
        const rootSegment = key.split('.')[0] ?? key
        declaredRoots.add(rootSegment)

        if (isWildcardOrNestedKey(key, parent)) {
          const { targets, invalidPaths, missingPaths, emptyArrays } = expandWildcardTargetsDetailed(key, parent)

          for (const segments of emptyArrays)
            setDeepValue(cleaned, segments, [], true)

          for (const invalid of invalidPaths) {
            const contextParent = invalid.localParent !== parent
              ? { ...parent, ...invalid.localParent }
              : parent
            if (ruleList.some(r => evaluateFieldConditions(applyConditionals(r, contextParent), contextParent).excluded))
              continue

            hasErrors = true
            errors[invalid.path] = [validationFailure(invalid.message, invalid.rule)]
          }

          for (const missing of missingPaths) {
            const outcome = runSyncFieldValidators(
              ruleList,
              missing.path,
              undefined,
              checks,
              missing.localParent,
              parent,
            )
            if (outcome.excluded)
              continue

            if (outcome.valid) {
              if (missing.localParent !== parent)
                preserveWildcardRow(cleaned, missing.segments)
              continue
            }

            hasErrors = true

            if (!Array.isArray(outcome.errors)) {
              for (const [nestedKey, nestedErrors] of Object.entries(outcome.errors))
                errors[`${missing.path}.${nestedKey}`] = nestedErrors
            }
            else {
              errors[missing.path] = outcome.errors
            }
          }

          for (const target of targets) {
            const outcome = runSyncFieldValidators(
              ruleList,
              target.concretePath,
              target.value,
              checks,
              target.localParent,
              parent,
            )
            if (outcome.excluded)
              continue

            if (outcome.valid) {
              if (target.present)
                setDeepValue(cleaned, target.segments, outcome.value)
              else if (target.localParent !== parent)
                preserveWildcardRow(cleaned, target.segments)
              continue
            }

            hasErrors = true

            if (!Array.isArray(outcome.errors)) {
              for (const [nestedKey, nestedErrors] of Object.entries(outcome.errors))
                errors[`${target.concretePath}.${nestedKey}`] = nestedErrors
            }
            else {
              errors[target.concretePath] = outcome.errors
            }
          }
          continue
        }

        const fieldValue = Object.hasOwn(parent, key) ? parent[key] : undefined
        const outcome = runSyncFieldValidators(ruleList, key, fieldValue, checks, parent)

        if (outcome.excluded)
          continue

        if (outcome.valid) {
          if (Object.hasOwn(parent, key))
            defineOwn(cleaned, key, outcome.value)
          continue
        }

        hasErrors = true

        if (!Array.isArray(outcome.errors)) {
          for (const [nestedKey, nestedErrors] of Object.entries(outcome.errors))
            errors[`${key}.${nestedKey}`] = nestedErrors
        }
        else {
          errors[key] = outcome.errors
        }
      }

      if (this.strictMode) {
        for (const key of Object.keys(parent)) {
          if (Object.hasOwn(this.schema, key) || declaredRoots.has(key)) continue

          hasErrors = true
          errors[key] = [validationFailure(`${key} is not an allowed field`, 'strict')]
        }
      }

      if (hasErrors) return { valid: false, errors }

      for (const rule of this.rules) {
        if (rule.test(parent as InferObjectShape<TShape>)) continue

        const at = this.fieldName ?? 'object'
        errors[at] = [...(errors[at] ?? []), validationFailure(rule.message, rule.name)]
        hasErrors = true
      }

      if (hasErrors) return { valid: false, errors }

      if (checks.length) pendingChecks.set(cleaned, checks)
      rememberValidatedValue(this, parent, cleaned)
      return { valid: true, errors: {}, value: cleaned } as ValidationResult
    },

    async validateAsync(value: unknown): Promise<ValidationResult & { value?: InferObjectShape<TShape> }> {
      const syncResult = this.validate(value as InferObjectShape<TShape>) as ValidationResult & { value?: InferObjectShape<TShape> }
      if (!syncResult.valid)
        return syncResult

      if (!syncResult.value) return syncResult
      const checks = pendingChecks.get(syncResult.value)
      if (!checks) return syncResult
      pendingChecks.delete(syncResult.value)
      const errors: Record<string, { message: string }[]> = Object.create(null)
      for (const check of checks) {
        const result = await check.run()
        if (result.valid) continue

        if (Array.isArray(result.errors))
          (errors[check.path] ??= []).push(...result.errors)
        else {
          for (const [key, list] of Object.entries(result.errors))
            (errors[`${check.path}.${key}`] ??= []).push(...list)
        }
      }
      return Object.keys(errors).length ? { valid: false, errors } : syncResult
    },
  }

  type ObjectChain = ObjectState & ConditionalAPI<ObjectWithContextValidator<TShape>>
  const augmented = withConditionals(validator as unknown as Validator<never>) as unknown as ObjectChain

  return augmented
}

/**
 * Convenience async helper: validates `input` against `shape` running both
 * synchronous rules (including conditionals & dot-wildcards) and async rules
 * (such as `Rule.unique`, `Rule.exists`, `Password.uncompromised`, `FileValidator`).
 */
export async function validateObjectWithContext<const TShape extends ValidatorShape>(
  shape: TShape,
  input: Record<string, unknown>,
): Promise<ValidationResult & { value?: InferObjectShape<TShape> }> {
  return await objectWithContext(shape).validateAsync(input)
}
