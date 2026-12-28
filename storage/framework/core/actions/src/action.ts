import type { ActionValidationField, ActionValidationRuleObject, ActionValidatorRef, ExtractParams, InferValidations, JobOptions, ModelFieldsRegistry, RequestInstance } from '@stacksjs/types'

export type { ActionValidationField, ActionValidationRuleObject, ActionValidatorRef }

/**
 * Shape of `validations:` on an action. Each entry pairs a
 * ts-validation `Validator<T>` rule with an optional error message.
 *
 * Kept loose at the index-signature level so existing actions with
 * untyped validation objects keep compiling. Anything that declares
 * `validations` gets the body inference (stacksjs/stacks#1851 Phase 2b) for
 * free - this used to say `as const` was needed for
 * {@link InferValidations} to read the concrete rule types, and it is not:
 * a `Validator<T>` carries its own output type, so an ordinary object
 * literal infers exactly the same. The note sent people adding an `as const`
 * that changed nothing.
 *
 * Exported so the router can run validations without redeclaring the
 * type (stacksjs/stacks#1870 R-3 — the previous copy in
 * `stacks-router.ts` would drift out of sync).
 */
export interface ActionValidations {
  [key: string]: ActionValidationField
}

/**
 * Shape of {@link validateActionInput}'s return value. Lives here next
 * to {@link ActionValidations} so the router and actions package share
 * a single declaration (stacksjs/stacks#1870 R-3).
 */
export interface ValidationResult {
  valid: boolean
  errors: Record<string, string[]>
}

type SnakeToCamel<S extends string> = S extends `${infer Head}_${infer Tail}`
  ? `${Head}${Capitalize<SnakeToCamel<Tail>>}`
  : S

type WithCamelAliases<TRow extends Record<string, unknown>> = TRow & {
  [K in keyof TRow & string as SnakeToCamel<K> extends keyof TRow ? never : SnakeToCamel<K>]: TRow[K]
}

/**
 * Model reference accepted by `new Action({ model })`: either a `defineModel()`
 * object or a registered model name string (autocompleted from `app/Models`).
 */
// eslint-disable-next-line ts/ban-types -- `(string & {})` keeps custom/runtime model names open while preserving literal inference and autocomplete
export type ActionModelTarget = (keyof ModelFieldsRegistry & string) | (string & {}) | object

/**
 * Extract the attribute bag from a `defineModel()` return structurally via
 * `find().getAttributes()`, or from `ModelFieldsRegistry` when `model:` is a
 * registered model name string (e.g. `model: 'User'`, `model: 'Post'`).
 * Also exposes camelCase aliases for snake_case foreign keys (e.g. `product_id` → `productId`)
 * so `request.only(...)` and `request.get(...)` accept both wire spellings with exact types.
 */
type ExtractModelBody<TModel> =
  [TModel] extends [keyof ModelFieldsRegistry]
    ? ModelFieldsRegistry[TModel]
    : TModel extends { readonly find: (id: never) => infer TResult }
      ? NonNullable<Awaited<TResult>> extends { readonly getAttributes: () => infer TRow extends Record<string, unknown> }
        ? WithCamelAliases<TRow>
        : never
      : never

/**
 * Resolve the body shape (`TFields`) for an action's request:
 *
 *   1. If `model:` is a `defineModel()` return and `validations:` is also set,
 *      merge the model's row fields with the validated fields (`validations`
 *      takes precedence on shared keys so required/optional rules win).
 *   2. If only `model:` is a `defineModel()` return, use its attribute shape —
 *      so `request.get('title')`, `request.only(...)`, `request.validate()`
 *      narrow to the model's fields without explicit annotations.
 *   3. Else if `validations:` is set, infer the body from each rule's
 *      `Validator<T>` output type (stacksjs/stacks#1851 Phase 2b).
 *   4. Else fall back to `Record<string, any>` — bare-typed action with no narrowing.
 */
