/**
 * Laravel-parity `FormRequest` base class and `ValidatedInput` (`safe()`) helper.
 *
 * Lifecycle on `await request.validate()`:
 * 1. Gather input from request/data
 * 2. `authorize()` -> throws 403 `HttpError` if false
 * 3. `prepareForValidation()` -> normalize/merge input before rules run
 * 4. `rules()` + `messages()` + `attributes()` -> validates sync, conditional,
 *    wildcard, DB, Password, and File async rules under `this.errorBag`
 * 5. `after()` hooks -> post-validation cross-checks that can add errors
 * 6. `passedValidation()` -> post-success hook
 * 7. `validated()` & `safe()` -> typed access to validated fields
 */

import { HttpError } from '@stacksjs/error-handling/http-error'
import type { FieldMessages } from './messages'
import { reportedValue } from './messages'
import type { InferValidationRules, RequestLike, ValidateOptions, ValidationRules } from './request-validator'
import { gatherRequestInput, validate } from './request-validator'
import { beginValidation, getErrors, reportError } from './reporter'

/**
 * Infer the validated payload of a `FormRequest` subclass: uses its explicit
 * `TValidated` type argument if provided, otherwise infers it statically from
 * its `rules()` return type.
 */
export interface FormRequestLike {
  rules: () => ValidationRules | Promise<ValidationRules>
  validate: (request?: RequestLike | Record<string, unknown>, options?: Omit<ValidateOptions, 'errorBag'>) => Promise<unknown>
}

export type InferFormRequestValidated<TReq extends FormRequestLike> =
  TReq extends FormRequest<infer TVal>
    ? string extends keyof TVal
      ? Awaited<ReturnType<TReq['rules']>> extends ValidationRules
        ? InferValidationRules<Awaited<ReturnType<TReq['rules']>>>
        : TVal
      : TVal
    : Record<string, unknown>

export interface FormRequestAfterContext<TData extends Record<string, unknown> = Record<string, unknown>> {
  readonly data: TData
  readonly input: Record<string, unknown>
  readonly errors: Record<string, string[]>
  // eslint-disable-next-line ts/no-empty-object-type -- `(string & {})` preserves validated field autocomplete
  addError: (field: (keyof TData & string) | (string & {}), message: string) => void
  hasErrors: () => boolean
}

export type FormRequestAfterHook<TData extends Record<string, unknown> = Record<string, unknown>> = (
  context: FormRequestAfterContext<TData>,
) => void | Promise<void>

/**
 * Safe wrapper returned by `formRequest.safe()`.
 */
export class ValidatedInput<T extends Record<string, unknown> = Record<string, unknown>> {
  private readonly data: T

  constructor(data: T) {
    this.data = { ...data }
  }

  all(): T {
    return { ...this.data }
  }

  only<K extends keyof T>(keys: readonly K[]): Pick<T, K> {
    const out = {} as Pick<T, K>

    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(this.data, key))
        out[key] = this.data[key]
    }

    return out
  }

  except<K extends keyof T>(keys: readonly K[]): Omit<T, K> {
    const omit = new Set<PropertyKey>(keys)
    const out: Record<string, unknown> = {}

    for (const [k, v] of Object.entries(this.data)) {
      if (!omit.has(k))
        out[k] = v
    }

    return out as Omit<T, K>
  }

  merge<TExtra extends Record<string, unknown>>(extra: TExtra): ValidatedInput<T & TExtra> {
    return new ValidatedInput({ ...this.data, ...extra })
  }

  // eslint-disable-next-line ts/ban-types -- `(string & {})` preserves key autocomplete
  has(key: (keyof T & string) | (string & {})): boolean {
    return Object.prototype.hasOwnProperty.call(this.data, key)
  }

  get<K extends keyof T>(key: K): T[K]
  get<K extends keyof T, D>(key: K, defaultValue: D): Exclude<T[K], undefined> | D
  get<V = unknown>(key: string, defaultValue?: V): V
  get(key: string, defaultValue?: unknown): unknown {
    return Object.prototype.hasOwnProperty.call(this.data, key) && this.data[key] !== undefined
      ? this.data[key]
      : defaultValue
  }

  keys(): Array<keyof T> {
    return Object.keys(this.data) as Array<keyof T>
  }

  toJSON(): T {
    return this.all()
  }
}

