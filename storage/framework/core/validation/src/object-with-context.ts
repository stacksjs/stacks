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

export type FieldRuleEntry = Validator<any> | readonly Validator<any>[]
export type ValidatorShape = Readonly<Record<string, FieldRuleEntry>>

/** Resolve the value accepted by one validator or rule tuple. */
export type InferValidatorValue<TValidator> =
  TValidator extends Validator<infer TValue>
    ? TValue
    : TValidator extends readonly [Validator<infer TFirst>, ...any[]]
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
  path: string
  localParent: Record<string, unknown>
}

interface DetailedWildcardExpansion {
  targets: ExpandedWildcardTarget[]
  invalidPaths: WildcardInvalidPath[]
  missingPaths: WildcardMissingPath[]
}

function expandWildcardTargetsDetailed(
  pattern: string,
  parent: Record<string, unknown>,
): DetailedWildcardExpansion {
  const parts = pattern.split('.')
  const targets: ExpandedWildcardTarget[] = []
  const invalidPaths: WildcardInvalidPath[] = []
  const missingPaths: WildcardMissingPath[] = []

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
  return { targets, invalidPaths, missingPaths }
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

function defineOwn(target: Record<string, unknown>, key: string | number, value: unknown): void {
  if (typeof key === 'number' || Array.isArray(target)) {
    ;(target as any)[key] = value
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

function setDeepValue(target: Record<string, unknown>, segments: Array<string | number>, value: unknown): void {
  if (segments.length === 0)
    return
  let cursor: any = target
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!
    const nextSeg = segments[i + 1]
    const existing = typeof seg === 'number' ? cursor[seg] : (Object.hasOwn(cursor, seg) ? cursor[seg] : undefined)
    if (existing === undefined || existing === null || typeof existing !== 'object') {
      defineOwn(cursor, seg, typeof nextSeg === 'number' ? [] : {})
    }
    cursor = cursor[seg]
  }
  const lastSeg = segments[segments.length - 1]!
  defineOwn(cursor, lastSeg, value)
}

function normalizeRuleList(entry: FieldRuleEntry): Validator<any>[] {
  return Array.isArray(entry) ? [...entry] : [entry as Validator<any>]
}

interface SingleFieldOutcome {
  excluded: boolean
  valid: boolean
  errors: Record<string, { message: string }[]> | { message: string }[]
  value: unknown
}

function runSyncFieldValidators(
  ruleList: Validator<any>[],
  fieldKey: string,
  fieldValue: unknown,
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

  for (const baseChild of ruleList) {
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
  for (const baseChild of ruleList) {
    let child = applyConditionals(baseChild, contextParent)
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
    if ('value' in result)
      currentValue = result.value
  }

  return { excluded: false, valid: true, errors: [], value: currentValue }
}

const ASYNC_ONLY_SYMBOL = Symbol.for('stacks.validation.validateAsyncOnly')
const ARRAY_ELEMENT_SYMBOL = Symbol.for('stacks.validation.arrayElement')

type AsyncCapableValidator = Validator<any> & {
  validateAsync?: (value: unknown, fieldName?: string) => Promise<ValidationResult>
  [ASYNC_ONLY_SYMBOL]?: (value: unknown) => Promise<ValidationResult>
}

export function objectWithContext<const TShape extends ValidatorShape = Record<string, never>>(
  initialShape?: TShape,
): ObjectWithContextValidator<TShape> & ConditionalAPI<ObjectWithContextValidator<TShape>> {
  type ObjectState = ObjectWithContextValidator<TShape> & {
    schema: ValidatorShape
    strictMode: boolean
    rules: ValidationRule<InferObjectShape<TShape>>[]
    fieldName?: string
    [ASYNC_ONLY_SYMBOL]: (value: unknown) => Promise<ValidationResult>
  }
  const validator: ObjectState = {
    name: 'object',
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
      const declaredRoots = new Set<string>()
      let hasErrors = false

      for (const key of Object.keys(this.schema)) {
        const entry = this.schema[key]
        if (!entry) continue

        const ruleList = normalizeRuleList(entry)
        const rootSegment = key.split('.')[0] ?? key
        declaredRoots.add(rootSegment)

        if (isWildcardOrNestedKey(key, parent)) {
          const { targets, invalidPaths, missingPaths } = expandWildcardTargetsDetailed(key, parent)

          for (const invalid of invalidPaths) {
            const contextParent = invalid.localParent !== parent
              ? { ...parent, ...invalid.localParent }
              : parent
            if (ruleList.some(r => evaluateFieldConditions(r, contextParent).excluded))
              continue
            hasErrors = true
            errors[invalid.path] = [validationFailure(invalid.message, invalid.rule)]
          }

          for (const missing of missingPaths) {
            const outcome = runSyncFieldValidators(
              ruleList,
              missing.path,
              undefined,
              missing.localParent,
              parent,
            )
            if (outcome.excluded || outcome.valid)
              continue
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
              target.localParent,
              parent,
            )
            if (outcome.excluded)
              continue
            if (outcome.valid) {
              if (target.present)
                setDeepValue(cleaned, target.segments, outcome.value)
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
        const outcome = runSyncFieldValidators(ruleList, key, fieldValue, parent)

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

      rememberValidatedValue(this, parent, cleaned)
      return { valid: true, errors: {}, value: cleaned } as ValidationResult
    },

    async validateAsync(value: unknown): Promise<ValidationResult & { value?: InferObjectShape<TShape> }> {
      const syncResult = this.validate(value as InferObjectShape<TShape>) as ValidationResult & { value?: InferObjectShape<TShape> }
      if (!syncResult.valid)
        return syncResult

      const asyncOnly = await (this as unknown as AsyncCapableValidator)[ASYNC_ONLY_SYMBOL]!(value)
      if (!asyncOnly.valid)
        return asyncOnly as ValidationResult & { value?: InferObjectShape<TShape> }

      return syncResult
    },

    [ASYNC_ONLY_SYMBOL]: async function (this: ObjectState, value: unknown): Promise<ValidationResult> {
      if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value))
        return { valid: true, errors: {} }

      const parent = value as Record<string, unknown>
      const asyncErrors: Record<string, { message: string }[]> = Object.create(null)

      const runOneAsync = async (rule: Validator<any>, val: unknown, fieldPath: string, columnHint?: string): Promise<void> => {
        const elementRule = (rule as unknown as Record<symbol, Validator<any> | undefined>)[ARRAY_ELEMENT_SYMBOL]
        if (elementRule && Array.isArray(val)) {
          for (let i = 0; i < val.length; i++) {
            const elem = val[i]
            if (elem === undefined || elem === null) continue
            await runOneAsync(elementRule, elem, `${fieldPath}.${i}`, columnHint)
          }
          return
        }
        const asyncRule = rule as AsyncCapableValidator
        if (typeof asyncRule[ASYNC_ONLY_SYMBOL] === 'function') {
          const nested = await asyncRule[ASYNC_ONLY_SYMBOL](val)
          if (!nested.valid) {
            if (!Array.isArray(nested.errors)) {
              for (const [k, list] of Object.entries(nested.errors))
                asyncErrors[`${fieldPath}.${k}`] = [...(asyncErrors[`${fieldPath}.${k}`] ?? []), ...(list as { message: string }[])]
            }
            else {
              asyncErrors[fieldPath] = [...(asyncErrors[fieldPath] ?? []), ...nested.errors]
            }
          }
          return
        }
        if (typeof asyncRule.validateAsync !== 'function')
          return
        const res = await asyncRule.validateAsync(val, columnHint)
        if (!res.valid) {
          const list = Array.isArray(res.errors) ? res.errors : Object.values(res.errors).flat()
          asyncErrors[fieldPath] = [...(asyncErrors[fieldPath] ?? []), ...list]
        }
      }

      for (const key of Object.keys(this.schema)) {
        const entry = this.schema[key]
        if (!entry) continue
        const ruleList = normalizeRuleList(entry)

        if (isWildcardOrNestedKey(key, parent)) {
          const targets = expandWildcardTargets(key, parent)
          for (const target of targets) {
            if (target.value === undefined || target.value === null)
              continue
            const contextParent = target.localParent !== parent
              ? { ...parent, ...target.localParent }
              : parent
            if (ruleList.some(r => evaluateFieldConditions(r, contextParent).excluded))
              continue
            const leafColumn = key.split('.').pop()
            for (const rule of ruleList) {
              await runOneAsync(rule, target.value, target.concretePath, leafColumn)
            }
          }
          continue
        }

        if (ruleList.some(r => evaluateFieldConditions(r, parent).excluded))
          continue

        const fieldVal = Object.hasOwn(parent, key) ? parent[key] : undefined
        if (fieldVal === undefined || fieldVal === null)
          continue

        for (const rule of ruleList)
          await runOneAsync(rule, fieldVal, key, key)
      }

      if (Object.keys(asyncErrors).length > 0)
        return { valid: false, errors: asyncErrors }

      return { valid: true, errors: {} }
    },
  }

  type ObjectChain = ObjectState & ConditionalAPI<ObjectWithContextValidator<TShape>>
  const augmented = withConditionals(validator as unknown as Validator<any>) as unknown as ObjectChain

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
