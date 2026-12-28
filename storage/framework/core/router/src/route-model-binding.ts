/**
 * Route-model binding (stacksjs/stacks#2231 + Laravel 11/12 implicit/explicit
 * custom key, scoped bindings, and soft-delete `withTrashed` support).
 *
 * Resolution order: an explicit binding, then the fallback, then nothing. The
 * "nothing" case matters most — it is what keeps this from changing behaviour
 * for a parameter no one has bound.
 */

import type { BoundModelRegistry } from '@stacksjs/types'
import type { StacksRequest } from './middleware'

// eslint-disable-next-line ts/no-empty-object-type -- `(string & {})` preserves autocomplete for registered model param names
export type RouteModelParamName = (keyof BoundModelRegistry & string) | (string & {})

export interface RouteModelContext {
  /** The route parameter's name, e.g. `site` in `/sites/:site` or `post` in `/posts/{post:slug}`. */
  param: string
  /** The request being authorized/dispatched, when the caller has one. */
  request?: StacksRequest
  /** Optional custom lookup column parsed from `{param:column}`, e.g. `slug`. */
  column?: string
  /** Whether `.withTrashed()` was declared on the matched route. */
  withTrashed?: boolean
  /** Previously resolved parent models for earlier parameters in the same route path. */
  parentModels?: Partial<BoundModelRegistry> & Record<string, unknown>
}

export interface ResolveRouteModelOptions {
  column?: string
  withTrashed?: boolean
  parentModels?: Partial<BoundModelRegistry> & Record<string, unknown>
}

/**
 * Resolves a parameter's raw path value to a model.
 *
 * `context.param` is supplied so ONE resolver can serve every parameter — which
 * is what the convention fallback needs, since it derives the model name from
 * the parameter name.
 */
export type RouteModelResolver = (value: string, context: RouteModelContext) => unknown | Promise<unknown>

/**
 * Duck-typed ORM model class/object accepted by `route.model(param, Model)`.
 */
export interface BindableModelLike {
  find?: (id: unknown) => unknown | Promise<unknown>
  where?: (column: string, value: unknown) => {
    first?: () => unknown | Promise<unknown>
    get?: () => unknown | Promise<unknown>
  }
  withTrashed?: () => BindableModelLike
  getRouteKeyName?: () => string
}

/**
 * Outcome of a resolution attempt.
 *
 * `bound` distinguishes "nobody claims this parameter" from "someone claims it
 * and there is no such row". They must not collapse: the first has to keep
 * passing the raw string through, exactly as before, or every existing
 * `can:ability,param` route changes meaning at once.
 */
export interface RouteModelResolution {
  bound: boolean
  model?: unknown
}

export interface ParsedRouteParamBindings {
  /** Path with `:column` stripped from `{param:column}` so bun-router matches `{param}`. */
  normalizedPath: string
  /** Ordered list of parameter names as they appear in the route path. */
  paramOrder: string[]
  /** Custom lookup columns keyed by parameter name (e.g. `{ post: 'slug' }`). */
  paramColumns: Record<string, string>
}

interface SharedRouteModelBindingState {
  bindings?: Map<string, RouteModelResolver>
  paramColumns?: Map<string, string>
  fallbackResolver: RouteModelResolver | null
}

const ROUTE_MODEL_BINDING_STATE_KEY = Symbol.for('stacks.router.routeModelBindingState')
let cachedBindingState: SharedRouteModelBindingState | undefined

function getBindingState(): SharedRouteModelBindingState {
  if (cachedBindingState)
    return cachedBindingState

  const g = globalThis as Record<symbol, unknown>
  let state = g[ROUTE_MODEL_BINDING_STATE_KEY] as SharedRouteModelBindingState | undefined

  if (!state) {
    state = { fallbackResolver: null }
    g[ROUTE_MODEL_BINDING_STATE_KEY] = state
  }

  cachedBindingState = state
  return state
}

/**
 * Parse `{param:column}` / `{param:column?}` / `{param}` / `:param` segments
 * from a route path, returning the bun-router-compatible path along with
 * parameter order and custom column lookup map.
 */
export function parseRouteParamBindings(path: string): ParsedRouteParamBindings {
  const paramOrder: string[] = []
  const paramColumns: Record<string, string> = {}

  const normalizedPath = path.replace(/\{(\w+)(?::(\w+))?(\?)?\}/g, (_full, name: string, column: string | undefined, optional: string | undefined) => {
    if (!paramOrder.includes(name))
      paramOrder.push(name)
    if (column)
      paramColumns[name] = column
    return `{${name}${optional ?? ''}}`
  })

  // Also collect colon-style params (`:id`) if called before `braceParams()`
  if (normalizedPath.includes(':')) {
    for (const match of normalizedPath.matchAll(/(?:^|\/):(\w+)(?=$|\/)/g)) {
      const name = match[1]
      if (name && !paramOrder.includes(name))
        paramOrder.push(name)
    }
  }

  return { normalizedPath, paramOrder, paramColumns }
}

