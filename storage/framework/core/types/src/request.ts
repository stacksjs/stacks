import type { ActionValidationField, InferValidationEntryValue, IsValidationEntryRequired } from './validators'
import type { AccessToken, AuthToken } from './oauth'
import type { MalwareDriverName, MalwareScanResult } from './malware'
import type { BoundModelRegistry, ModelFieldsRegistry, RequestGateRegistry } from './index'

export interface UploadedFileStoreOptions {
  scan?: boolean | {
    driver?: MalwareDriverName
    timeoutMs?: number
    quarantine?: boolean
  }
}

/** Structural contract matching `@stacksjs/storage`'s `UploadedFile` without dragging storage into `@stacksjs/types`. */
export interface UploadedFile {
  readonly name: string
  readonly extension: string
  readonly mimeType: string
  readonly size: number
  readonly file: File
  hashName: (extension?: string) => string
  arrayBuffer: () => Promise<ArrayBuffer>
  bytes: () => Promise<Uint8Array>
  text: () => Promise<string>
  scan: () => Promise<MalwareScanResult>
  isValid: () => boolean
  store: (path?: string, disk?: string, options?: UploadedFileStoreOptions) => Promise<string>
  storeAs: (path: string, name: string, disk?: string, options?: UploadedFileStoreOptions) => Promise<string>
  storePublicly: (path?: string, options?: UploadedFileStoreOptions) => Promise<string>
  storePubliclyAs: (path: string, name: string, options?: UploadedFileStoreOptions) => Promise<string>
  move: (path: string, disk?: string, options?: UploadedFileStoreOptions) => Promise<string>
  getClientOriginalName: () => string
  getClientOriginalExtension: () => string
  getClientMimeType: () => string
  getSize: () => string
  isOneOf: (mimeTypes: string[]) => boolean
  isImage: () => boolean
  isVideo: () => boolean
  isAudio: () => boolean
  isPdf: () => boolean
}

/**
 * The row `request.user()` resolves to.
 *
 * Declared here rather than derived from `@stacksjs/orm`'s `User`, which is
 * what this used to be. That single line put the ORM underneath everything
 * that needs a type: `@stacksjs/logging` depends on this package, so logging
 * transitively depended on the ORM, and the ORM depends on the router, which
 * depends on this package again. A types package sits at the bottom of a
 * stack or it drags whatever it imports down there with it.
 *
 * The index signature is `unknown`, not `any`. It was `any`, on the reasoning
 * that the old type was intersected with `Record<string, any>` anyway, so
 * "every property access resolved through the index signature regardless".
 * That was the problem, not the excuse. Every field and every method was
 * accepted unchecked, so apps wrote `(user as any).name` and never learned
 * whether `name` existed, and the framework's own payment actions called
 * `user.asStripeUser()`, `user.paymentIntent()` and five other methods no
 * user has ever had - each one a `TypeError: ... is not a function` at
 * runtime that the compiler waved through. With `unknown`, reading a field this interface does
 * not declare still compiles, but using it means saying what it is.
 *
 * An application rarely has to: `storage/framework/types/authenticated-user.d.ts`
 * augments this interface with the columns of the app's own User model (and
 * its billable methods, when it declares the trait), derived from the model
 * so there is nothing to keep in step. It is an interface so anything else
 * can be declared the same way:
 *
 * ```ts
 * declare module '@stacksjs/types' {
 *   interface AuthenticatedUser {
 *     team_id: number
 *   }
 * }
 * ```
 */
export interface AuthenticatedUser {
  /**
   * Present on every authenticated user, whichever model backs it.
   *
   * A number or a string, because both are what arrives. A BIGINT key comes
   * back from Postgres as a string (`"1"`), since it can exceed what a number
   * holds exactly, and a custom user provider may issue string ids outright.
   * Declaring `number` alone promised arithmetic and `===` comparisons that
   * are wrong on those databases; `Number(user.id)` says which one you mean.
   */
  id: number | string
  email: string
  email_verified_at?: string | Date | null
  [key: string]: unknown
}

type UserJsonResponse = AuthenticatedUser

interface RequestData {
  [key: string]: unknown
}

/**
 * Cookie-access helper exposed via `request.cookies` on
 * {@link RequestInstance}. Mirrors bun-router's `CookieAccessor` —
 * duplicated locally so this package doesn't have to depend on bun-router
 * for a single type.
 *
 * "Keep the surface in sync" used to be the whole instruction here, and it
 * drifted the moment bun-router's accessor grew: the runtime object is
 * callable and carries its entries directly, and this said it was four
 * methods. A comment cannot notice that. `cookie-accessor-parity.test-d.ts`
 * in `@stacksjs/router` — a package that already depends on bun-router — now
 * asserts the two are mutually assignable, so drift is a build failure
 * instead of a note.
 */
