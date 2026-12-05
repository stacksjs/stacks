/**
 * Canonical paginator types + adapters (stacksjs/stacks#1905, P1 from #1910).
 *
 * Four pagination shapes used to ship across the framework — bqb's SQL
 * client `{ data, meta }`, bqb's sync ORM `{ data, total, page, ... }`,
 * the search-engine's `{ hits, total, page, perPage }`, and a fifth
 * declared-but-not-implemented Stacks shape (`{ data, paging, next_cursor }`)
 * that the runtime never actually produced. This module unifies them
 * to the Laravel-flavored, snake_case shapes below.
 *
 * P1 ships only `data` + counts; the URL fields are declared but left
 * `undefined` by default. P2 (stacksjs/stacks#1906) wires them in when
 * a request is in scope.
 *
 * Shape choices:
 *   - snake_case for JSON friendliness (matches Laravel's serialized
 *     paginator + the existing REST convention across the Stacks API)
 *   - `from` / `to` are 1-indexed offsets of the first/last row on the
 *     current page; `null` when the page is empty
 *   - `has_more_pages` is the cheap boolean apps actually want — saves
 *     `current_page < last_page` checks everywhere
 */

/**
 * Full paginator — knows the total row count so it can compute
 * `last_page`, supports "jump to page N" UI patterns. Costs an extra
 * `COUNT(*)` query; use {@link SimplePaginator} or {@link CursorPaginator}
 * for very large tables.
 */
export interface Paginator<T> {
  /** Rows on the current page. */
  data: T[]
  /**
   * 1-indexed current page number: the page that was asked for.
   *
   * Not clamped to `last_page` - this said it was, and clamping would make it
   * disagree with the `data` actually returned. Asking for page 99 of a
   * 3-page result gives `current_page: 99` with an empty `data`, `from`/`to`
   * of `null` and `has_more_pages: false`, which is both coherent and what
   * Laravel's paginator does.
   */
  current_page: number
  /** Page size. */
  per_page: number
  /** Total rows across all pages. */
  total: number
  /** 1-indexed last page number. `Math.max(1, ceil(total / per_page))`. */
  last_page: number
  /** 1-indexed offset of the first row on the current page; `null` when empty. */
  from: number | null
  /** 1-indexed offset of the last row on the current page; `null` when empty. */
  to: number | null
  /** `current_page < last_page`. */
  has_more_pages: boolean
  /** URL of the previous page; `null` on page 1. Set by P2. */
  prev_page_url?: string | null
  /** URL of the next page; `null` on the last page. Set by P2. */
  next_page_url?: string | null
  /** URL of the first page. Set by P2. */
  first_page_url?: string
  /** URL of the last page. Set by P2. */
  last_page_url?: string
  /** Base path (no query) used to build the page URLs. Set by P2. */
  path?: string
}

/**
 * Simple paginator — drops the `COUNT(*)` query. Faster on large tables
 * but can't render "jump to page 5" UIs since `last_page` / `total` are
 * unknown. Suitable for infinite-scroll feeds.
 */
export interface SimplePaginator<T> {
  data: T[]
  current_page: number
  per_page: number
  has_more_pages: boolean
  prev_page_url?: string | null
  next_page_url?: string | null
  path?: string
}

/**
 * Cursor (keyset) paginator — uses `WHERE id > :cursor` ordering rather
 * than `LIMIT/OFFSET`, so query cost stays constant regardless of how
 * deep the user has paged. The trade-off is no random-access ("jump to
 * page N"); only prev/next.
 *
 * Cursor values are opaque to the caller — serialize as JSON, send to
 * the client, accept back unchanged. Implementations (cursorPaginate)
 * decide the cursor shape (single column value, base64 tuple for
 * composite keys, etc.).
 */
export interface CursorPaginator<T> {
  data: T[]
  per_page: number
  /** Opaque cursor for the next page; `null` when the current page is the last. */
  next_cursor: string | null
  /** Opaque cursor for the previous page; `null` on the first page. */
  prev_cursor: string | null
  has_more_pages: boolean
  prev_page_url?: string | null
  next_page_url?: string | null
  path?: string
}

/** Canonical numeric metadata uses finite, safe integers. */
function positiveInteger(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function nullableOffset(value: unknown): boolean {
  return value === null || positiveInteger(value)
}

function pageLinks(value: Record<string, unknown>): boolean {
  return [value.prev_page_url, value.next_page_url].every(link => link === undefined || link === null || typeof link === 'string')
    && (value.path === undefined || typeof value.path === 'string')
}

function clampPositiveSafeInt(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  const floored = Math.floor(value)
  if (floored < 1) return 1
  if (floored > Number.MAX_SAFE_INTEGER) return Number.MAX_SAFE_INTEGER
  return floored
}

function clampNonNegativeSafeInt(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  const floored = Math.floor(value)
  if (floored <= 0) return 0
  if (floored > Number.MAX_SAFE_INTEGER) return Number.MAX_SAFE_INTEGER
  return floored
}

/** Validate all required full-paginator metadata before narrowing. */
export function isPaginator<T = unknown>(value: unknown): value is Paginator<T> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  return Array.isArray(v.data)
    && positiveInteger(v.current_page) && positiveInteger(v.per_page) && positiveInteger(v.last_page)
    && typeof v.total === 'number' && Number.isSafeInteger(v.total) && v.total >= 0
    && nullableOffset(v.from) && nullableOffset(v.to)
    && (v.from === null) === (v.to === null)
    && (v.from === null || (v.from as number) <= (v.to as number))
    && typeof v.has_more_pages === 'boolean'
    && pageLinks(v)
    && [v.first_page_url, v.last_page_url].every(link => link === undefined || typeof link === 'string')
}