/**
 * Register a default lookup column for a route parameter (e.g. from `{post:slug}`).
 */
export function registerRouteModelColumn(param: RouteModelParamName, column: string): void {
  const state = getBindingState()
  const registry = state.paramColumns ??= new Map()
  registry.set(param, column)
}

/** Look up any registered default column for `param`. */
export function getRouteModelColumn(param: RouteModelParamName): string | undefined {
  return getBindingState().paramColumns?.get(param)
}

/**
 * Convert an ORM model-like object/class into a `RouteModelResolver` so
 * `route.model('post', Post)` works cleanly alongside custom resolver callbacks.
 */
export function createModelClassResolver(model: BindableModelLike): RouteModelResolver {
  return async (value: string, context: RouteModelContext): Promise<unknown> => {
    const queryable = context.withTrashed && typeof model.withTrashed === 'function'
      ? model.withTrashed()
      : model

    const column = context.column
      ?? (typeof model.getRouteKeyName === 'function' ? model.getRouteKeyName() : undefined)

    if (column && typeof queryable.where === 'function') {
      const builder = queryable.where(column, value)

      if (builder && typeof builder.first === 'function') {
        const row = await builder.first()
        return row ?? null
      }
    }

    if (typeof queryable.find === 'function') {
      const asNum = /^\d+$/.test(value) ? Number(value) : Number.NaN
      const lookupId = Number.isSafeInteger(asNum) && String(asNum) === value ? asNum : value
      const row = await queryable.find(lookupId)
      return row ?? null
    }

    if (typeof queryable.where === 'function') {
      const builder = queryable.where(column ?? 'id', value)

      if (builder && typeof builder.first === 'function') {
        const row = await builder.first()
        return row ?? null
      }
    }

    return null
  }
}

/**
 * Bind a route parameter to a model resolver function or bindable ORM model.
 *
 * ```ts
 * defineRouteModelBinding('site', id => Site.find(Number(id)))
 * ```
 *
 * The last registration for a name wins, so an app can override a convention
 * binding without having to unregister one.
 */
export function defineRouteModelBinding(
  param: RouteModelParamName,
  resolver: RouteModelResolver | BindableModelLike,
): void {
  const state = getBindingState()
  const registry = state.bindings ??= new Map()
  const fn: RouteModelResolver = typeof resolver === 'function'
    ? resolver
    : createModelClassResolver(resolver)
  registry.set(param, fn)
}

/**
 * A resolver consulted for any parameter with no explicit binding.
 *
 * This is how a convention — parameter `site` resolves through the `Site`
 * model — is supplied without the router having to import the ORM, which would
 * be a dependency cycle. Pass `null` to remove it.
 */
export function setRouteModelFallback(resolver: RouteModelResolver | null): void {
  getBindingState().fallbackResolver = resolver
}

/** Registered parameter names, for diagnostics and tests. */
export function routeModelBindings(): string[] {
  const bindings = getBindingState().bindings
  return bindings ? [...bindings.keys()].sort() : []
}

/** Fast check used on the router hot path to skip binding work when nothing is registered. */
export function hasRouteModelBindings(): boolean {
  const state = getBindingState()
  return state.fallbackResolver !== null || (state.bindings !== undefined && state.bindings.size > 0)
}

/** Check whether an explicit binding has been registered for `param`. */
export function hasExplicitRouteModelBinding(param: RouteModelParamName): boolean {
  return getBindingState().bindings?.has(param) === true
}

export function clearRouteModelBindings(): void {
  const state = getBindingState()
  state.bindings = undefined
  state.paramColumns = undefined
  state.fallbackResolver = null
}

/**
 * Determine whether a resolved model instance represents a soft-deleted row.
 */
export function isSoftDeletedModel(model: unknown): boolean {
  if (!model || typeof model !== 'object')
    return false

  const record = model as Record<string, unknown>
  const deletedAt = record.deleted_at !== undefined ? record.deleted_at : record.deletedAt
  return deletedAt !== null && deletedAt !== undefined && deletedAt !== '' && deletedAt !== false
}

function toCamelCase(str: string): string {
  return str.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase())
}

function toSnakeCase(str: string): string {
  return str.replace(/[A-Z]/g, ch => `_${ch.toLowerCase()}`).replace(/^_/, '')
}