export interface RequestCookies {
  /** The whole parsed cookie map: `request.cookies()`. */
  (): Record<string, string>
  /** Direct access by name: `request.cookies.session`. */
  [name: string]: unknown
  get: (name: string) => string | undefined
  set: (name: string, value: string, options?: {
    path?: string
    domain?: string
    secure?: boolean
    httpOnly?: boolean
    sameSite?: 'strict' | 'lax' | 'none'
    maxAge?: number
    expires?: Date
  }) => void
  delete: (name: string, options?: { path?: string, domain?: string }) => void
  getAll: () => Record<string, string>
}

/**
 * Template-literal helper that extracts named route params from a
 * path string (stacksjs/stacks#1851 Phase 2a). Supports both Stacks's
 * brace-style (`/users/{id}`) and Express-style (`/users/:id`) so a
 * project using either gets typed `params` out of the box.
 *
 * @example
 *   ExtractParams<'/api/judges/{id}/follow'>  // { id: string }
 *   ExtractParams<'/api/orders/:orderId/items/:itemId'>  // { orderId: string, itemId: string }
 *   ExtractParams<'/api/health'>  // Record<string, never>
 */
// Step 1: pull the next param name out of either `{name}` or `:name`,
// recurse on the rest, and union the keys.
type ParseBraceParamEntry<Param extends string> =
  Param extends `${infer Name}?:${string}`
    ? { [K in Name]?: string }
    : Param extends `${infer Name}:${string}`
      ? { [K in Name]: string }
      : Param extends `${infer Name}?`
        ? { [K in Name]?: string }
        : { [K in Param]: string }

type KeyHead<S extends string> =
  S extends `${infer H}/${string}` ? H :
    S extends `${infer H}?${string}` ? H :
      S extends `${infer H}.${string}` ? H :
        S

type ExtractParamsRaw<S extends string> =
  S extends `${infer Before}{${infer Param}}*${infer Rest}`
    ? ExtractParamsRaw<Before> & ParseBraceParamEntry<Param> & ExtractParamsRaw<Rest>
    : S extends `${infer Before}{${infer Param}}${infer Rest}`
      ? ExtractParamsRaw<Before> & ParseBraceParamEntry<Param> & ExtractParamsRaw<Rest>
      : S extends `${string}/:${infer Key}/${infer Rest}`
        ? (Key extends `${infer Inner}?` ? { [K in Inner]?: string } : { [K in KeyHead<Key>]: string }) & ExtractParamsRaw<`/${Rest}`>
        : S extends `${string}/:${infer Key}`
          ? (Key extends `${infer Inner}?` ? { [K in Inner]?: string } : { [K in KeyHead<Key>]: string })
          : S extends `${string}*${string}`
            ? { wildcard: string }
            : unknown

type SimplifyParams<T> = { [K in keyof T]: T[K] }

export type ExtractParams<S extends string> =
  [keyof ExtractParamsRaw<S>] extends [never]
    ? Record<string, never>
    : ExtractParamsRaw<S> extends Record<string, string | undefined>
      ? SimplifyParams<ExtractParamsRaw<S>>
      : Record<string, string | undefined>

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS' | 'CONNECT' | 'TRACE'

/**
 * Collection interface for array data (Laravel-style)
 */
export interface Collection<T> {
  items: T[]
  count: () => number
  first: () => T | undefined
  last: () => T | undefined
  map: <U>(fn: (item: T, index: number) => U) => Collection<U>
  filter: (fn: (item: T, index: number) => boolean) => Collection<T>
  find: (fn: (item: T, index: number) => boolean) => T | undefined
  reduce: <U>(fn: (acc: U, item: T, index: number) => U, initial: U) => U
  forEach: (fn: (item: T, index: number) => void) => void
  toArray: () => T[]
  isEmpty: () => boolean
  isNotEmpty: () => boolean
  pluck: <K extends keyof T>(key: K) => Collection<T[K]>
  unique: () => Collection<T>
  sortBy: <K extends keyof T>(key: K, direction?: 'asc' | 'desc') => Collection<T>
  groupBy: <K extends keyof T>(key: K) => Map<T[K], Collection<T>>
  chunk: (size: number) => Collection<Collection<T>>
  take: (count: number) => Collection<T>
  skip: (count: number) => Collection<T>
  reverse: () => Collection<T>
  sum: (key?: keyof T) => number
  avg: (key?: keyof T) => number
  min: (key?: keyof T) => T | undefined
  max: (key?: keyof T) => T | undefined
}

