import type { Infer, IsRequired } from '@stacksjs/ts-validation'
import type { RequestInstance } from './request'

/**
 * Augmentation target for named custom validators discovered from
 * `app/Validators/`, `storage/framework/defaults/app/Validators/`,
 * `app/Validators.ts`, and `storage/framework/defaults/app/Validators.ts`.
 *
 * Augmented by `storage/framework/types/registries.d.ts` via
 * `storage/framework/auto-imports/validators.ts`. When empty (before
 * `buddy generate` runs or inside isolated package builds), validator name
 * types gracefully fall back to `string`.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface StacksValidatorTypeRegistry {}

/**
 * Context passed to a custom validator's `validate()` and `transform()` hooks.
 */
export interface CustomValidatorContext {
  /** Request or payload field name currently being validated. */
  field: string
  /** Merged input record for cross-field checks. */
  data: Record<string, unknown>
  /**
   * HTTP request when invoked via the router (`request?.user`, `request?.params`, etc.).
   * Omitted (`undefined`) for non-HTTP / event-invoked actions (`invocation: 'event'`).
   */
  request?: RequestInstance
  /** Positional arguments parsed from parameterized specs (`'Unique:posts,slug'` or `['Unique', 'posts', 'slug']`). */
  args: readonly string[]
}

/**
 * Return contract of a custom validator's `validate()` function:
 * - `true` or `undefined` (`void`): valid
 * - `false`: invalid (uses fallback message)
 * - `string` or `readonly string[]`: invalid with the given error message(s)
 */
export type CustomValidatorOutcome = boolean | void | string | readonly string[]

/**
 * Runtime and compile-time contract produced by `defineValidator()`.
 */
export interface StacksValidator<TValue = unknown, TRequired extends boolean = boolean> {
  readonly __isStacksValidator: true
  readonly __valueType?: TValue
  readonly __isRequired?: TRequired
  readonly name?: string
  /** Optional synchronous schema rule (or factory `(schema) => rule`) run before `validate()`. */
  readonly rule?: unknown
  /** Optional explicit normalization hook run before `validate()`, whose output replaces the validated field value. */
  transform?(value: TValue, ctx: CustomValidatorContext): TValue | Promise<TValue>
  /** Check-only sync or async validator. */
  validate(value: TValue, ctx: CustomValidatorContext): CustomValidatorOutcome | Promise<CustomValidatorOutcome>
  /** When true, `validate()` runs even if the field is `undefined` / omitted (default: false). */
  readonly runWhenEmpty?: boolean
  /** Marks a validator as accepting positional arguments in tuple form (`['Unique', 'posts', 'slug']`). */
  readonly parameterized?: boolean
  /** Fallback error message when `validate()` returns `false`. */
  readonly message?: string
  /** Optional OpenAPI description fallback for fields using this validator. */
  readonly description?: string
  /** Optional OpenAPI example fallback for fields using this validator. */
  readonly example?: unknown
}

export type RegisteredValidatorMap = StacksValidatorTypeRegistry extends { validators: infer M extends Record<string, unknown> }
  ? M
  : Record<never, never>

export type ValidatorName = keyof RegisteredValidatorMap extends never
  ? string
  : keyof RegisteredValidatorMap & string

export type ValidatorClassName = StacksValidatorTypeRegistry extends { classes: infer C extends string }
  ? C
  : string

export type ValidatorStringRef = keyof RegisteredValidatorMap extends never
  ? string
  : ValidatorName | `${ValidatorName}:${string}`

export type ValidatorTupleRef = readonly [ValidatorName, string, ...string[]]

export type ActionValidatorItem = ValidatorStringRef | StacksValidator<unknown, boolean>

export type ActionValidatorRef = ActionValidatorItem | ValidatorTupleRef