function mergeCustomMessages(
  rules: ValidationRules,
  customMessages: Record<string, FieldMessages | string>,
): ValidationRules {
  if (!customMessages || Object.keys(customMessages).length === 0)
    return rules

  const grouped: Record<string, Record<string, string>> = Object.create(null)

  for (const [key, value] of Object.entries(customMessages)) {
    if (typeof value === 'string') {
      // Support Laravel `'field.rule': 'message'` dot syntax
      const lastDot = key.lastIndexOf('.')

      if (lastDot > 0 && !Object.hasOwn(rules, key)) {
        const field = key.slice(0, lastDot)
        const ruleName = key.slice(lastDot + 1)
        grouped[field] = { ...(grouped[field] ?? {}), [ruleName]: value }
      }
      else {
        grouped[key] = { ...(grouped[key] ?? {}), '*': value }
      }
    }
    else if (value && typeof value === 'object') {
      grouped[key] = { ...(grouped[key] ?? {}), ...value }
    }
  }

  const out: ValidationRules = {}

  for (const [field, def] of Object.entries(rules)) {
    const extra = grouped[field]

    if (!extra) {
      out[field] = def
      continue
    }

    if (!Array.isArray(def) && 'rule' in def) {
      out[field] = {
        rule: def.rule,
        message: typeof def.message === 'string'
          ? { '*': def.message, ...extra }
          : { ...(def.message ?? {}), ...extra },
      }
    }
    else {
      out[field] = { rule: def, message: extra }
    }
  }

  return out
}

export abstract class FormRequest<TValidated extends Record<string, unknown> = Record<string, unknown>> {
  /** Named error bag used when reporting validation failures. */
  public errorBag: string = 'default'

  protected rawRequest?: RequestLike | Record<string, unknown>
  protected inputData: Record<string, unknown> = {}
  protected validatedData: TValidated | null = null

  constructor(request?: RequestLike | Record<string, unknown>) {
    this.rawRequest = request
  }

  /**
   * Static shorthand to instantiate and validate a `FormRequest` in one call.
   */
  static async validate<
    TReq extends FormRequestLike,
  >(
    this: new (request?: RequestLike | Record<string, unknown>) => TReq,
    request: RequestLike | Record<string, unknown>,
    options?: Omit<ValidateOptions, 'errorBag'>,
  ): Promise<InferFormRequestValidated<TReq>> {
    const instance = new this(request)
    return await instance.validate(request, options) as InferFormRequestValidated<TReq>
  }

  /**
   * Determine if the caller is authorized to make this request.
   * Return `false` to fail with a 403 `HttpError`.
   */
  authorize(): boolean | Promise<boolean> {
    return true
  }

  /**
   * Handle a failed authorization attempt (throws 403 by default).
   */
  protected failedAuthorization(): never {
    throw new HttpError(403, 'This action is unauthorized.')
  }

  /**
   * Prepare or normalize input data before validation rules execute.
   */
  prepareForValidation(): void | Promise<void> {}

  /**
   * Validation rules for this form request.
   */
  abstract rules(): ValidationRules | Promise<ValidationRules>

  /**
   * Custom validation error messages (supports both `{ email: { required: '...' } }`
   * and Laravel dot notation `{ 'email.required': '...' }`).
   */
  messages(): Record<string, FieldMessages | string> {
    return {}
  }

  /**
   * Human-readable attribute labels for error messages (e.g. `{ email: 'email address' }`).
   */
  attributes(): Record<string, string> {
    return {}
  }

  /**
   * Post-validation hooks executed after standard rules pass.
   * Hooks can call `ctx.addError(field, message)` to record additional failures.
   */
  after(): Array<FormRequestAfterHook<TValidated>> {
    return []
  }

  /**
   * Hook executed after validation and `after()` hooks succeed.
   */
  passedValidation(): void | Promise<void> {}

  // --- Input helpers (usable inside prepareForValidation / authorize / rules) ---

  all(): Record<string, unknown> {
    return { ...this.inputData }
  }