export type KnownRequestHeader =
  | 'accept'
  | 'accept-encoding'
  | 'accept-language'
  | 'authorization'
  | 'cache-control'
  | 'content-length'
  | 'content-type'
  | 'cookie'
  | 'dnt'
  | 'forwarded'
  | 'host'
  | 'idempotency-key'
  | 'if-match'
  | 'if-modified-since'
  | 'if-none-match'
  | 'origin'
  | 'range'
  | 'referer'
  | 'sec-fetch-mode'
  | 'sec-fetch-site'
  | 'user-agent'
  | 'x-api-key'
  | 'x-csrf-token'
  | 'x-forwarded-for'
  | 'x-forwarded-host'
  | 'x-forwarded-proto'
  | 'x-inertia'
  | 'x-real-ip'
  | 'x-request-id'
  | 'x-requested-with'
  | 'x-xsrf-token'

/**
 * Safe validated data wrapper (Laravel-style)
 */
export interface SafeData<T extends object = Record<string, unknown>> {
  only<K extends keyof T>(keys: readonly K[]): Pick<T, K>
  except<K extends keyof T>(keys: readonly K[]): Omit<T, K>
  merge<U extends Record<string, unknown>>(data: U): T & U
  all(): T
  has(key: keyof T): boolean
  get<K extends keyof T>(key: K): T[K]
  get<K extends keyof T>(key: K, defaultValue: NonNullable<T[K]>): NonNullable<T[K]>
}

/**
 * RequestInstance - Generic, model-aware request interface with Laravel-style methods.
 *
 * When used bare (`RequestInstance`), all methods accept any string keys (backward compatible).
 * When parameterized with model fields (`RequestInstance<{ title: string, views: number }>`),
 * all input methods narrow to those fields with full autocomplete and type inference.
 *
 * The global type alias connects this to models:
 *   `RequestInstance<typeof Post>` → narrows to Post's fields automatically.
 *
 * @example
 * // Untyped (accepts any key)
 * function handle(request: RequestInstance) {
 *   request.get('anything') // returns any
 * }
 *
 * @example
 * // Model-aware (narrows to Post's fields)
 * function handle(request: RequestInstance<typeof Post>) {
 *   request.get('title')   // autocompletes, returns string
 *   request.get('views')   // autocompletes, returns number
 *   request.get('invalid') // TS error!
 *   const data = await request.validate() // returns typed Post fields
 * }
 */
/**
 * Public alias for `RequestInstance<TFields>`. Use this in actions when
 * you want to type the `request` argument explicitly (e.g. without
 * pulling in a model object).
 *
 * @example
 * ```ts
 * import { Action } from '@stacksjs/actions'
 * import type { ActionRequest } from '@stacksjs/types'
 *
 * type CreatePostInput = { title: string; body: string }
 *
 * export default new Action({
 *   name: 'CreatePost',
 *   handle(request: ActionRequest<CreatePostInput>) {
 *     const { title, body } = request.only(['title', 'body'])
 *     // ^ inferred as { title: string; body: string }
 *   },
 * })
 * ```
 */
type SnakeToCamelKey<S extends string> = S extends `${infer Head}_${infer Tail}`
  ? `${Head}${Capitalize<SnakeToCamelKey<Tail>>}`
  : S

type WithCamelFieldAliases<TRow extends Record<string, unknown>> = TRow & {
  [K in keyof TRow & string as SnakeToCamelKey<K> extends keyof TRow ? never : SnakeToCamelKey<K>]: TRow[K]
}

type IsAnyRequestField<T> = 0 extends (1 & T) ? true : false

/**
 * Resolve a `RequestInstance<TFields>` type argument to its concrete field map:
 * - `'Post'` (a registered model name in `ModelFieldsRegistry`) -> `Post`'s attributes + camelCase aliases
 * - `typeof Post` (a `defineModel()` static) -> `Post`'s attributes + camelCase aliases
 * - `{ title: string, views: number }` (an explicit interface/object) -> unchanged
 */
export type ResolveRequestFields<TFields> =
  IsAnyRequestField<TFields> extends true
    ? Record<string, unknown>
    : [TFields] extends [never]
        ? Record<string, unknown>
        : [TFields] extends [keyof ModelFieldsRegistry]
            ? ModelFieldsRegistry[TFields]
            : TFields extends { readonly find: (id: never) => infer TResult }
              ? NonNullable<Awaited<TResult>> extends { readonly getAttributes: () => infer TRow extends Record<string, unknown> }
                ? WithCamelFieldAliases<TRow>
                : TFields extends object ? TFields : Record<string, unknown>
              : TFields extends object
                ? TFields
                : Record<string, unknown>

export type ActionRequest<
  TFields extends object | (keyof ModelFieldsRegistry & string) = Record<string, unknown>,
  TParams extends Record<string, string | undefined> = Record<string, string>,
