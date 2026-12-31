/**
 * API Resources
 *
 * Laravel-like API resources for transforming models and collections
 * into JSON responses with fine-grained control.
 *
 * @example
 * class UserResource extends JsonResource<User> {
 *   toArray() {
 *     return {
 *       id: this.resource.id,
 *       name: this.resource.name,
 *       email: this.resource.email,
 *       posts: PostResource.collection(this.whenLoaded('posts')),
 *       created_at: this.resource.created_at,
 *     }
 *   }
 * }
 *
 * // Usage
 * return new UserResource(user).toResponse()
 * return UserResource.collection(users).toResponse()
 */
import { toPaginator } from '@stacksjs/pagination'
import { withQuery } from './query'

/**
 * Request context accepted by API resources.
 *
 * Supports Web/router `Request` instances (including `@stacksjs/router`'s
 * `EnhancedRequest`) as well as plain record mocks in unit tests.
 */
export type ResourceRequest = globalThis.Request | Record<string, unknown>

/**
 * Wrapper value types for conditional inclusion
 */
export class MissingValue {
  static instance: MissingValue = new MissingValue()
  isMissing(): boolean {
    return true
  }
}

export class MergeValue<T extends Record<string, unknown> = Record<string, unknown>> {
  constructor(public data: T) {}
}

export class ConditionalValue<T = unknown, D = MissingValue> {
  constructor(
    public condition: boolean | (() => boolean),
    public value: T,
    public defaultValue: D = new MissingValue() as unknown as D,
  ) {}

  resolve(): T | D {
    const shouldInclude = typeof this.condition === 'function' ? this.condition() : this.condition
    return shouldInclude ? this.value : this.defaultValue
  }
}

/**
 * Pagination metadata structure
 */
export interface ResourceResponseContext {
  statusCode: number
  readonly headers: Headers
  status: (code: number) => ResourceResponseContext
  setStatusCode: (code: number) => ResourceResponseContext
  header: (name: string, value: string) => ResourceResponseContext
  withHeaders: (headers: Record<string, string>) => ResourceResponseContext
}

function createResourceResponseContext(
  initialStatus = 200,
  initialHeaders: Record<string, string> = {},
): ResourceResponseContext {
  const headers = new Headers({ 'content-type': 'application/json', ...initialHeaders })
  const ctx: ResourceResponseContext = {
    statusCode: initialStatus,
    headers,
    status(code: number) {
      ctx.statusCode = code
      return ctx
    },
    setStatusCode(code: number) {
      ctx.statusCode = code
      return ctx
    },
    header(name: string, value: string) {
      headers.set(name, value)
      return ctx
    },
    withHeaders(extra: Record<string, string>) {
      for (const [key, value] of Object.entries(extra))
        headers.set(key, value)
      return ctx
    },
  }
  return ctx
}

export interface PaginationMeta {
  current_page: number
  from: number | null
  last_page: number
  per_page: number
  to: number | null
  total: number
}

export interface PaginationLinks {
  first: string | null
  last: string | null
  prev: string | null
  next: string | null
}

export interface PaginatedData<T> {
  data: T[]
  meta: PaginationMeta
  links: PaginationLinks
}

export interface CursorPaginationMeta {
  per_page: number
  next_cursor: string | null
  prev_cursor: string | null
  has_more_pages: boolean
  path?: string
}

export interface CursorPaginationLinks {
  prev: string | null
  next: string | null
}

export interface CursorPaginatedData<T> {
  data: T[]
  meta: CursorPaginationMeta
  links: CursorPaginationLinks
}

export interface SimplePaginationMeta {
  current_page: number
  per_page: number
  from: number | null
  to: number | null
  has_more_pages: boolean
}

export interface SimplePaginationLinks {
  prev: string | null
  next: string | null
}

export interface SimplePaginatedData<T> {
  data: T[]
  meta: SimplePaginationMeta
  links: SimplePaginationLinks
}

/** Loose input shapes accepted by `JsonResource.collection()` / `JsonResource.paginate()`. */
export type PaginatorLike<T = unknown> =
  | PaginatedData<T>
  | CursorPaginatedData<T>
  | SimplePaginatedData<T>
  | {
    data: T[]
    meta?: Record<string, unknown>
    links?: Record<string, unknown>
    next_cursor?: string | null
    nextCursor?: string | null
    prev_cursor?: string | null
    prevCursor?: string | null
    per_page?: number
    perPage?: number
    current_page?: number
    currentPage?: number
    page?: number
    last_page?: number
    lastPage?: number
    total?: number
    from?: number | null
    to?: number | null
    has_more_pages?: boolean
    hasMorePages?: boolean
    hasMore?: boolean
    path?: string
  }

function isCursorPaginatorLike<T>(input: unknown): input is PaginatorLike<T> {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    return false

  const rec = input as Record<string, unknown>
  if (!Array.isArray(rec.data))
    return false

  const meta = (rec.meta && typeof rec.meta === 'object' ? rec.meta : rec) as Record<string, unknown>
  return 'next_cursor' in meta || 'nextCursor' in meta || 'prev_cursor' in meta || 'prevCursor' in meta
}