type ResolveBody<TModel, TValidations> =
  [ExtractModelBody<TModel>] extends [never]
    ? (TValidations extends ActionValidations
        ? InferValidations<TValidations>
        : Record<string, unknown>)
    : (TValidations extends ActionValidations
        ? Omit<ExtractModelBody<TModel>, keyof InferValidations<TValidations>> & InferValidations<TValidations>
        : ExtractModelBody<TModel>)

/**
 * Runtime-guaranteed request macros attached by Stacks's `enhanceRequest()`
 * (`stacksRequestPrototype`). Marked required on `InferRequest` so Actions
 * calling `request.getJsonBody()`, `request.expectsJson()`, `request.can()`,
 * `request.authorize()`, `request.tokenCan()`, etc. never need `?.` or `: any`,
 * while keeping `RequestInstance` itself lenient for partial unit-test mocks.
 */
type RequiredActionRequestMacroKeys =
  | 'getJsonBody'
  | 'mergeIfMissing'
  | 'whenMissing'
  | 'isNotFilled'
  | 'anyFilled'
  | 'expectsJson'
  | 'wantsJson'
  | 'accepts'
  | 'ajax'
  | 'is'
  | 'routeIs'
  | 'fullUrlWithQuery'
  | 'fullUrlWithoutQuery'
  | 'hasValidSignature'
  | 'userToken'
  | 'tokenCan'
  | 'tokenCant'
  | 'can'
  | 'cannot'
  | 'authorize'
  | 'getModel'

type WithRequiredActionMacros<TReq> = Omit<TReq, RequiredActionRequestMacroKeys> & {
  [K in RequiredActionRequestMacroKeys & keyof TReq]-?: NonNullable<TReq[K]>
}

/**
 * Build the request type passed to the action's `handle()`. Combines
 * the body resolution above with path-extracted params from `TPath`
 * (stacksjs/stacks#1851 Phase 2a).
 */
type InferRequest<TModel, TValidations, TPath extends string> = WithRequiredActionMacros<
  TPath extends ''
    ? RequestInstance<ResolveBody<TModel, TValidations>>
    : RequestInstance<ResolveBody<TModel, TValidations>, ExtractParams<TPath>>
>

/** One documented answer: a sentence, and optionally the shape of the body. */
export interface ActionResponse {
  description: string
  schema?: Record<string, unknown>
  /** Media type of the body `schema` describes. Default `application/json`. */
  contentType?: string
}

/** Documented answers, keyed by status code. */
export type ActionResponses = Record<string | number, ActionResponse>

/**
 * The HTTP methods an action can be routed under: every verb the router
 * registers a route for (`route.get` ... `route.delete`, `route.options`,
 * `route.any`, and `route.match([...])`, which also takes HEAD).
 *
 * It stopped at DELETE, so an action written for `route.options('/*', ...)`,
 * a CORS preflight, could not say `method: 'OPTIONS'` and failed typecheck.
 * CONNECT and TRACE stay out: the router has no route for either.
 */
export type ActionMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS' | 'HEAD'

interface ActionOptions<
  TModel extends ActionModelTarget = string,
  TValidations extends ActionValidations | undefined = undefined,
  TPath extends string = '',
  /**
   * The payload `handle` receives when the action is invoked by something
   * other than the router - an event listener, for instance, which calls it
   * with the event object rather than a request (`app/Events.ts` maps
   * 'user:registered' straight onto an action name). Defaults to `never`,
   * which leaves every HTTP action typed exactly as before.
   */
  TPayload = never,
  /**
   * What `handle` answers with, inferred from the handler body.
   *
   * `handle` used to be declared as returning the whole {@link ActionResult}
   * union, which is a complete description of what the router will accept and
   * a useless one for anybody downstream: the concrete shape an action
   * actually returns was erased the moment it was written down. A typed client
   * asking "what comes back from this endpoint" got the union back and could
   * say nothing more.
   *
   * Inferred, so nothing has to be annotated, and constrained to
   * {@link ActionResult} so the router's contract is unchanged. Defaults to
   * the full union, which is what an action whose return type cannot be
   * inferred falls back to - the behaviour every action had before.
   */
  TResult extends ActionResult = ActionResult,
  /**
   * How this action is invoked, which decides what `handle` is handed.
   *
   * `'http'` (the default) means the router calls it with a request.
   * `'event'` means something dispatches to it with a payload - the
   * `app/Events.ts` map does exactly that, calling `handle(payload, event)`
   * with the event object and no request anywhere near it.
   *
   * The distinction was already real and only expressible as the fourth
   * positional type argument (`new Action<string, undefined, '', Payload>`),
   * so almost nothing declared it - and an action wired to an event while
   * written against a request threw `request.get is not a function` the first
   * time its event fired. Saying `invocation: 'event'` types `handle`'s
   * parameter as the payload, inferred from `validations`.
   */
  TInvocation extends 'http' | 'event' = 'http',
  TDeps extends Record<string, unknown> = Record<string, unknown>,
