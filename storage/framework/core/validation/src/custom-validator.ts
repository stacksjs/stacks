import type { Infer, IsRequired, Validator } from '@stacksjs/ts-validation'
import type {
  CustomValidatorContext,
  CustomValidatorOutcome,
  StacksValidator,
  ValidatorClassName,
} from '@stacksjs/types'
import { schema } from './schema'

export type {
  CustomValidatorContext,
  CustomValidatorOutcome,
  StacksValidator,
} from '@stacksjs/types'

export type SchemaInstance = typeof schema

export interface CustomValidatorRuleDefinition<TRule extends Validator<never>> {
  name?: string
  /** Synchronous schema rule (or factory `(schema) => rule`) run before `validate()`. */
  rule: TRule | ((s: SchemaInstance) => TRule)
  /** Optional explicit normalization hook run before `validate()`, whose return value replaces the validated value. */
  transform?(value: Infer<TRule>, ctx: CustomValidatorContext): Infer<TRule> | Promise<Infer<TRule>>
  /** Check-only sync or async validator. Return `true`/`undefined` on pass, or `string`/`string[]`/`false` on failure. */
  validate(value: Infer<TRule>, ctx: CustomValidatorContext): CustomValidatorOutcome | Promise<CustomValidatorOutcome>
  /** When true, `validate()` runs even if the field is `undefined` / omitted (default: false). */
  runWhenEmpty?: boolean
  /** Marks a validator as expecting positional arguments in tuple form (`['Unique', 'posts', 'slug']`). */
  parameterized?: boolean
  /** Fallback error message when `validate()` returns `false`. */
  message?: string
  /** Optional OpenAPI description fallback for fields using this validator. */
  description?: string
  /** Optional OpenAPI example fallback for fields using this validator. */
  example?: unknown
}

export interface CustomValidatorDefinition<TValue = unknown, TRequired extends boolean = true> {
  name?: string
  /** Optional synchronous schema rule (or factory `(schema) => rule`) run before `validate()`. */
  rule?: Validator<never> | ((s: SchemaInstance) => Validator<never>)
  /** Optional explicit normalization hook run before `validate()`, whose return value replaces the validated value. */
  transform?(value: TValue, ctx: CustomValidatorContext): TValue | Promise<TValue>
  /** Check-only sync or async validator. Return `true`/`undefined` on pass, or `string`/`string[]`/`false` on failure. */
  validate(value: TValue, ctx: CustomValidatorContext): CustomValidatorOutcome | Promise<CustomValidatorOutcome>
  /** When true, `validate()` runs even if the field is `undefined` / omitted (default: false). */
  runWhenEmpty?: boolean
  /** Marks a validator as expecting positional arguments in tuple form (`['Unique', 'posts', 'slug']`). */
  parameterized?: boolean
  /** Explicit compile-time required marker when using an explicit type argument without an inferred `rule`. */
  required?: TRequired
  /** Fallback error message when `validate()` returns `false`. */
  message?: string
  /** Optional OpenAPI description fallback for fields using this validator. */
  description?: string
  /** Optional OpenAPI example fallback for fields using this validator. */
  example?: unknown
}

/**
 * Define a reusable custom validator under `app/Validators/`.
 *
 * Supports an optional synchronous `rule` (evaluated before `validate()`),
 * an optional explicit `transform()` normalization hook, and a sync or async
 * check-only `validate(value, ctx)` function returning `true`/`void` on pass
 * or `string`/`string[]`/`false` on failure.
 */
export function defineValidator<TRule extends Validator<never>>(
  definition: CustomValidatorRuleDefinition<TRule>,
): StacksValidator<Infer<TRule>, IsRequired<TRule>>
export function defineValidator<TValue = unknown, TRequired extends boolean = true>(
  definition: CustomValidatorDefinition<TValue, TRequired>,
): StacksValidator<TValue, TRequired>
export function defineValidator(
  definition: CustomValidatorDefinition<unknown, boolean> | CustomValidatorRuleDefinition<Validator<never>>,
): StacksValidator<unknown, boolean> {
  if (!definition || typeof definition.validate !== 'function')
    throw new TypeError('[validation] defineValidator() requires a validate(value, ctx) function.')

  return {
    __isStacksValidator: true,
    ...(definition as Omit<StacksValidator<unknown, boolean>, '__isStacksValidator'>),
  }
}

/**
 * Define an alias map in `app/Validators.ts` (matching `defineMiddleware` in
 * `app/Middleware.ts`). Each value names a validator module under
 * `app/Validators/` or `storage/framework/defaults/app/Validators/`.
 */
export function defineValidators<const T extends Record<string, ValidatorClassName>>(aliases: T): T {
  return aliases
}

/** Runtime type guard for values created by `defineValidator()`. */
export function isCustomValidator(value: unknown): value is StacksValidator<unknown, boolean> {
  return Boolean(
    value
    && typeof value === 'object'
    && (value as { __isStacksValidator?: unknown }).__isStacksValidator === true
    && typeof (value as { validate?: unknown }).validate === 'function',
  )
}

export interface ResolvedSyncValidationRule {
  validate: (value: unknown) => unknown
  isRequired?: boolean
  name?: string
}

/**
 * Evaluate a custom validator's optional synchronous `rule` (accepting either a
 * prebuilt rule instance or a `(schema) => rule` factory).
 */
export function resolveValidatorSyncRule(validator: StacksValidator<unknown, boolean>): ResolvedSyncValidationRule | undefined {
  if (!validator.rule)
    return undefined

  const resolved = typeof validator.rule === 'function'
    ? (validator.rule as (s: SchemaInstance) => unknown)(schema)
    : validator.rule
  if (resolved && typeof resolved === 'object' && typeof (resolved as { validate?: unknown }).validate === 'function')
    return resolved as ResolvedSyncValidationRule

  return undefined
}

export interface ParsedValidatorStringSpec {
  readonly name: string
  readonly args: readonly string[]
}

/**
 * Parse a string validator reference such as `'UniqueUserEmail'` or
 * `'Unique:publications,slug'` into `{ name, args }`.
 *
 * When `aliases` is supplied and the full string itself is an exact alias key
 * (for example `'auth:unique-email'`), the alias wins before splitting on `:`.
 */
export function parseValidatorSpecString(
  spec: string,
  aliases?: Readonly<Record<string, string>>,
): ParsedValidatorStringSpec {
  const trimmed = spec.trim()
  if (!trimmed)
    throw new Error('[validation] Custom validator reference cannot be empty.')

  if (aliases && Object.hasOwn(aliases, trimmed)) {
    return { name: aliases[trimmed]!, args: [] }
  }

  const colon = trimmed.indexOf(':')

  if (colon === -1) {
    const target = aliases && Object.hasOwn(aliases, trimmed) ? aliases[trimmed]! : trimmed
    return { name: target, args: [] }
  }

  const rawName = trimmed.slice(0, colon).trim()
  const rawArgs = trimmed.slice(colon + 1)
  const args = rawArgs.length > 0
    ? rawArgs.split(',').map(part => part.trim())
    : []
  const target = aliases && Object.hasOwn(aliases, rawName) ? aliases[rawName]! : rawName
  return { name: target, args }
}