function isOffsetPaginatorLike<T>(input: unknown): input is PaginatorLike<T> {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    return false

  const rec = input as Record<string, unknown>
  if (!Array.isArray(rec.data))
    return false

  const meta = (rec.meta && typeof rec.meta === 'object' ? rec.meta : rec) as Record<string, unknown>
  return typeof meta.total === 'number' || typeof meta.last_page === 'number' || typeof meta.lastPage === 'number'
}

function isSimplePaginatorLike<T>(input: unknown): input is PaginatorLike<T> {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    return false

  const rec = input as Record<string, unknown>
  if (!Array.isArray(rec.data))
    return false
  if (isCursorPaginatorLike(input) || isOffsetPaginatorLike(input))
    return false

  const meta = (rec.meta && typeof rec.meta === 'object' ? rec.meta : rec) as Record<string, unknown>
  return (
    typeof meta.has_more_pages === 'boolean'
    || typeof meta.hasMorePages === 'boolean'
    || typeof meta.hasMore === 'boolean'
  ) && (
    typeof meta.current_page === 'number'
    || typeof meta.currentPage === 'number'
    || typeof meta.page === 'number'
    || typeof meta.per_page === 'number'
    || typeof meta.perPage === 'number'
  )
}

function toCursorPaginatedData<T>(input: PaginatorLike<T>, baseUrl = '', cursorParam = 'cursor'): CursorPaginatedData<T> {
  const rec = input as Record<string, unknown>
  const metaSrc = (rec.meta && typeof rec.meta === 'object' ? rec.meta : rec) as Record<string, unknown>
  const linksSrc = (rec.links && typeof rec.links === 'object' ? rec.links : undefined) as Record<string, unknown> | undefined
  const data = rec.data as T[]
  const perPage = Number(metaSrc.per_page ?? metaSrc.perPage ?? (data.length || 15))
  const nextCursor = (metaSrc.next_cursor ?? metaSrc.nextCursor ?? null) as string | null
  const prevCursor = (metaSrc.prev_cursor ?? metaSrc.prevCursor ?? null) as string | null
  const hasMore = Boolean(metaSrc.has_more_pages ?? metaSrc.hasMorePages ?? metaSrc.hasMore ?? (nextCursor !== null))
  const path = typeof metaSrc.path === 'string' ? metaSrc.path : baseUrl
  const buildLink = (cursor: string | null) => cursor ? withQuery(path, { [cursorParam]: cursor }, true) : null

  return {
    data,
    meta: {
      per_page: Number.isFinite(perPage) && perPage > 0 ? Math.floor(perPage) : 15,
      next_cursor: nextCursor,
      prev_cursor: prevCursor,
      has_more_pages: hasMore,
      ...(typeof metaSrc.path === 'string' ? { path: metaSrc.path } : {}),
    },
    links: {
      prev: linksSrc && 'prev' in linksSrc ? (linksSrc.prev as string | null) : buildLink(prevCursor),
      next: linksSrc && 'next' in linksSrc ? (linksSrc.next as string | null) : buildLink(nextCursor),
    },
  }
}

function toSimplePaginatedData<T>(input: PaginatorLike<T>, baseUrl = ''): SimplePaginatedData<T> {
  const rec = input as Record<string, unknown>
  const metaSrc = (rec.meta && typeof rec.meta === 'object' ? rec.meta : rec) as Record<string, unknown>
  const linksSrc = (rec.links && typeof rec.links === 'object' ? rec.links : undefined) as Record<string, unknown> | undefined
  const data = rec.data as T[]
  const currentPage = Math.max(1, Math.floor(Number(metaSrc.current_page ?? metaSrc.currentPage ?? metaSrc.page ?? 1)))
  const perPage = Math.max(1, Math.floor(Number(metaSrc.per_page ?? metaSrc.perPage ?? (data.length || 15))))
  const hasMore = Boolean(metaSrc.has_more_pages ?? metaSrc.hasMorePages ?? metaSrc.hasMore ?? false)
  const from = metaSrc.from !== undefined ? (metaSrc.from as number | null) : (data.length > 0 ? (currentPage - 1) * perPage + 1 : null)
  const to = metaSrc.to !== undefined ? (metaSrc.to as number | null) : (data.length > 0 ? (currentPage - 1) * perPage + data.length : null)
  const path = typeof metaSrc.path === 'string' ? metaSrc.path : baseUrl
  const pageLink = (p: number) => withQuery(path, { page: p }, true)

  return {
    data,
    meta: {
      current_page: currentPage,
      per_page: perPage,
      from,
      to,
      has_more_pages: hasMore,
    },
    links: {
      prev: linksSrc && 'prev' in linksSrc ? (linksSrc.prev as string | null) : (currentPage > 1 ? pageLink(currentPage - 1) : null),
      next: linksSrc && 'next' in linksSrc ? (linksSrc.next as string | null) : (hasMore ? pageLink(currentPage + 1) : null),
    },
  }
}