> {
  name?: string
  description?: string
  apiResponse?: boolean
  /**
   * How this action is invoked. See {@link TInvocation}.
   *
   * Declaring `'event'` types `handle`'s parameter as the payload described by
   * `validations`, instead of as a request. It documents the action, and it is
   * what `app/Events.ts` actually does with it - it does not itself register
   * anything, which the map is still responsible for.
   */
  invocation?: TInvocation
  validations?: TValidations
  method?: ActionMethod
  rate?: JobOptions['rate']
  tries?: JobOptions['tries']
  backoff?: JobOptions['backoff']
  enabled?: JobOptions['enabled']
  /**
   * The literal route path this action serves. Declared as a string
   * literal (e.g. `path: '/api/judges/{id}/follow'`) so
   * {@link ExtractParams} can pull the param names out at compile
   * time and narrow `request.params`.
   *
   * Optional — actions registered via `route.get('/path', AnyAction)`
   * pick up the path from the call site, not the action itself.
   * Setting `path:` here is only needed when the action's own param
   * inference matters before registration (rare).
   */
  path?: TPath
  requestFile?: string
  /**
   * What this endpoint answers with, for the generated OpenAPI document.
   *
   * The generator derives an operation's *inputs* from `validations`, which
   * cannot drift because they are the same object the validator uses. Its
   * outputs had nowhere to come from, so every operation in every generated
   * document said the same three things: 200 with `{"type": "object"}`, 422,
   * 500. A client generated from that knows how to call an endpoint and
   * nothing about what comes back - and the 401, 403 and 404 that most
   * endpoints answer are absent entirely, so the generated client has no
   * branch for them.
   *
   * Keyed by status. `description` is required because a status with no
   * sentence is a row somebody skims past; `schema` is an OpenAPI schema
   * fragment and is optional, since "404 - no such repository" is worth
   * documenting even when the body is uninteresting.
   *
   *   responses: {
   *     200: { description: 'The checks on a commit', schema: { type: 'object', properties: { … } } },
   *     404: { description: 'No such repository, or no such commit' },
   *   }
   *
   * Purely descriptive: nothing here is enforced at runtime. An action whose
   * documented shape and real shape disagree is a bug, and the honest place to
   * catch it is a test that calls the endpoint.
   */
  responses?: ActionResponses
  /** Document the validated JSON body on a DELETE action that explicitly accepts one. */
  documentDeleteBody?: boolean
  /**
   * Response headers every answer from this endpoint carries.
   *
   * Rate-limit headers are the case this exists for. They are on the response
   * rather than in it, they are what a well-behaved client backs off on, and a
   * document that omits them describes an API that appears to have no limits
   * until a client meets one.
   */
  responseHeaders?: Record<string, { description: string, schema?: Record<string, unknown> }>
  /**
   * Headers the request carries, for endpoints whose inputs are not fields.
   *
   * An upload whose body is the file is the case this exists for: its name, its
   * digest and its retention travel in headers, because a client that has a
   * stream of bytes should not have to build a multipart form around them. Such
   * an endpoint has no `validations` to publish, so without this it documents
   * nothing at all and callers read the source instead.
   *
   * Rendered as `in: header` parameters, beside the path and query ones.
   */
  requestHeaders?: Record<string, { description: string, required?: boolean, schema?: Record<string, unknown> }>
  model?: TModel
  /**
   * What to tell a person whose browser form this action carried out.
   *
   * A form posted by a browser (not `fetch()`, not a JSON client) that this
   * action answers with data is not shown that data: the browser is sent back
   * to the page the form was on, and the page reads this sentence with
   * `requestContext.notice()` (stacksjs/stacks#3312). A JSON or `fetch()`
   * caller gets the body as it always has, and never sees the notice.
   *
   * Say what happened, in the words the person would use about the control
   * they pressed: "Token revoked", not "Done". The framework never writes one
   * for you, because a generated message cannot say which of the controls on
   * a page just worked. Use a function when it depends on the outcome:
   *
   * ```ts
   * notice: result => result.already_revoked ? 'That token was already revoked' : 'Token revoked',
   * ```
   *
   * No notice, or an empty one, still sends the browser back and says
   * nothing: right for a form that only reads. An action that answers with a
   * page it built (an HTML `Response`), a redirect, a download or a stream is
   * left alone, which is how a secret that is shown once (a new API token)
   * stays out of a redirect. `apiResponse: true` keeps every answer JSON.
   *
   * Told only what `handle` answered when it did what was asked: a
   * `refuse()` never reaches it, so it is left out of `result`'s type.
   */
  notice?: string | ((
    result: Accomplished<TResult>,
    request: InferRequest<TModel, TValidations, TPath>,
  ) => string | null | undefined)
  /**
   * Where a person whose browser form this action carried out goes next: a
   * path of this application, such as the next step of a checkout.
   *
   * Without it the browser goes back to the page the form was on
   * (stacksjs/stacks#3312). With it, it goes here, with the `notice` if
   * there is one. A `fetch()` or API caller gets the body as before and is
   * never redirected. A refusal still goes back to the form's own page.
   *
   * ```ts
   * next: '/checkout/payment',
   * next: result => `/orders/${result.order_id}`,
   * ```
   *
   * Only ever a path on this application. A string that is not one is an
   * error when the route is registered. A function's answer that is not one
   * (an address taken from the request, say) is not followed: the browser
   * goes back to the form's page instead. Answer null for that too.
   *
   * When `handle` reads its request without a type written on it, declare
   * `handle` before `notice` and `next`, and write no type on their `result`:
   * TypeScript works out what `handle` returns in the order the object is
   * written, and a function after it is then told that. A type written on
   * `result` is read before `handle` is, so it becomes the result type, and
   * `handle`'s real answer (a `refuse()` included) is checked against it.
   */
  next?: string | ((
    result: Accomplished<TResult>,
    request: InferRequest<TModel, TValidations, TPath>,
  ) => string | null | undefined)
  /**
   * How to answer a request whose `validations` failed, for an API with its
   * own error contract.
   *
   * By default a failed `validations` block answers with the framework's 422
   * envelope. Return any `Response` instead, status included:
   *
   * ```ts
   * validationResponse: errors => {
   *   const [param, [detail] = []] = Object.entries(errors)[0] ?? []
   *   return new Response(
   *     JSON.stringify({ type: 'about:blank', title: 'Invalid parameter', status: 400, code: 'invalid_parameter', param, detail }),
   *     { status: 400, headers: { 'content-type': 'application/problem+json' } },
   *   )
   * },
   * ```
   *
   * It applies to the callers that get data: a browser form post is still
   * sent back to its page with the messages. Precognition probes keep the
   * 422 their client expects. A `route.group({ validationResponse })` sets it
   * for every route in the group, and `setValidationResponse()` from
   * `@stacksjs/router` for the whole app; the action's own wins over both.
   */
  validationResponse?: (errors: Record<string, string[]>, request: InferRequest<TModel, TValidations, TPath>) => Response
  /**
   * Opt this action out of the global CSRF gate.
   *
   * The router reads `action.skipCsrf === true || action.csrf === false`
   * (stacks-router.ts) when deciding whether to enforce the CSRF check
   * for a route this action serves. Previously the flag could only be
   * set via the chainable `route.post('/x', Action).skipCsrf()` form;
   * declaring it on the action's `ActionOptions` lets the action carry
   * its own security policy regardless of how it's registered.
   *
   * Use `skipCsrf` (intent-explicit) for new code. `csrf: false` is
   * accepted for symmetry with the group-config shape that
   * `route.group({ csrf: false }, …)` uses.
   *
   * See stacksjs/stacks#1870 R-1.
   */
  skipCsrf?: boolean
  /** @see {@link ActionOptions.skipCsrf} */
  csrf?: boolean
  /**
   * Optional pre-`handle()` authorization check. Runs after middleware
   * + validation but before {@link ActionOptions.before} and
   * {@link ActionOptions.handle}. Three legal returns:
   *
   *  - `true`     — proceed to `handle()`
   *  - `false`    — short-circuit with a `403 Forbidden` JSON response
   *  - `Response` — short-circuit with the caller's exact response
   *
   * Throwing an `HttpError` works too — it flows through the router's
   * normal error path.
   *
   * Use for resource-level checks ("can this user edit *this* post?")
   * that don't naturally fit into middleware (which can't see the
   * action's typed params). See stacksjs/stacks#1870 R-5.
   */
  authorize?: (
    request: InferRequest<TModel, TValidations, TPath>,
  ) => boolean | Response | Promise<boolean | Response>
  /**
   * Optional pre-`handle()` hook. Runs after `authorize` (if defined)
   * and before `handle()`. Returning a `Response` short-circuits the
   * action; returning `void` proceeds.
   *
   * Use for shared setup that's awkward in middleware: lazy-loading
   * a related model, recording analytics that depend on validated
   * input, etc. See stacksjs/stacks#1870 R-5.
   */
  before?: (
    request: InferRequest<TModel, TValidations, TPath>,
  ) => void | Response | Promise<void | Response>
  handle: {
    bivarianceHack: (
      request: [TPayload] extends [never]
        ? (TInvocation extends 'event'
            /*
             * Dispatched to, not requested. The payload is whatever the
             * dispatcher sent, described by `validations` - the same
             * declaration that validates it, so the shape and the check
             * cannot drift apart.
             */
            ? ResolveBody<TModel, TValidations>
            : InferRequest<TModel, TValidations, TPath>)
        : TPayload,
    ) => TResult | Promise<TResult>
  }['bivarianceHack']
  /**
   * Lightweight dependency factory (stacksjs/stacks#1870 R-6).
   * Returns the deps the action's `handle` / `before` / `authorize`
   * hooks read via `this.deps`. Resolved lazily on first access and
   * cached for the lifetime of the action instance.
   *
   * Tests swap individual deps via {@link Action.overrideDependencies}
   * without remounting the action or doing module-level mocking — the
   * pain point the issue called out (cross-cutting deps had to be
   * `import`-ed at module top, which the test runner couldn't
   * intercept short of full module replacement).
   *
   * @example
   * ```ts
   * export default new Action({
   *   name: 'CreateUser',
   *   dependencies: () => ({ db: useDb(), mailer: useMailer() }),
   *   async handle(req) {
   *     await this.deps.db.insertInto('users').values(req.body).execute()
   *     await this.deps.mailer.send({ to: req.body.email, subject: 'Welcome' })
   *   }
   * })
   *
   * // In test:
   * action.overrideDependencies({ db: mockDb, mailer: mockMailer })
   * await action.handle(mockReq)
   * action.resetDependencies()
   * ```
   */
  dependencies?: () => TDeps
}