> = RequestInstance<TFields, TParams>

/**
 * Read the body shape declared by an action's `validations:` field as
 * a TypeScript object type (stacksjs/stacks#1851 Phase 2b). Threaded
 * into {@link RequestInstance}'s `TFields` so `request.all()` returns
 * the body shape with the field types {@link Infer}'d from each
 * `schema.X()` rule.
 *
 * @example
 *   const validations = {
 *     email:    { rule: schema.string().email() },
 *     password: { rule: schema.string().min(8) },
 *     remember: { rule: schema.boolean() },
 *   } as const
 *   type Body = InferValidations<typeof validations>
 *   // → { email: string, password: string, remember: boolean }
 */
/**
 * Resolve a computed type to its final shape, for display.
 *
 * A named alias over a generic is shown by TypeScript as the alias: hovering
 * `handle`'s parameter reported
 *
 *   InferValidations<{ id: { rule: WithConditionals<NumberValidatorType> }; … }>
 *
 * which is the machinery, not the answer. It says nothing about what `id`
 * actually is - the reader has to go and resolve it themselves, which is
 * exactly the work the inference was supposed to save. Mapping the type through
 * a fresh object literal forces it to be displayed evaluated, so the same hover
 * reports `{ id: number, name: string }`.
 *
 * Display only: `Resolved<T>` and `T` are the same type.
 */
export type Resolved<T> = T extends infer U ? { [K in keyof U]: U[K] } : never

/**
 * The shape a set of validation rules describes.
 *
 * Optionality comes from the rules themselves: a field whose rule went through
 * `.required()` is a required key, and everything else is optional. Before
 * ts-validation 0.5.6 there was nothing to read - `required()` returned `this`
 * and `isRequired` was a runtime boolean - so every field typed as present,
 * including the ones a handler has to guard. `user.name` was `string` on a
 * payload where it could be absent, which is the type saying something the
 * runtime does not.
 *
 * Written as two mapped types rather than one with an optional modifier,
 * because `?` cannot be applied conditionally per key.
 */
export type InferValidations<V extends object> = Resolved<
  & { [K in keyof V as IsValidationEntryRequired<V[K]> extends true ? K : never]: InferValidationEntryValue<V[K]> }
  & { [K in keyof V as IsValidationEntryRequired<V[K]> extends true ? never : K]?: InferValidationEntryValue<V[K]> }
>

/**
 * What `get()` and `input()` can actually be asked for.
 *
 * They read one merged bag — `getAllInputFor` folds query, then body, then
 * route params, in that order — so a path param is as reachable through
 * `request.get('id')` as a validated body field is. The declarations were keyed
 * on `TFields` alone, which meant `request.params.id` was `string` while
 * `request.get('id')` right beside it was `any`: the same value, typed on one
 * route and not the other.
 *
 * Params override fields where the names collide, because that is the order the
 * runtime merges in.
 */
export type TInput<
  TFields extends object,
  TParams extends Record<string, string | undefined>,
> = string extends keyof TParams
  /*
   * No path was declared, so `TParams` is the wide `Record<string, string>`
   * default and its `keyof` is `string`. Merging that would `Omit` every key
   * from `TFields` and leave the fields typed as strings - so an action with
   * validations but no `path:` would have had its inferred body erased. When
   * nothing is known about the params, the fields are the whole answer.
   */
  ? TFields
  : Omit<TFields, keyof TParams> & TParams

type KnownInputKeys<
  TFields extends object,
  TParams extends Record<string, string | undefined>,
> = string extends keyof TInput<TFields, TParams>
  ? never
  : keyof TInput<TFields, TParams> & string

export type RequestValidationRules = Record<string, ActionValidationField>

type InferInlineRuleValue<R> =
  R extends { test: (value: infer T) => boolean } ? T
    : R extends { validate: (value: infer T) => unknown } ? T
      : unknown

type IsInlineRuleRequired<R> = R extends { readonly __isRequired: true } ? true : false

type InferInlineValidationRules<TRules extends Record<string, { rule: { validate: (value: never) => unknown } }>> = {
  -readonly [K in keyof TRules as IsInlineRuleRequired<TRules[K]['rule']> extends true ? K : never]: InferInlineRuleValue<TRules[K]['rule']>
} & {
  -readonly [K in keyof TRules as IsInlineRuleRequired<TRules[K]['rule']> extends true ? never : K]?: InferInlineRuleValue<TRules[K]['rule']>
}

export interface RequestInstance<
  TFields extends object | (keyof ModelFieldsRegistry & string) = Record<string, unknown>,
  TParams extends Record<string, string | undefined> = Record<string, string>,