function toOffsetPaginatedData<T>(input: PaginatorLike<T>, baseUrl = ''): PaginatedData<T> {
  const rec = input as Record<string, unknown>
  const metaSrc = (rec.meta && typeof rec.meta === 'object' ? rec.meta : rec) as Record<string, unknown>
  const linksSrc = (rec.links && typeof rec.links === 'object' ? rec.links : undefined) as Record<string, unknown> | undefined
  const data = rec.data as T[]
  const currentPage = Math.max(1, Math.floor(Number(metaSrc.current_page ?? metaSrc.currentPage ?? metaSrc.page ?? 1)))
  const perPage = Math.max(1, Math.floor(Number(metaSrc.per_page ?? metaSrc.perPage ?? (data.length || 15))))
  const total = Math.max(0, Math.floor(Number(metaSrc.total ?? data.length)))
  const lastPage = Math.max(1, Math.floor(Number(metaSrc.last_page ?? metaSrc.lastPage ?? Math.ceil(total / perPage))))
  const from = metaSrc.from !== undefined ? (metaSrc.from as number | null) : (data.length > 0 ? (currentPage - 1) * perPage + 1 : null)
  const to = metaSrc.to !== undefined ? (metaSrc.to as number | null) : (data.length > 0 ? (currentPage - 1) * perPage + data.length : null)
  const path = typeof metaSrc.path === 'string' ? metaSrc.path : baseUrl
  const pageLink = (p: number) => withQuery(path, { page: p }, true)

  return {
    data,
    meta: {
      current_page: currentPage,
      from,
      last_page: lastPage,
      per_page: perPage,
      to,
      total,
    },
    links: {
      first: linksSrc && 'first' in linksSrc ? (linksSrc.first as string | null) : pageLink(1),
      last: linksSrc && 'last' in linksSrc ? (linksSrc.last as string | null) : pageLink(lastPage),
      prev: linksSrc && 'prev' in linksSrc ? (linksSrc.prev as string | null) : (currentPage > 1 ? pageLink(currentPage - 1) : null),
      next: linksSrc && 'next' in linksSrc ? (linksSrc.next as string | null) : (currentPage < lastPage ? pageLink(currentPage + 1) : null),
    },
  }
}

interface ResolutionContext { depth: number, ancestors: WeakSet<object> }
const mergePayloads = new WeakMap<object, Record<string, unknown>>()
const MAX_RESOLVE_DEPTH = 20

/** One resolver owns wrapper handling and the depth/cycle budget at every nesting level. */
function resolveValue(value: unknown, request: ResourceRequest | undefined, context: ResolutionContext): unknown {
  if (value instanceof MissingValue || value === null || typeof value !== 'object' || value instanceof Date) return value
  if (context.depth >= MAX_RESOLVE_DEPTH) throw new RangeError('Resource serialization exceeded the maximum depth')
  if (context.ancestors.has(value)) throw new TypeError('Resource serialization contains a cycle')

  context.ancestors.add(value)
  const next = { depth: context.depth + 1, ancestors: context.ancestors }

  try {
    if (value instanceof ConditionalValue) return resolveValue(value.resolve(), request, next)
    if (value instanceof MergeValue) return resolveValue(value.data, request, next)

    const merge = mergePayloads.get(value)
    if (merge) return resolveValue(merge, request, next)
    if (value instanceof JsonResource || value instanceof ResourceCollection) return value.resolveAt(request, next)

    if (Array.isArray(value)) {
      const result: unknown[] = []

      for (const item of value) {
        const resolved = resolveValue(item, request, next)
        if (!(resolved instanceof MissingValue)) result.push(resolved)
      }

      return result
    }

    if ('toJSON' in value && typeof value.toJSON === 'function') return resolveValue(value.toJSON(), request, next)

    const entries: Array<[string, unknown]> = []

    for (const [key, item] of Object.entries(value)) {
      const resolved = resolveValue(item, request, next)
      if (resolved instanceof MissingValue) continue

      if (item instanceof MergeValue || (item !== null && typeof item === 'object' && mergePayloads.has(item))) {
        entries.push(...Object.entries(resolved as Record<string, unknown>))
      }
      else entries.push([key, resolved])
    }

    return Object.fromEntries(entries)
  }
  finally { context.ancestors.delete(value) }
}

/**
 * Base JSON Resource class
 *
 * Extend this class to create custom API resources that transform
 * your models into JSON-serializable objects.
 */
export abstract class JsonResource<T = unknown> {
  /** The resource instance being transformed */
  public resource: T

  /** Additional data to merge with the resource */
  public additional: Record<string, unknown> = {}

  /** The current request (if available) */
  protected request?: ResourceRequest

  /** Wrap the data in a "data" key */
  public static wrap: string | null = 'data'

  /** Additional meta to include at the top level */
  protected static additionalMeta: Record<string, unknown> = {}

  constructor(resource: T) {
    this.resource = resource
  }

  /**
   * Transform the resource into an array/object.
   * Override this method in your resource class.
   */
  abstract toArray(request?: ResourceRequest): Record<string, unknown>

  /**
   * Set the request instance
   */
  withRequest(request: ResourceRequest): this {
    this.request = request
    return this
  }

  /**
   * Add additional data to the resource response
   */
  withAdditional(data: Record<string, unknown>): this {
    this.additional = { ...this.additional, ...data }
    return this
  }

  /**
   * Transform to a plain object (resolving all conditional values)
   */
  resolve(request?: ResourceRequest): Record<string, unknown> {
    return resolveValue(this, request, { depth: 0, ancestors: new WeakSet() }) as Record<string, unknown>
  }