type ActionOptionsWithThis<
  TModel extends ActionModelTarget = string,
  TValidations extends ActionValidations | undefined = undefined,
  TPath extends string = '',
  TPayload = never,
  TResult extends ActionResult = ActionResult,
  TInvocation extends 'http' | 'event' = 'http',
  TDeps extends Record<string, unknown> = Record<string, unknown>,
> = ActionOptions<TModel, TValidations, TPath, TPayload, TResult, TInvocation, TDeps> & ThisType<{ readonly deps: TDeps }>

declare const refusalMark: unique symbol

/**
 * What `refuse()` from `@stacksjs/router` answers with: a `Response` that
 * carries a refusal (stacksjs/stacks#3311). Named here, beside
 * {@link ActionResult}, so `notice` and `next` can leave it out of what
 * `handle` returned: they run only when the action did what was asked.
 */
export interface RefusalResponse extends Response {
  readonly [refusalMark]: true
}

/** What `handle` answered, less its refusals. */
type Accomplished<TResult> = Exclude<TResult, RefusalResponse>

/**
 * Everything an action's `handle()` is allowed to return. The router's
 * `formatResult()` walks each branch:
 *
 *   - `Response`                       → returned as-is (caller built their own)
 *   - `null` / `undefined`             → `204` for API clients, empty `200` for browser
 *   - object / array (incl. records)   → `Response.json(...)`
 *   - `string` / `number` / `boolean`  → JSON-encoded for API clients, `text/plain`
 *                                        for top-level browser navigations
 *   - `ReadableStream`                 → streamed back (stacksjs/stacks#1870 R-4)
 *
 * Previously typed `Promise<any> | any`, which let non-serializable returns
 * (class instances with cycles, undefined-bearing tuples, etc.) sneak through
 * to runtime. Narrowing here surfaces them at the call site instead.
 * See stacksjs/stacks#1870 R-11.
 */