/** Validate the simple paginator without claiming knowledge of a total. */
export function isSimplePaginator<T = unknown>(value: unknown): value is SimplePaginator<T> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  return Array.isArray(v.data) && positiveInteger(v.current_page) && positiveInteger(v.per_page)
    && typeof v.has_more_pages === 'boolean' && !('total' in v) && pageLinks(v)
}

/** Validate both cursor directions and the page-size metadata. */
export function isCursorPaginator<T = unknown>(value: unknown): value is CursorPaginator<T> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  return Array.isArray(v.data) && positiveInteger(v.per_page) && typeof v.has_more_pages === 'boolean'
    && [v.next_cursor, v.prev_cursor].every(cursor => cursor === null || typeof cursor === 'string')
    && pageLinks(v)
}

/**
 * Convert bun-query-builder's `paginate()` output (`{ data, meta:
 * { perPage, page, total, lastPage } }`) into the canonical Stacks
 * shape. P1 of the migration — the URL fields stay undefined until
 * P2 wires the request-context resolver.
 */
export function toPaginator<T>(
  result: { data: T[], meta: { perPage: number, page: number, total: number, lastPage: number } },
): Paginator<T> {
  const { data } = result
  const page = clampPositiveSafeInt(result.meta.page, 1)
  const perPage = clampPositiveSafeInt(result.meta.perPage, 1)
  const total = clampNonNegativeSafeInt(result.meta.total, 0)
  const derivedLastPage = Math.max(1, Math.ceil(total / perPage))
  const lastPage = clampPositiveSafeInt(result.meta.lastPage, derivedLastPage)
  const empty = data.length === 0
  const rawFrom = (page - 1) * perPage + 1
  const from = empty ? null : (rawFrom > Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : rawFrom)
  const rawTo = from === null ? null : from + data.length - 1
  const to = rawTo === null ? null : (rawTo > Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : rawTo)
  return {
    data,
    current_page: page,
    per_page: perPage,
    total,
    last_page: lastPage,
    from,
    to,
    has_more_pages: page < lastPage,
  }
}

/** Convert bqb's `simplePaginate()` output to the canonical
 *  {@link SimplePaginator} shape. */
export function toSimplePaginator<T>(
  result: { data: T[], meta: { perPage: number, page: number, hasMore: boolean } },
): SimplePaginator<T> {
  const page = clampPositiveSafeInt(result.meta.page, 1)
  const perPage = clampPositiveSafeInt(result.meta.perPage, 1)
  return {
    data: result.data,
    current_page: page,
    per_page: perPage,
    has_more_pages: Boolean(result.meta.hasMore),
  }
}

/** Convert bqb's `cursorPaginate()` output to the canonical
 *  {@link CursorPaginator} shape. Cursors are serialized to strings
 *  via JSON — composite cursors (arrays) survive the round-trip. */
export function toCursorPaginator<T>(
  result: { data: T[], meta: { perPage: number, nextCursor: unknown, prevCursor: unknown } },
): CursorPaginator<T> {
  const perPage = clampPositiveSafeInt(result.meta.perPage, 1)
  return {
    data: result.data,
    per_page: perPage,
    next_cursor: serializeCursor(result.meta.nextCursor),
    prev_cursor: serializeCursor(result.meta.prevCursor),
    has_more_pages: result.meta.nextCursor !== null && result.meta.nextCursor !== undefined,
  }
}

function serializeCursor(cursor: unknown): string | null {
  if (cursor === null || cursor === undefined) return null
  if (typeof cursor === 'string') return cursor
  if (typeof cursor === 'bigint') return cursor.toString()
  // Composite cursor (array of column values) or numeric — JSON-stringify
  // so the wire format is stable across drivers and the value survives a
  // round-trip through `?cursor=...` without any consumer-side parsing.
  // SQL BIGINT identifiers must retain all digits through JSON and URL parsing.
  // Decimal strings are accepted by SQL bindings, for scalar and tuple cursors.
  const encoded = JSON.stringify(cursor, function (key, value) {
    const raw = (this as Record<string, unknown>)[key]
    if (raw instanceof Date && Number.isNaN(raw.getTime()))
      throw new TypeError('Cursor dates must be valid')
    if (typeof value === 'number' && !Number.isFinite(value))
      throw new TypeError('Cursor numbers must be finite')
    return typeof value === 'bigint' ? value.toString() : value
  })
  if (encoded === undefined)
    throw new TypeError('Cursor must be JSON serializable')
  return encoded
}