  /** @internal Preserve the caller's depth/cycle budget and request in nested resources. */
  resolveAt(request: ResourceRequest | undefined, context: ResolutionContext): Record<string, unknown> {
    const req = request ?? this.request
    return resolveValue(this.toArray(req), req, context) as Record<string, unknown>
  }

  /**
   * Convert the resource to a JSON response object
   */
  toResponse(request?: ResourceRequest): Record<string, unknown> {
    const data = this.resolve(request)
    const wrap = (this.constructor as typeof JsonResource).wrap

    if (wrap) {
      return {
        [wrap]: data,
        ...this.additional,
      }
    }

    return { ...data, ...this.additional }
  }

  /**
   * Customize the outgoing HTTP response (headers, status code).
   * Override in subclasses to attach custom headers or status codes.
   */
  // eslint-disable-next-line unused-imports/no-unused-vars
  withResponse(request: ResourceRequest | undefined, response: ResourceResponseContext): void {
    // Subclasses override this hook to customize status/headers.
  }

  /**
   * Build a Web Standard `Response` object, invoking the `withResponse()` hook.
   */
  toHttpResponse(
    request?: ResourceRequest,
    status = 200,
    headers: Record<string, string> = {},
  ): globalThis.Response {
    const req = request ?? this.request
    const payload = this.toResponse(req)
    const responseCtx = createResourceResponseContext(status, headers)
    this.withResponse(req, responseCtx)
    return new globalThis.Response(JSON.stringify(payload), {
      status: responseCtx.statusCode,
      headers: responseCtx.headers,
    })
  }

  /**
   * Alias for `toHttpResponse()` (Laravel `$resource->response()`).
   */
  response(
    request?: ResourceRequest,
    status = 200,
    headers: Record<string, string> = {},
  ): globalThis.Response {
    return this.toHttpResponse(request, status, headers)
  }

  /**
   * Convert to JSON string
   */
  toJson(request?: ResourceRequest): string {
    return JSON.stringify(this.toResponse(request))
  }

  /**
   * Standard JavaScript serialization hook.
   * Called automatically by JSON.stringify() for proper resource serialization.
   */
  toJSON(): Record<string, unknown> {
    return this.toResponse()
  }

  /**
   * Create a resource collection. Auto-detects cursor, simple, and offset
   * paginator objects so `UserResource.collection(paginator)` formats pagination
   * `meta` and `links` automatically.
   */
  static collection<T, R extends JsonResource<T>>(
    this: new (resource: T) => R,
    resources: MissingValue,
  ): MissingValue
  static collection<T, R extends JsonResource<T>>(
    this: new (resource: T) => R,
    resources: CursorPaginatedData<T>,
  ): CursorPaginatedResourceCollection<T, R>
  static collection<T, R extends JsonResource<T>>(
    this: new (resource: T) => R,
    resources: SimplePaginatedData<T>,
  ): SimplePaginatedResourceCollection<T, R>
  static collection<T, R extends JsonResource<T>>(
    this: new (resource: T) => R,
    resources: PaginatedData<T>,
  ): PaginatedResourceCollection<T, R>
  static collection<T, R extends JsonResource<T>>(
    this: new (resource: T) => R,
    resources: T[] | Record<string, T> | PaginatorLike<T>,
  ): ResourceCollection<T, R>
  static collection<T, R extends JsonResource<T>>(
    this: new (resource: T) => R,
    resources: T[] | Record<string, T> | PaginatorLike<T> | MissingValue,
  ): ResourceCollection<T, R> | MissingValue
  static collection<T, R extends JsonResource<T>>(
    this: new (resource: T) => R,
    resources: T[] | Record<string, T> | PaginatorLike<T> | MissingValue,
  ): ResourceCollection<T, R> | MissingValue {
    if (resources instanceof MissingValue)
      return MissingValue.instance
    if (isCursorPaginatorLike<T>(resources))
      return new CursorPaginatedResourceCollection(toCursorPaginatedData(resources), this)
    if (isOffsetPaginatorLike<T>(resources))
      return new PaginatedResourceCollection(toOffsetPaginatedData(resources), this)
    if (isSimplePaginatorLike<T>(resources))
      return new SimplePaginatedResourceCollection(toSimplePaginatedData(resources), this)

    return new ResourceCollection(resources as T[] | Record<string, T>, this)
  }

  /**
   * Wrap an offset, cursor, or simple paginator result into the matching
   * paginated resource collection with formatted `meta` and `links`.
   */
  static paginate<T, R extends JsonResource<T>>(
    this: new (resource: T) => R,
    paginator: PaginatorLike<T>,
    options: { baseUrl?: string, cursorParam?: string } = {},
  ): PaginatedResourceCollection<T, R> | CursorPaginatedResourceCollection<T, R> | SimplePaginatedResourceCollection<T, R> {
    const baseUrl = options.baseUrl ?? ''
    if (isCursorPaginatorLike<T>(paginator))
      return new CursorPaginatedResourceCollection(toCursorPaginatedData(paginator, baseUrl, options.cursorParam), this)
    if (isSimplePaginatorLike<T>(paginator))
      return new SimplePaginatedResourceCollection(toSimplePaginatedData(paginator, baseUrl), this)

    return new PaginatedResourceCollection(toOffsetPaginatedData(paginator, baseUrl), this)
  }