export type ActionResult =
  | Response
  | ReadableStream
  | null
  | undefined
  | string
  | number
  | boolean
  | object
  | unknown[]

export class Action<
  TModel extends ActionModelTarget = string,
  TValidations extends ActionValidations | undefined = undefined,
  TPath extends string = '',
  TPayload = never,
  /** @see {@link ActionOptions} - inferred from `handle`'s return type. */
  TResult extends ActionResult = ActionResult,
  /** @see {@link ActionOptions} - `'event'` types `handle` with the payload. */
  TInvocation extends 'http' | 'event' = 'http',
  TDeps extends Record<string, unknown> = Record<string, unknown>,
> {
  name?: string
  description?: string
  apiResponse?: boolean
  /** @see {@link ActionOptions.invocation} */
  invocation?: TInvocation
  rate?: ActionOptions['rate']
  tries?: ActionOptions['tries']
  backoff?: ActionOptions['backoff']
  enabled?: ActionOptions['enabled']
  path?: ActionOptions<TModel, TValidations, TPath>['path']
  method?: ActionOptions['method']
  validations?: TValidations
  requestFile?: string
  /** @see {@link ActionOptions.responses} */
  responses?: ActionResponses
  documentDeleteBody?: boolean
  /** @see {@link ActionOptions.responseHeaders} */
  responseHeaders?: ActionOptions['responseHeaders']
  /** @see {@link ActionOptions.requestHeaders} */
  requestHeaders?: ActionOptions['requestHeaders']
  /** @see {@link ActionOptions.skipCsrf} */
  skipCsrf?: boolean
  /** @see {@link ActionOptions.skipCsrf} */
  csrf?: boolean
  /** @see {@link ActionOptions.authorize} */
  authorize?: ActionOptions<TModel, TValidations, TPath>['authorize']
  /** @see {@link ActionOptions.before} */
  before?: ActionOptions<TModel, TValidations, TPath>['before']
  /** @see {@link ActionOptions.notice} */
  notice?: ActionOptions<TModel, TValidations, TPath, TPayload, TResult, TInvocation>['notice']
  /** @see {@link ActionOptions.next} */
  next?: ActionOptions<TModel, TValidations, TPath, TPayload, TResult, TInvocation>['next']
  /** @see {@link ActionOptions.validationResponse} */
  validationResponse?: ActionOptions<TModel, TValidations, TPath>['validationResponse']
  handle: ActionOptions<TModel, TValidations, TPath, TPayload, TResult, TInvocation>['handle']
  model?: string
  /**
   * Original model definition used for request validation.
   *
   * `model` remains the normalized name consumed by route metadata, while
   * the router needs the definition's attributes when an action calls
   * `request.validate()` without explicit rules.
   */
  modelDefinition?: TModel

  /**
   * Backing factory for {@link deps} (stacksjs/stacks#1870 R-6).
   * Held separately from the resolved value so {@link resetDependencies}
   * can re-run it on the next read.
   */
  private _dependenciesFactory?: () => TDeps
  /** Cached factory result. Cleared by {@link resetDependencies}. */
  private _resolvedDeps?: TDeps
  /**
   * Per-key overrides applied on top of the factory result. Tests
   * inject mocks here without disturbing the factory; runtime callers
   * never set this.
   */
  private _depsOverrides?: Partial<TDeps>

  constructor({
    name,
    description,
    apiResponse,
    invocation,
    validations,
    handle,
    rate,
    tries,
    backoff,
    enabled,
    path,
    method,
    requestFile,
    responses,
    documentDeleteBody,
    responseHeaders,
    requestHeaders,
    model,
    skipCsrf,
    csrf,
    authorize,
    before,
    notice,
    next,
    validationResponse,
    dependencies,
  }: ActionOptionsWithThis<TModel, TValidations, TPath, TPayload, TResult, TInvocation, TDeps>) {
    this.name = name
    this.invocation = invocation
    this.description = description
    this.apiResponse = apiResponse
    this.validations = validations
    this.rate = rate
    this.tries = tries
    this.backoff = backoff
    this.enabled = enabled
    this.path = path
    this.method = method
    this.handle = handle
    this.requestFile = requestFile
    this.responses = responses
    this.documentDeleteBody = documentDeleteBody
    this.responseHeaders = responseHeaders
    this.requestHeaders = requestHeaders
    this.skipCsrf = skipCsrf
    this.csrf = csrf
    this.authorize = authorize
    this.before = before
    this.notice = notice
    this.next = next
    this.validationResponse = validationResponse
    this._dependenciesFactory = dependencies
    this.modelDefinition = model

    // Extract model name string for runtime (route generation, etc.)
    if (model && typeof model === 'object' && 'name' in model) {
      this.model = (model as { name: string }).name
    }
    else if (typeof model === 'string') {
      this.model = model
    }
  }

  /**
   * Lazily-resolved dependency bag (stacksjs/stacks#1870 R-6). The
   * `dependencies:` factory passed to the constructor runs once on
   * first read; subsequent reads return the cached object merged with
   * any test-side {@link overrideDependencies} overlay.
   *
   * Empty `{}` when no factory was provided — accessing `this.deps`
   * is always safe even on legacy actions, so handle code can be
   * migrated incrementally.
   */
  get deps(): TDeps {
    if (!this._resolvedDeps) {
      this._resolvedDeps = (this._dependenciesFactory?.() ?? {}) as TDeps
    }

    if (this._depsOverrides) {
      return { ...this._resolvedDeps, ...this._depsOverrides }
    }

    return this._resolvedDeps
  }

  /**
   * Test-only: replace specific deps with mocks (stacksjs/stacks#1870 R-6).
   * Merges over the factory result so partial mocks are easy
   * (`overrideDependencies({ mailer: fakeMailer })` keeps the real
   * `db` from the factory). Call {@link resetDependencies} in
   * `afterEach` to restore.
   */
  overrideDependencies(overrides: Partial<TDeps>): void {
    this._depsOverrides = { ...(this._depsOverrides ?? {}), ...overrides }
  }

  /**
   * Test-only: clear the override overlay and force the factory to
   * re-run on next access. Pair with {@link overrideDependencies}
   * inside `beforeEach` / `afterEach`.
   */
  resetDependencies(): void {
    this._depsOverrides = undefined
    this._resolvedDeps = undefined
  }
}