function extractModelId(model: unknown): string | number | undefined {
  if (!model || typeof model !== 'object')
    return undefined

  const record = model as Record<string, unknown> & {
    _definition?: { primaryKey?: string }
    getKeyName?: () => string
  }
  const pkName = typeof record.getKeyName === 'function'
    ? record.getKeyName()
    : (record._definition?.primaryKey || 'id')
  const id = record[pkName] ?? record.id
  if (typeof id === 'string' || typeof id === 'number')
    return id

  return undefined
}

/**
 * Verify that `childModel` belongs to `parentModel` for `.scopeBindings()`.
 *
 * Checks:
 *   1. Foreign key `<parent>_id` (snake_case) or `<parent>Id` (camelCase) on `childModel`
 *   2. Nested parent relation object `childModel[parent]` matching `parentModel.id`
 *   3. Relation collection on `parentModel` (`parent[child + 's']` or `parent[child]`)
 */
export function verifyScopedBinding(
  parentParam: string,
  parentModel: unknown,
  childParam: string,
  childModel: unknown,
): boolean {
  if (!parentModel || typeof parentModel !== 'object' || !childModel || typeof childModel !== 'object')
    return false

  const parentId = extractModelId(parentModel)
  const childId = extractModelId(childModel)
  const childRecord = childModel as Record<string, unknown>
  const parentRecord = parentModel as Record<string, unknown>

  const snakeFk = `${toSnakeCase(parentParam)}_id`
  const camelFk = `${toCamelCase(parentParam)}Id`

  if (parentId !== undefined) {
    if (Object.prototype.hasOwnProperty.call(childRecord, snakeFk)) {
      const fkVal = childRecord[snakeFk]
      return fkVal !== null && fkVal !== undefined && String(fkVal) === String(parentId)
    }

    if (Object.prototype.hasOwnProperty.call(childRecord, camelFk)) {
      const fkVal = childRecord[camelFk]
      return fkVal !== null && fkVal !== undefined && String(fkVal) === String(parentId)
    }

    // Check child.<parent>.id relation object
    const relatedParent = childRecord[parentParam] ?? childRecord[toCamelCase(parentParam)]

    if (relatedParent && typeof relatedParent === 'object') {
      const relId = extractModelId(relatedParent)
      if (relId !== undefined)
        return String(relId) === String(parentId)
    }
  }

  // Check parent.<child>s or parent.<child> relation collection/object
  const pluralCandidates = [
    `${childParam}s`,
    `${toCamelCase(childParam)}s`,
    childParam,
    toCamelCase(childParam),
  ]

  for (const relName of pluralCandidates) {
    const rel = parentRecord[relName]
    if (Array.isArray(rel)) {
      return rel.some((item) => {
        if (item === childModel)
          return true

        const itemId = extractModelId(item)
        return childId !== undefined && itemId !== undefined && String(itemId) === String(childId)
      })
    }

    if (rel && typeof rel === 'object') {
      if (rel === childModel)
        return true

      const relId = extractModelId(rel)
      if (childId !== undefined && relId !== undefined && String(relId) === String(childId))
        return true
    }
  }

  return false
}

/**
 * Resolve one route parameter to a model instance.
 *
 * A resolver that throws is treated as "no model" rather than allowed to
 * propagate: a lookup failure must not turn an authorization check into a 500,
 * and falling through to the unresolved path denies, which is the safe
 * direction.
 */
export async function resolveRouteModel(
  param: string,
  value: string,
  request?: unknown,
  options?: ResolveRouteModelOptions,
): Promise<RouteModelResolution> {
  const state = getBindingState()
  const resolver = state.bindings?.get(param) ?? state.fallbackResolver

  if (!resolver)
    return { bound: false }

  const column = options && 'column' in options
    ? options.column
    : state.paramColumns?.get(param)
  const context: RouteModelContext = {
    param,
    request: request as StacksRequest | undefined,
    ...(column !== undefined ? { column } : {}),
    ...(options?.withTrashed !== undefined ? { withTrashed: options.withTrashed } : {}),
    ...(options?.parentModels !== undefined ? { parentModels: options.parentModels } : {}),
  }

  try {
    const model = await resolver(value, context)
    // A resolver may decline by returning undefined — used by the convention
    // fallback to say "there is no model of this name", which is different
    // from "there is one and the row is missing" (null).
    if (model === undefined)
      return { bound: false }

    if (model === null)
      return { bound: true, model: undefined }

    if (options?.withTrashed !== true && isSoftDeletedModel(model))
      return { bound: true, model: undefined }

    return { bound: true, model }
  }
  catch (error) {
    const failed: RouteModelResolution = { bound: true, model: undefined }
    // Attach the underlying lookup error non-enumerably so callers can report
    // infrastructure outages (and return 503 outside `can:` gates) without
    // changing the `{ bound: true, model: undefined }` fail-closed shape.
    Object.defineProperty(failed, 'error', { value: error, enumerable: false })
    return failed
  }
}