  /**
   * Conditionally include a value
   *
   * @example
   * return {
   *   secret: this.when(user.isAdmin, this.resource.secret),
   * }
   */
  protected when<V>(condition: boolean | (() => boolean), value: V | (() => V)): V | MissingValue
  protected when<V, D>(condition: boolean | (() => boolean), value: V | (() => V), defaultValue: D): V | D
  protected when<V, D = MissingValue>(condition: boolean | (() => boolean), value: V | (() => V), defaultValue?: D): V | D | MissingValue {
    const shouldInclude = typeof condition === 'function' ? condition() : condition

    if (shouldInclude) {
      return typeof value === 'function' ? (value as () => V)() : value
    }

    return defaultValue !== undefined ? defaultValue : MissingValue.instance
  }

  /**
   * Conditionally include a value when it's not null/undefined
   */
  protected whenNotNull<V>(value: V | null | undefined): V | MissingValue
  protected whenNotNull<V, R>(value: V | null | undefined, transform: (v: V) => R): R | MissingValue
  protected whenNotNull<V, R = V>(value: V | null | undefined, transform?: (v: V) => R): V | R | MissingValue {
    if (value === null || value === undefined) {
      return MissingValue.instance
    }
    return transform ? transform(value) : value
  }

  /**
   * Include a value when a relationship is loaded
   *
   * @example
   * return {
   *   posts: this.whenLoaded('posts', () => PostResource.collection(this.resource.posts)),
   * }
   */
  protected whenLoaded<V = unknown>(relationship: string): V | MissingValue
  protected whenLoaded<V>(relationship: string, value: V | (() => V)): V | MissingValue
  protected whenLoaded<V, D>(relationship: string, value: V | (() => V) | undefined, defaultValue: D): V | D
  protected whenLoaded<V = unknown, D = MissingValue>(
    relationship: string,
    value?: V | (() => V),
    defaultValue?: D,
  ): V | D | MissingValue {
    // The relationship name arrives as a runtime string, so the resource is
    // read by key. `Record<string, unknown>` says that; `any` also unchecked
    // the value handed back to the caller.
    const resource = this.resource as Record<string, unknown>

    // Check if the relationship exists and is loaded
    const isLoaded = relationship in resource && resource[relationship] !== undefined

    if (!isLoaded) {
      return defaultValue !== undefined ? defaultValue : MissingValue.instance
    }

    if (value !== undefined) {
      return typeof value === 'function' ? (value as () => V)() : value
    }

    // The loaded relationship, whatever the model put there.
    return resource[relationship] as V
  }

  /**
   * Include a count when it's available
   */
  protected whenCounted(relationship: string, defaultValue?: number): number | MissingValue {
    const resource = this.resource as Record<string, unknown>
    const countKey = `${relationship}_count`

    if (countKey in resource) {
      return Number(resource[countKey])
    }

    return defaultValue !== undefined ? defaultValue : MissingValue.instance
  }

  /**
   * Include an attribute when it exists on the underlying resource.
   */
  protected whenHas<V = unknown, D = MissingValue>(
    attribute: string,
    value?: V | ((attributeValue: unknown) => V),
    defaultValue?: D,
  ): V | D | MissingValue {
    const resource = this.resource as Record<string, unknown>
    const hasAttr = resource !== null
      && typeof resource === 'object'
      && Object.prototype.hasOwnProperty.call(resource, attribute)
      && resource[attribute] !== undefined

    if (!hasAttr) {
      return defaultValue !== undefined ? defaultValue : MissingValue.instance
    }

    if (value !== undefined) {
      return typeof value === 'function' ? (value as (attributeValue: unknown) => V)(resource[attribute]) : value
    }

    return resource[attribute] as V
  }

  /**
   * Include a value when a pivot relationship table is loaded on the resource.
   */
  protected whenPivotLoaded<V = unknown, D = MissingValue>(
    table: string,
    value: V | ((pivot: Record<string, unknown>) => V),
    defaultValue?: D,
  ): V | D | MissingValue {
    const resource = this.resource as Record<string, unknown>
    if (resource === null || typeof resource !== 'object') {
      return defaultValue !== undefined ? defaultValue : MissingValue.instance
    }

    const namedPivot = resource[table]
    if (namedPivot !== null && namedPivot !== undefined && typeof namedPivot === 'object') {
      return typeof value === 'function' ? (value as (pivot: Record<string, unknown>) => V)(namedPivot as Record<string, unknown>) : value
    }

    const pivot = resource.pivot as Record<string, unknown> | null | undefined

    if (pivot !== null && pivot !== undefined && typeof pivot === 'object') {
      const pivotTable = pivot.table
        ?? pivot.pivotTable
        ?? pivot.__table
        ?? pivot._table
        ?? (pivot.constructor as { table?: string } | undefined)?.table

      if (pivotTable === undefined || pivotTable === table) {
        return typeof value === 'function' ? (value as (pivot: Record<string, unknown>) => V)(pivot) : value
      }
    }

    return defaultValue !== undefined ? defaultValue : MissingValue.instance
  }