> {
  // ==========================================================================
  // Native Request properties
  // ==========================================================================

  url: string
  method: string
  headers: Headers
  /** The native request cancellation signal, including client disconnects during streamed responses. */
  readonly signal: AbortSignal

  // Raw data access (always untyped — use get()/input() for typed access)
  query: RequestData
  /**
   * Route parameters from the URL. When the action is bound to a path
   * literal (via {@link ActionOptions.path} or a typed
   * `route.get<TPath>(...)` overload), `TParams` narrows to the
   * extracted keys so `request.params.id` is `string` with no `as any`.
   *
   * For un-narrowed callers (bare `RequestInstance`), this falls
   * back to `Record<string, string>` — the runtime shape is always
   * string-keyed even for "numeric" params, since URL segments are
   * never coerced.
   */
  params: TParams
  jsonBody?: unknown
  formBody?: Record<string, unknown>
  files: Record<string, File | File[]>

  /**
   * The exact unparsed bytes, for a signature check.
   *
   * The router stashes them when it parses a JSON body, because a
   * re-serialised `jsonBody` is not byte-identical and fails every HMAC a
   * webhook sender computed - Stripe, GitHub and Slack all sign the raw text.
   *
   * Present on a request the router parsed a body for; the two accessors an
   * action reaches for when it has to read a body the framework did not parse
   * are here too, since every one of them exists on the underlying request and
   * a caller that needed one had to type the whole request `any` to get at it.
   */
  rawBody?: () => Promise<string> | string
  arrayBuffer?: () => Promise<ArrayBuffer>
  body?: ReadableStream<Uint8Array> | null
  /** The request's URL as the router received it, including the query. */
  getUrl?: () => string
  /**
   * Cookies parsed from the request. The accessor exposes
   * `get`/`set`/`delete`/`getAll` helpers that mirror bun-router's
   * cookie handling. Optional because not every request middleware
   * stack runs the cookie parser.
   */
  cookies?: RequestCookies

  // ==========================================================================
  // Model-aware Input Methods
  //
  // Keys narrow to `keyof ResolveRequestFields<TFields>` when a model type,
  // model name, or validated shape is provided.
  // ==========================================================================

  /**
   * Get input value from any source (query, body, params)
   * @example request.get('title')           // returns string (when model-aware)
   * @example request.get('views', 0)        // returns number with default
   * @example request.get('id')              // path params count too
   */
  get<K extends KnownInputKeys<ResolveRequestFields<TFields>, TParams>>(key: K): TInput<ResolveRequestFields<TFields>, TParams>[K]
  get<K extends KnownInputKeys<ResolveRequestFields<TFields>, TParams>>(key: K, defaultValue: NonNullable<TInput<ResolveRequestFields<TFields>, TParams>[K]>): NonNullable<TInput<ResolveRequestFields<TFields>, TParams>[K]>
  get<K extends KnownInputKeys<ResolveRequestFields<TFields>, TParams>, D>(key: K, defaultValue: D): Exclude<TInput<ResolveRequestFields<TFields>, TParams>[K], undefined> | D
  get<T = unknown>(key: string, defaultValue?: T): T

  /**
   * Alias for get() - Laravel compatibility
   */
  input<K extends KnownInputKeys<ResolveRequestFields<TFields>, TParams>>(key: K): TInput<ResolveRequestFields<TFields>, TParams>[K]
  input<K extends KnownInputKeys<ResolveRequestFields<TFields>, TParams>>(key: K, defaultValue: NonNullable<TInput<ResolveRequestFields<TFields>, TParams>[K]>): NonNullable<TInput<ResolveRequestFields<TFields>, TParams>[K]>
  input<K extends KnownInputKeys<ResolveRequestFields<TFields>, TParams>, D>(key: K, defaultValue: D): Exclude<TInput<ResolveRequestFields<TFields>, TParams>[K], undefined> | D
  input<T = unknown>(key: string, defaultValue?: T): T

  /**
   * Get all input data (typed to model fields when model-aware)
   */
  all: () => ResolveRequestFields<TFields>

  /**
   * Get only specified keys — returns a precisely picked type
   * @example request.only(['title', 'views']) // { title: string, views: number }
   */
  only<K extends keyof ResolveRequestFields<TFields> & string>(keys: readonly K[]): Pick<ResolveRequestFields<TFields>, K>

  /**
   * Get all except specified keys — returns a precisely omitted type
   * @example request.except(['id', 'created_at']) // omits those fields
   */
  except<K extends keyof ResolveRequestFields<TFields> & string>(keys: readonly K[]): Omit<ResolveRequestFields<TFields>, K>

  /**
   * Check if input has a key (or all keys if array) — autocompletes declared fields and params
   * @example request.has('title')
   * @example request.has(['title', 'views'])
   */
  // eslint-disable-next-line ts/ban-types -- `(string & {})` keeps open query keys valid while preserving autocomplete
  has: (key: (keyof TInput<ResolveRequestFields<TFields>, TParams> & string) | (string & {}) | readonly ((keyof TInput<ResolveRequestFields<TFields>, TParams> & string) | (string & {}))[]) => boolean

  /**
   * Check if input has any of the specified keys
   * @example request.hasAny(['title', 'views'])
   */
  // eslint-disable-next-line ts/ban-types -- `(string & {})` keeps open query keys valid while preserving autocomplete
  hasAny: (keys: readonly ((keyof TInput<ResolveRequestFields<TFields>, TParams> & string) | (string & {}))[]) => boolean

  /**
   * Check if input is filled (present and not empty)
   * @example request.filled('title')
   */
  // eslint-disable-next-line ts/ban-types -- `(string & {})` keeps open query keys valid while preserving autocomplete
  filled: (key: (keyof TInput<ResolveRequestFields<TFields>, TParams> & string) | (string & {}) | readonly ((keyof TInput<ResolveRequestFields<TFields>, TParams> & string) | (string & {}))[]) => boolean

  /**
   * Check if input is missing
   * @example request.missing('title')
   */
  // eslint-disable-next-line ts/ban-types -- `(string & {})` keeps open query keys valid while preserving autocomplete
  missing: (key: (keyof TInput<ResolveRequestFields<TFields>, TParams> & string) | (string & {}) | readonly ((keyof TInput<ResolveRequestFields<TFields>, TParams> & string) | (string & {}))[]) => boolean

  /**
   * Merge additional data into input — accepts partial model fields
   */
  merge(data: Partial<ResolveRequestFields<TFields>>): void

  /**
   * Merge additional values only for keys that are currently missing
   */
  mergeIfMissing?: (data: Partial<ResolveRequestFields<TFields>>) => void

  /**
   * Read parsed JSON body fields only (never merged with route path params or query strings).
   * Defaults to the narrowed model/validated field shape when present.
   */
  getJsonBody?: <T = ResolveRequestFields<TFields>>() => T

  /**
   * Check if input key(s) are empty / not filled (inverse of `filled`)
   */
  // eslint-disable-next-line ts/ban-types -- `(string & {})` keeps open query keys valid while preserving autocomplete
  isNotFilled?: (key: (keyof TInput<ResolveRequestFields<TFields>, TParams> & string) | (string & {}) | readonly ((keyof TInput<ResolveRequestFields<TFields>, TParams> & string) | (string & {}))[]) => boolean

  /**
   * Check if at least one of the listed keys is filled
   */
  // eslint-disable-next-line ts/ban-types -- `(string & {})` keeps open query keys valid while preserving autocomplete
  anyFilled?: (keys: readonly ((keyof TInput<ResolveRequestFields<TFields>, TParams> & string) | (string & {}))[]) => boolean

  /**
   * Execute callback when an input key is missing
   */
  whenMissing?: {
    <K extends keyof TInput<ResolveRequestFields<TFields>, TParams> & string>(key: K, callback: () => void, defaultCallback?: (value: TInput<ResolveRequestFields<TFields>, TParams>[K]) => void): void
    (key: string, callback: () => void, defaultCallback?: (value: unknown) => void): void
  }

  /**
   * Whether the client expects a JSON response
   */
  expectsJson?: () => boolean

  /**
   * Whether the client explicitly prefers JSON in its `Accept` header
   */
  wantsJson?: () => boolean

  /**
   * Whether the request's `Accept` header accepts any of the supplied content types
   */
  accepts?: (contentTypes: string | string[]) => boolean

  /**
   * Whether the request was issued via XMLHttpRequest
   */
  ajax?: () => boolean

  /**
   * Match the request pathname against one or more wildcard patterns
   */
  is?: (...patterns: string[]) => boolean

  /**
   * Match the current route's name against one or more wildcard patterns
   */
  routeIs?: (...patterns: string[]) => boolean

  /**
   * Current full URL with additional/updated query parameters merged in
   */
  fullUrlWithQuery?: (query: Record<string, unknown>) => string

  /**
   * Current full URL with the specified query parameter(s) removed
   */
  fullUrlWithoutQuery?: (keys: string | string[]) => string

  /**
   * Verify whether this request carries a valid HMAC URL signature
   */
  hasValidSignature?: (options?: { absolute?: boolean }) => boolean

  /**
   * Get all input keys — returns model field names when model-aware
   */
  keys: () => [keyof ResolveRequestFields<TFields> & string] extends [never] ? string[] : (keyof ResolveRequestFields<TFields> & string)[]

  // ==========================================================================
  // Type-casting Methods — keys narrowed to model fields
  // ==========================================================================

  /**
   * Get string input
   * @example request.string('title')
   */
  string(key: keyof TInput<ResolveRequestFields<TFields>, TParams> & string, defaultValue?: string): string

  /**
   * Get integer input
   * @example request.integer('views', 0)
   */
  integer(key: keyof TInput<ResolveRequestFields<TFields>, TParams> & string, defaultValue?: number): number

  /**
   * Get float input
   * @example request.float('price', 0.0)
   */
  float(key: keyof TInput<ResolveRequestFields<TFields>, TParams> & string, defaultValue?: number): number

  /**
   * Get boolean input
   * @example request.boolean('is_active', false)
   */
  boolean(key: keyof TInput<ResolveRequestFields<TFields>, TParams> & string, defaultValue?: boolean): boolean

  /**
   * Get input as array
   * @example request.array('tags')
   */
  array<T = unknown>(key: keyof TInput<ResolveRequestFields<TFields>, TParams> & string): T[]

  /**
   * Parse date input
   * @example request.date('published_at')
   */
  date(key: keyof TInput<ResolveRequestFields<TFields>, TParams> & string, format?: string): Date | null

  /**
   * Parse enum input
   * @example request.enum('status', StatusEnum)
   */
  enum<T extends Record<string, string | number>>(key: keyof TInput<ResolveRequestFields<TFields>, TParams> & string, enumType: T): T[keyof T] | null

  /**
   * Get input as collection
   * @example request.collect('items')
   */
  collect<T = unknown>(key: keyof TInput<ResolveRequestFields<TFields>, TParams> & string): Collection<T>

  // ==========================================================================
  // Validation Methods — returns typed model fields when model-aware
  // ==========================================================================

  /**
   * Validate the request data.
   * When model-aware, rules are optional (uses model's attribute validation).
   * Returns the validated data typed to model fields.
   *
   * @example await request.validate()                    // uses model rules
   * @example await request.validate({ name: 'required' }) // custom rules
   */
  validate: {
    (): Promise<ResolveRequestFields<TFields>>
    <const TRules extends Record<string, { rule: { validate: (value: never) => unknown } }>>(
      rules: TRules,
      messages?: Record<string, string>,
    ): Promise<InferInlineValidationRules<TRules>>
    (rules?: RequestValidationRules, messages?: Record<string, string>): Promise<ResolveRequestFields<TFields>>
  }

  /**
   * Get previously validated data, typed to model fields
   */
  getValidated: () => ResolveRequestFields<TFields>

  /**
   * Get safe validated data wrapper with typed access
   * @example request.safe().only(['title', 'views']) // Pick<TFields, 'title' | 'views'>
   * @example request.safe().get('title')              // string
   */
  safe: () => SafeData<ResolveRequestFields<TFields>>

  // ==========================================================================
  // Conditional Methods — keys narrowed to model fields
  // ==========================================================================

  /**
   * Execute callback when input has a value
   * @example request.whenHas('title', (value) => console.log(value))
   */
  whenHas<T = never, K extends keyof TInput<ResolveRequestFields<TFields>, TParams> & string = keyof TInput<ResolveRequestFields<TFields>, TParams> & string>(
    key: K,
    callback: (value: [T] extends [never] ? TInput<ResolveRequestFields<TFields>, TParams>[K] : T) => void,
    defaultCallback?: () => void,
  ): void

  /**
   * Execute callback when input is filled
   * @example request.whenFilled('title', (value) => console.log(value))
   */
  whenFilled<T = never, K extends keyof TInput<ResolveRequestFields<TFields>, TParams> & string = keyof TInput<ResolveRequestFields<TFields>, TParams> & string>(
    key: K,
    callback: (value: [T] extends [never] ? TInput<ResolveRequestFields<TFields>, TParams>[K] : T) => void,
    defaultCallback?: () => void,
  ): void

  /**
   * Check if input matches a value
   */
  isValue(key: keyof TInput<ResolveRequestFields<TFields>, TParams> & string, value: unknown): boolean

  // ==========================================================================
  // File Methods — not narrowed to model fields (files are independent)
  // ==========================================================================

  /**
   * Get an uploaded file by key
   * @example const avatar = request.file('avatar')
   * @example await avatar?.store('avatars')
   */
  file: (key: string) => UploadedFile | null

  /**
   * Get all uploaded files for a key (for multiple file inputs)
   */
  getFiles: (key: string) => UploadedFile[]

  /**
   * Check if a file was uploaded
   */
  hasFile: (key: string) => boolean

  /**
   * Get all uploaded files
   */
  allFiles: () => Record<string, UploadedFile | UploadedFile[]>

  // ==========================================================================
  // Header Methods
  // ==========================================================================

  header: {
    // eslint-disable-next-line ts/ban-types -- `(string & {})` keeps custom headers valid while preserving autocomplete
    (key: KnownRequestHeader | (string & {})): string | null
    // eslint-disable-next-line ts/ban-types -- `(string & {})` keeps custom headers valid while preserving autocomplete
    (key: KnownRequestHeader | (string & {}), defaultValue: string): string
  }
  bearerToken: () => string | null | AuthToken

  // ==========================================================================
  // Route & Param Methods
  //
  // `params` (the field above) is the typed primary surface — narrow
  // it via the action's `path:` literal for full inference. These
  // method-form helpers stay around for back-compat and for cases
  // where the param key isn't statically known.
  // ==========================================================================

  /**
   * Look up a single route param, optionally with a default. Narrows
   * to {@link TParams} when the key is part of the path-extracted
   * keyset; falls back to `string | undefined` otherwise (covers
   * dynamic key access without `as any`).
   *
   * @example
   *   const id = request.param('id')              // typed string (from path)
   *   const note = request.param('note', '')      // string with default
   */
  param: {
    <K extends keyof TParams & string>(key: K): TParams[K]
    <K extends keyof TParams & string, D>(key: K, defaultValue: D): Exclude<TParams[K], undefined> | D
    (key: string): string | undefined
    <D>(key: string, defaultValue: D): string | D
  }
  /**
   * Reads a route parameter. Narrows to {@link TParams}[K] for known route
   * parameters (preserving `string | undefined` for optional `{param?}` segments),
   * and returns `string` for dynamic keys.
   */
  getParam: {
    <K extends keyof TParams & string>(key: K): TParams[K]
    (key: string & {}): string
  }
  route: (key: (keyof TParams & string) | (string & {})) => number | string | null
  getParams: () => TParams
  getParamAsInt: (key: (keyof TParams & string) | (string & {})) => number | null

  // ==========================================================================
  // Session/Flash Methods — keys narrowed to model fields
  // ==========================================================================

  /**
   * Get old input (for form repopulation)
   */
  old<T = unknown>(key: keyof ResolveRequestFields<TFields> & string, defaultValue?: T): T

  /**
   * Flash input to session for form repopulation
   */
  flashInput(keys?: readonly (keyof ResolveRequestFields<TFields> & string)[]): void

  /**
   * Flash only specific keys
   */
  flashInputOnly(keys: readonly (keyof ResolveRequestFields<TFields> & string)[]): void

  /**
   * Flash except specific keys
   */
  flashInputExcept(keys: readonly (keyof ResolveRequestFields<TFields> & string)[]): void

  // ==========================================================================
  // Utility Methods
  // ==========================================================================

  json: <T = string extends keyof ResolveRequestFields<TFields> ? unknown : ResolveRequestFields<TFields>>() => Promise<T>
  text?: () => Promise<string>
  blob?: () => Promise<Blob>
  formData?: () => Promise<FormData>
  isEmpty: () => boolean
  browser: () => string | null
  ip: () => string | null
  ipForRateLimit: () => string | null
  getMethod: () => HttpMethod
  user: () => Promise<UserJsonResponse | undefined>
  userToken?: () => Promise<AccessToken | undefined>
  tokenCan?: (ability: string) => Promise<boolean>
  tokenCant?: (ability: string) => Promise<boolean>
  can?: {
    <K extends keyof RequestGateRegistry & string>(ability: K, ...args: RequestGateRegistry[K]): Promise<boolean>
    // eslint-disable-next-line ts/ban-types -- policy abilities remain open while declared gates are checked strictly
    (ability: string & {}, ...args: unknown[]): Promise<boolean>
  }
  cannot?: {
    <K extends keyof RequestGateRegistry & string>(ability: K, ...args: RequestGateRegistry[K]): Promise<boolean>
    // eslint-disable-next-line ts/ban-types -- policy abilities remain open while declared gates are checked strictly
    (ability: string & {}, ...args: unknown[]): Promise<boolean>
  }
  authorize?: {
    <K extends keyof RequestGateRegistry & string>(ability: K, ...args: RequestGateRegistry[K]): Promise<void>
    // eslint-disable-next-line ts/ban-types -- policy abilities remain open while declared gates are checked strictly
    (ability: string & {}, ...args: unknown[]): Promise<void>
  }
  boundModels?: Partial<BoundModelRegistry> & Record<string, unknown>
  getModel?: {
    <K extends keyof BoundModelRegistry & string>(name: K): BoundModelRegistry[K] | undefined
    <T = unknown>(name: string): T | undefined
  }
}