  get<K extends keyof TValidated & string>(key: K): TValidated[K] | undefined
  get<K extends keyof TValidated & string, D>(key: K, defaultValue: D): Exclude<TValidated[K], undefined> | D
  get<V = unknown>(key: string, defaultValue?: V): V
  get(key: string, defaultValue?: unknown): unknown {
    return Object.prototype.hasOwnProperty.call(this.inputData, key) && this.inputData[key] !== undefined
      ? this.inputData[key]
      : defaultValue
  }

  // eslint-disable-next-line ts/no-empty-object-type -- `(string & {})` preserves field autocomplete while staying open
  has(key: (keyof TValidated & string) | (string & {})): boolean {
    return Object.prototype.hasOwnProperty.call(this.inputData, key)
  }

  merge(data: Partial<TValidated> & Record<string, unknown>): this {
    this.inputData = { ...this.inputData, ...data }
    return this
  }

  replace(data: Record<string, unknown>): this {
    this.inputData = { ...data }
    return this
  }

  // eslint-disable-next-line ts/no-empty-object-type -- `(string & {})` preserves field autocomplete while staying open
  only<const K extends (keyof TValidated & string) | (string & {})>(...keys: K[]): Partial<Record<K, unknown>> {
    const out: Record<string, unknown> = {}

    for (const k of keys) {
      if (Object.prototype.hasOwnProperty.call(this.inputData, k))
        out[k] = this.inputData[k]
    }

    return out as Partial<Record<K, unknown>>
  }

  // eslint-disable-next-line ts/no-empty-object-type -- `(string & {})` preserves field autocomplete while staying open
  except(...keys: Array<(keyof TValidated & string) | (string & {})>): Record<string, unknown> {
    const omit = new Set<string>(keys)
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(this.inputData)) {
      if (!omit.has(k))
        out[k] = v
    }
    return out
  }

  /**
   * Execute the full `FormRequest` lifecycle and return the validated payload.
   */
  async validate(
    request?: RequestLike | Record<string, unknown>,
    options: Omit<ValidateOptions, 'errorBag'> = {},
  ): Promise<TValidated> {
    beginValidation(this.errorBag)
    this.validatedData = null
    const source = request ?? this.rawRequest

    if (source !== undefined) {
      this.rawRequest = source
      this.inputData = { ...(await gatherRequestInput(source, options)) }
    }

    const authorized = await this.authorize()
    if (!authorized)
      this.failedAuthorization()

    await this.prepareForValidation()

    const rawRules = await this.rules()
    const mergedRules = mergeCustomMessages(rawRules, this.messages())
    const validatedPayload = await validate<TValidated>(this.inputData, mergedRules, {
      ...options,
      source: 'data',
      errorBag: this.errorBag,
      attributes: this.attributes(),
    })

    const afterHooks = this.after()

    if (afterHooks.length > 0) {
      const extraErrors: Record<string, string[]> = Object.create(null)
      const ctx: FormRequestAfterContext<TValidated> = {
        data: validatedPayload,
        input: this.all(),
        errors: extraErrors,
        addError(field: string, message: string) {
          extraErrors[field] = [...(extraErrors[field] ?? []), message]
        },
        hasErrors() {
          return Object.keys(extraErrors).length > 0
        },
      }

      for (const hook of afterHooks)
        await hook(ctx)

      if (ctx.hasErrors()) {
        const existing = getErrors(this.errorBag)
        const appended = Object.entries(extraErrors).flatMap(([field, list]) =>
          list.map(message => ({
            field,
            message,
            value: reportedValue(this.inputData, field),
          })),
        )
        reportError([...existing, ...appended], this.errorBag)
        const detail: Record<string, unknown> = this.errorBag !== 'default'
          ? { errors: extraErrors, errorBag: this.errorBag }
          : { errors: extraErrors }
        throw new HttpError(422, 'Validation failed', detail)
      }
    }

    this.validatedData = validatedPayload

    try {
      await this.passedValidation()
      return this.validatedData
    }
    catch (error) {
      this.validatedData = null
      throw error
    }
  }

  /**
   * Retrieve all validated data, or a single validated key (with optional default).
   */
  validated(): TValidated
  validated<K extends keyof TValidated>(key: K): TValidated[K]
  validated<K extends keyof TValidated, D>(key: K, defaultValue: D): Exclude<TValidated[K], undefined> | D
  validated(key?: string, defaultValue?: unknown): unknown {
    if (this.validatedData === null)
      throw new Error('FormRequest has not been validated yet. Call await request.validate() first.')
    if (key === undefined)
      return { ...this.validatedData }

    return Object.prototype.hasOwnProperty.call(this.validatedData, key) && this.validatedData[key] !== undefined
      ? this.validatedData[key]
      : defaultValue
  }

  /**
   * Return a `ValidatedInput` wrapper for fluent `.only()`, `.except()`, `.merge()` access.
   */
  safe(): ValidatedInput<TValidated> {
    if (this.validatedData === null)
      throw new Error('FormRequest has not been validated yet. Call await request.validate() first.')

    return new ValidatedInput(this.validatedData)
  }
}