  /**
   * Include a value when a pivot relationship is loaded under a custom accessor name.
   */
  protected whenPivotLoadedAs<V = unknown, D = MissingValue>(
    accessor: string,
    table: string,
    value: V | ((pivot: Record<string, unknown>) => V),
    defaultValue?: D,
  ): V | D | MissingValue {
    const resource = this.resource as Record<string, unknown>
    if (resource === null || typeof resource !== 'object') {
      return defaultValue !== undefined ? defaultValue : MissingValue.instance
    }

    const pivot = resource[accessor] as Record<string, unknown> | null | undefined

    if (pivot !== null && pivot !== undefined && typeof pivot === 'object') {
      const pivotTable = pivot.table
        ?? pivot.pivotTable
        ?? pivot.__table
        ?? pivot._table
        ?? (pivot.constructor as { table?: string } | undefined)?.table

      if (pivotTable === undefined || pivotTable === table) {
        return typeof value === 'function' ? (value as (pivot: Record<string, unknown>) => V)(pivot) : value
      }
    }

    return defaultValue !== undefined ? defaultValue : MissingValue.instance
  }

  /**
   * Include an aggregated attribute (e.g. `orders_sum_total`, `reviews_avg_rating`)
   * when it is present on the resource.
   */
  protected whenAggregated<V = unknown, D = MissingValue>(
    attribute: string,
    value?: V | ((aggregatedValue: unknown) => V),
    defaultValue?: D,
  ): V | D | MissingValue {
    const resource = this.resource as Record<string, unknown>
    const isPresent = resource !== null
      && typeof resource === 'object'
      && attribute in resource
      && resource[attribute] !== undefined

    if (!isPresent) {
      return defaultValue !== undefined ? defaultValue : MissingValue.instance
    }

    if (value !== undefined) {
      return typeof value === 'function' ? (value as (aggregatedValue: unknown) => V)(resource[attribute]) : value
    }

    return resource[attribute] as V
  }

  /**
   * Merge additional attributes conditionally
   *
   * @example
   * return {
   *   id: this.resource.id,
   *   ...this.merge({
   *     secret: this.resource.secret,
   *     admin_notes: this.resource.adminNotes,
   *   }),
   * }
   */
  protected merge<TData extends Record<string, unknown>>(data: TData): TData {
    const spreadable = { ...data }
    mergePayloads.set(spreadable, data)
    return spreadable
  }

  /**
   * Conditionally merge attributes
   */
  protected mergeWhen<TData extends Record<string, unknown>>(condition: boolean | (() => boolean), data: TData | (() => TData)): TData | MissingValue {
    const shouldInclude = typeof condition === 'function' ? condition() : condition

    if (!shouldInclude) {
      return MissingValue.instance
    }

    const resolvedData = typeof data === 'function' ? data() : data
    return this.merge(resolvedData)
  }

  /**
   * Disable wrapping for all resources of this type
   */
  static withoutWrapping(): void {
    this.wrap = null
  }

  /**
   * Set a custom wrap key
   */
  static wrapWith(key: string): void {
    this.wrap = key
  }
}

/**
 * Resource Collection
 *
 * Wraps an array of resources with collection-specific functionality.
 */
export class ResourceCollection<T = unknown, R extends JsonResource<T> = JsonResource<T>> {
  public resources: T[] | Record<string, T>
  public ResourceClass: new (resource: T) => R
  public additional: Record<string, unknown> = {}
  public preserveKeys: boolean = false
  protected request?: ResourceRequest

  /** Wrap the collection in a key */
  public static wrap: string | null = 'data'

  constructor(resources: T[] | Record<string, T>, ResourceClass: new (resource: T) => R) {
    this.resources = resources
    this.ResourceClass = ResourceClass
  }

  /**
   * Set the request instance
   */
  withRequest(request: ResourceRequest): this {
    this.request = request
    return this
  }

  /**
   * Add additional data to the response
   */
  withAdditional(data: Record<string, unknown>): this {
    this.additional = { ...this.additional, ...data }
    return this
  }

  /**
   * Transform all resources (returns keyed record when `preserveKeys` is true).
   */
  resolve(request?: ResourceRequest): Record<string, unknown>[] | Record<string, Record<string, unknown>> {
    return resolveValue(this, request, { depth: 0, ancestors: new WeakSet() }) as Record<string, unknown>[] | Record<string, Record<string, unknown>>
  }

  /** @internal Preserve the parent resource's request and serialization budget. */
  resolveAt(request: ResourceRequest | undefined, context: ResolutionContext): Record<string, unknown>[] | Record<string, Record<string, unknown>> {
    const req = request ?? this.request

    if (this.preserveKeys) {
      const keyed: Record<string, R> = {}
      const entries: Array<[string, T]> = Array.isArray(this.resources)
        ? this.resources.map((item, idx) => [String(idx), item])
        : Object.entries(this.resources)

      for (const [key, resource] of entries) {
        const instance = new this.ResourceClass(resource)
        if (req) instance.withRequest(req)
        keyed[key] = instance
      }

      return resolveValue(keyed, req, context) as Record<string, Record<string, unknown>>
    }

    const items: T[] = Array.isArray(this.resources) ? this.resources : Object.values(this.resources)
    const resources = items.map((resource) => {
      const instance = new this.ResourceClass(resource)
      if (req) instance.withRequest(req)
      return instance
    })
    return resolveValue(resources, req, context) as Record<string, unknown>[]
  }