export interface ActionValidationRuleObject {
  rule?: { validate: (value: never) => unknown } | ActionValidatorRef | readonly ActionValidatorRef[]
  validator?: ActionValidatorRef
  validators?: readonly ActionValidatorRef[]
  message?: string | Record<string, string>
  /**
   * What the field means, for the generated OpenAPI document: the query
   * parameter's or body property's `description`. The rule says what is
   * accepted; this says what it is for.
   */
  description?: string
  /** A value to show beside the field in the generated OpenAPI document. */
  example?: unknown
}

export type ActionValidationField =
  | ActionValidationRuleObject
  | ActionValidatorRef
  | readonly ActionValidatorRef[]

/** Extract the base validator name before `:` (`'Unique:posts,slug'` -> `'Unique'`). */
export type BaseValidatorName<S extends string> = S extends `${infer Name}:${string}` ? Name : S

type LookupRegisteredValidator<S extends string> =
  S extends keyof RegisteredValidatorMap
    ? RegisteredValidatorMap[S]
    : BaseValidatorName<S> extends keyof RegisteredValidatorMap
      ? RegisteredValidatorMap[BaseValidatorName<S>]
      : never

/** Extract the inferred value type from a `StacksValidator` or registered validator reference. */
export type InferCustomValidatorValue<V> =
  V extends StacksValidator<infer TValue, boolean>
    ? TValue
    : V extends string
      ? LookupRegisteredValidator<V> extends StacksValidator<infer TValue, boolean>
        ? TValue
        : unknown
      : V extends readonly []
        ? unknown
        : V extends readonly [infer First, ...unknown[]]
          ? InferCustomValidatorValue<First>
          : V extends readonly (infer Item)[]
            ? InferCustomValidatorValue<Item>
            : unknown

/** Determine whether a `StacksValidator` or registered validator reference requires the field to be present. */
export type IsCustomValidatorRequired<V> =
  V extends StacksValidator<unknown, infer TRequired>
    ? (boolean extends TRequired ? false : TRequired)
    : V extends string
      ? LookupRegisteredValidator<V> extends StacksValidator<unknown, infer TRequired>
        ? (boolean extends TRequired ? false : TRequired)
        : false
      : V extends readonly []
        ? false
        : V extends readonly [infer First, ...infer Rest]
          ? IsCustomValidatorRequired<First> extends true
            ? true
            : IsCustomValidatorRequired<Rest>
          : V extends readonly (infer Item)[]
            ? true extends IsCustomValidatorRequired<Item>
              ? true
              : false
            : false

type IsCustomValidatorRefType<R> =
  R extends StacksValidator<unknown, boolean> | string | readonly unknown[] ? true : false

/** Infer the TypeScript value type of one `ActionValidations` field entry. */
export type InferValidationEntryValue<E> =
  E extends { rule: infer R }
    ? [R] extends [undefined]
        ? E extends { validator: infer V }
          ? InferCustomValidatorValue<V>
          : E extends { validators: infer Vs }
            ? InferCustomValidatorValue<Vs>
            : unknown
        : IsCustomValidatorRefType<R> extends true
          ? InferCustomValidatorValue<R>
          : Infer<R>
    : E extends { validator: infer V }
      ? InferCustomValidatorValue<V>
      : E extends { validators: infer Vs }
        ? InferCustomValidatorValue<Vs>
        : InferCustomValidatorValue<E>

/** Determine whether one `ActionValidations` field entry requires the field to be present. */
export type IsValidationEntryRequired<E> =
  E extends { rule: infer R }
    ? [R] extends [undefined]
        ? E extends { validator: infer V }
          ? IsCustomValidatorRequired<V>
          : E extends { validators: infer Vs }
            ? IsCustomValidatorRequired<Vs>
            : false
        : IsCustomValidatorRefType<R> extends true
          ? IsCustomValidatorRequired<R>
          : IsRequired<R>
    : E extends { validator: infer V }
      ? IsCustomValidatorRequired<V>
      : E extends { validators: infer Vs }
        ? IsCustomValidatorRequired<Vs>
        : IsCustomValidatorRequired<E>