// eslint-disable-next-line ts/no-empty-object-type -- `(string & {})` keeps rule-key autocomplete open for dot-syntax keys
type FormRequestRuleKey<TRules extends ValidationRules> = (keyof TRules & string) | (string & {})

export interface DefineFormRequestOptions<TRules extends ValidationRules> {
  rules: TRules | ((request: FormRequest<InferValidationRules<TRules>>) => TRules | Promise<TRules>)
  authorize?: (request: FormRequest<InferValidationRules<TRules>>) => boolean | Promise<boolean>
  messages?:
    | Partial<Record<FormRequestRuleKey<TRules>, FieldMessages | string>>
    | ((request: FormRequest<InferValidationRules<TRules>>) => Partial<Record<FormRequestRuleKey<TRules>, FieldMessages | string>>)
  attributes?:
    | Partial<Record<FormRequestRuleKey<TRules>, string>>
    | ((request: FormRequest<InferValidationRules<TRules>>) => Partial<Record<FormRequestRuleKey<TRules>, string>>)
  prepareForValidation?: (request: FormRequest<InferValidationRules<TRules>>) => void | Promise<void>
  after?: Array<FormRequestAfterHook<InferValidationRules<TRules>>>
  passedValidation?: (request: FormRequest<InferValidationRules<TRules>>) => void | Promise<void>
  errorBag?: string
}

export interface FormRequestConstructor<TValidated extends Record<string, unknown>> {
  new (request?: RequestLike | Record<string, unknown>): FormRequest<TValidated>
  validate: (request: RequestLike | Record<string, unknown>, options?: Omit<ValidateOptions, 'errorBag'>) => Promise<TValidated>
}

/**
 * Define a typed `FormRequest` class whose validated output is inferred
 * statically from its `rules` definition without duplicating an interface.
 */
export function defineFormRequest<const TRules extends ValidationRules>(
  options: DefineFormRequestOptions<TRules>,
): FormRequestConstructor<InferValidationRules<TRules>> {
  return class DefinedFormRequest extends FormRequest<InferValidationRules<TRules>> {
    constructor(request?: RequestLike | Record<string, unknown>) {
      super(request)
      if (options.errorBag)
        this.errorBag = options.errorBag
    }

    override authorize(): boolean | Promise<boolean> {
      return options.authorize ? options.authorize(this) : true
    }

    override prepareForValidation(): void | Promise<void> {
      return options.prepareForValidation?.(this)
    }

    override rules(): TRules | Promise<TRules> {
      return typeof options.rules === 'function' ? options.rules(this) : options.rules
    }

    override messages(): Record<string, FieldMessages | string> {
      if (!options.messages)
        return {}

      return (typeof options.messages === 'function' ? options.messages(this) : options.messages) as Record<string, FieldMessages | string>
    }

    override attributes(): Record<string, string> {
      if (!options.attributes)
        return {}

      return (typeof options.attributes === 'function' ? options.attributes(this) : options.attributes) as Record<string, string>
    }

    override after(): Array<FormRequestAfterHook<InferValidationRules<TRules>>> {
      return options.after ?? []
    }

    override passedValidation(): void | Promise<void> {
      return options.passedValidation?.(this)
    }
  } as unknown as FormRequestConstructor<InferValidationRules<TRules>>
}