  /**
   * Convert to response object
   */
  toResponse(request?: ResourceRequest): Record<string, unknown> {
    const data = this.resolve(request)
    const wrap = (this.constructor as typeof ResourceCollection).wrap

    if (wrap) {
      return {
        [wrap]: data,
        ...this.additional,
      }
    }

    return { data, ...this.additional }
  }

  /**
   * Customize the outgoing HTTP response (headers, status code).
   * Override in subclasses to attach custom headers or status codes.
   */
  // eslint-disable-next-line unused-imports/no-unused-vars
  withResponse(request: ResourceRequest | undefined, response: ResourceResponseContext): void {
    // Subclasses override this hook to customize status/headers.
  }

  /**
   * Build a Web Standard `Response` object, invoking the `withResponse()` hook.
   */
  toHttpResponse(
    request?: ResourceRequest,
    status = 200,
    headers: Record<string, string> = {},
  ): globalThis.Response {
    const req = request ?? this.request
    const payload = this.toResponse(req)
    const responseCtx = createResourceResponseContext(status, headers)
    this.withResponse(req, responseCtx)
    return new globalThis.Response(JSON.stringify(payload), {
      status: responseCtx.statusCode,
      headers: responseCtx.headers,
    })
  }

  /**
   * Alias for `toHttpResponse()` (Laravel `$collection->response()`).
   */
  response(
    request?: ResourceRequest,
    status = 200,
    headers: Record<string, string> = {},
  ): globalThis.Response {
    return this.toHttpResponse(request, status, headers)
  }

  /**
   * Convert to JSON string
   */
  toJson(request?: ResourceRequest): string {
    return JSON.stringify(this.toResponse(request))
  }

  /** Standard serialization must expose the transformed response, never source rows or request context. */
  toJSON(): Record<string, unknown> {
    return this.toResponse()
  }

  /**
   * Get the count of resources
   */
  count(): number {
    return Array.isArray(this.resources) ? this.resources.length : Object.keys(this.resources).length
  }

  /**
   * Check if collection is empty
   */
  isEmpty(): boolean {
    return this.count() === 0
  }

  /**
   * Check if collection is not empty
   */
  isNotEmpty(): boolean {
    return this.count() > 0
  }
}

/**
 * Paginated Resource Collection
 *
 * Handles paginated data with meta and links.
 */
export class PaginatedResourceCollection<T = unknown, R extends JsonResource<T> = JsonResource<T>> extends ResourceCollection<T, R> {
  public meta: PaginationMeta
  public links: PaginationLinks

  constructor(
    paginatedData: PaginatedData<T>,
    ResourceClass: new (resource: T) => R,
  ) {
    super(paginatedData.data, ResourceClass)
    this.meta = paginatedData.meta
    this.links = paginatedData.links
  }

  /**
   * Create from pagination result
   */
  static fromPagination<T, R extends JsonResource<T>>(
    data: T[],
    ResourceClass: new (resource: T) => R,
    options: {
      currentPage: number
      perPage: number
      total: number
      baseUrl?: string
    },
  ): PaginatedResourceCollection<T, R> {
    const { currentPage, perPage, total, baseUrl = '' } = options

    for (const [name, value] of Object.entries({ currentPage, perPage, total })) {
      if (!Number.isSafeInteger(value) || value < (name === 'total' ? 0 : 1))
        throw new RangeError(`${name} must be a safe integer ${name === 'total' ? 'at least zero' : 'greater than zero'}`)
    }

    const offset = (currentPage - 1) * perPage
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(offset + data.length) || data.length > perPage || (data.length > 0 && offset + data.length > total))
      throw new RangeError('Pagination rows do not fit the requested page and total')

    const page = toPaginator({ data, meta: { page: currentPage, perPage, total, lastPage: Math.ceil(total / perPage) } })
    const link = (number: number) => withQuery(baseUrl, { page: number }, true)

    return new PaginatedResourceCollection(
      {
        data,
        meta: {
          current_page: currentPage,
          from: page.from,
          last_page: page.last_page,
          per_page: perPage,
          to: page.to,
          total,
        },
        links: {
          first: link(1),
          last: link(page.last_page),
          prev: currentPage > 1 ? link(currentPage - 1) : null,
          next: page.has_more_pages ? link(currentPage + 1) : null,
        },
      },
      ResourceClass,
    )
  }

  /**
   * Convert to response with pagination
   */
  toResponse(request?: ResourceRequest): {
    data: Record<string, unknown>[] | Record<string, Record<string, unknown>>
    meta: PaginationMeta
    links: PaginationLinks
    [key: string]: unknown
  } {
    const data = this.resolve(request)

    return {
      ...this.additional,
      data,
      meta: this.meta,
      links: this.links,
    }
  }
}

/**
 * Cursor-Paginated Resource Collection
 *
 * Formats cursor paginators as `{ data, meta: { per_page, next_cursor, prev_cursor, has_more_pages }, links: { prev, next } }`.
 */
export class CursorPaginatedResourceCollection<T = unknown, R extends JsonResource<T> = JsonResource<T>> extends ResourceCollection<T, R> {
  public meta: CursorPaginationMeta
  public links: CursorPaginationLinks

  constructor(
    paginatedData: CursorPaginatedData<T>,
    ResourceClass: new (resource: T) => R,
  ) {
    super(paginatedData.data, ResourceClass)
    this.meta = paginatedData.meta
    this.links = paginatedData.links
  }

  /** Create from cursor pagination result values. */
  static fromCursorPagination<T, R extends JsonResource<T>>(
    data: T[],
    ResourceClass: new (resource: T) => R,
    options: {
      perPage: number
      nextCursor?: string | null
      prevCursor?: string | null
      hasMorePages?: boolean
      baseUrl?: string
      cursorParam?: string
    },
  ): CursorPaginatedResourceCollection<T, R> {
    const {
      perPage,
      nextCursor = null,
      prevCursor = null,
      hasMorePages = nextCursor !== null,
      baseUrl = '',
      cursorParam = 'cursor',
    } = options
    if (!Number.isSafeInteger(perPage) || perPage < 1)
      throw new RangeError('perPage must be a safe integer greater than zero')

    const link = (cursor: string | null) => cursor ? withQuery(baseUrl, { [cursorParam]: cursor }, true) : null
    return new CursorPaginatedResourceCollection(
      {
        data,
        meta: {
          per_page: perPage,
          next_cursor: nextCursor,
          prev_cursor: prevCursor,
          has_more_pages: hasMorePages,
        },
        links: {
          prev: link(prevCursor),
          next: link(nextCursor),
        },
      },
      ResourceClass,
    )
  }

  toResponse(request?: ResourceRequest): {
    data: Record<string, unknown>[] | Record<string, Record<string, unknown>>
    meta: CursorPaginationMeta
    links: CursorPaginationLinks
    [key: string]: unknown
  } {
    const data = this.resolve(request)
    return {
      ...this.additional,
      data,
      meta: this.meta,
      links: this.links,
    }
  }
}

/**
 * Simple-Paginated Resource Collection (prev/next without COUNT(*) total)
 *
 * Formats simple paginators as `{ data, meta: { current_page, per_page, from, to, has_more_pages }, links: { prev, next } }`.
 */
export class SimplePaginatedResourceCollection<T = unknown, R extends JsonResource<T> = JsonResource<T>> extends ResourceCollection<T, R> {
  public meta: SimplePaginationMeta
  public links: SimplePaginationLinks

  constructor(
    paginatedData: SimplePaginatedData<T>,
    ResourceClass: new (resource: T) => R,
  ) {
    super(paginatedData.data, ResourceClass)
    this.meta = paginatedData.meta
    this.links = paginatedData.links
  }

  /** Create from simple pagination result values. */
  static fromSimplePagination<T, R extends JsonResource<T>>(
    data: T[],
    ResourceClass: new (resource: T) => R,
    options: {
      currentPage: number
      perPage: number
      hasMorePages: boolean
      baseUrl?: string
    },
  ): SimplePaginatedResourceCollection<T, R> {
    const { currentPage, perPage, hasMorePages, baseUrl = '' } = options
    if (!Number.isSafeInteger(currentPage) || currentPage < 1)
      throw new RangeError('currentPage must be a safe integer greater than zero')
    if (!Number.isSafeInteger(perPage) || perPage < 1)
      throw new RangeError('perPage must be a safe integer greater than zero')

    const offset = (currentPage - 1) * perPage
    const from = data.length > 0 ? offset + 1 : null
    const to = data.length > 0 ? offset + data.length : null
    const link = (page: number) => withQuery(baseUrl, { page }, true)

    return new SimplePaginatedResourceCollection(
      {
        data,
        meta: {
          current_page: currentPage,
          per_page: perPage,
          from,
          to,
          has_more_pages: hasMorePages,
        },
        links: {
          prev: currentPage > 1 ? link(currentPage - 1) : null,
          next: hasMorePages ? link(currentPage + 1) : null,
        },
      },
      ResourceClass,
    )
  }

  toResponse(request?: ResourceRequest): {
    data: Record<string, unknown>[] | Record<string, Record<string, unknown>>
    meta: SimplePaginationMeta
    links: SimplePaginationLinks
    [key: string]: unknown
  } {
    const data = this.resolve(request)
    return {
      ...this.additional,
      data,
      meta: this.meta,
      links: this.links,
    }
  }
}

/**
 * Anonymous Resource
 *
 * Create a resource inline without a class.
 */
export function resource<T, TOut extends Record<string, unknown> = Record<string, unknown>>(
  data: T,
  transform: (resource: T) => TOut,
): { toResponse: () => { data: TOut }, toJson: () => string } {
  const transformed = transform(data)

  return {
    toResponse: () => ({ data: transformed }),
    toJson: () => JSON.stringify({ data: transformed }),
  }
}

/**
 * Anonymous Collection
 *
 * Create a collection inline without a class.
 */
export function collection<T, TOut extends Record<string, unknown> = Record<string, unknown>>(
  data: readonly T[],
  transform: (resource: T) => TOut,
): { toResponse: () => { data: TOut[] }, toJson: () => string } {
  const transformed = data.map(transform)

  return {
    toResponse: () => ({ data: transformed }),
    toJson: () => JSON.stringify({ data: transformed }),
  }
}
