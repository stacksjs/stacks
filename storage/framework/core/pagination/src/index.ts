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

/** Union of all canonical paginator shapes. */
export type AnyPaginator<T> = Paginator<T> | SimplePaginator<T> | CursorPaginator<T>

/** Serializable cursor payload accepted by {@link serializeCursor}. */
export type CursorValue =
  | string
  | number
  | boolean
  | bigint
  | Date
  | readonly unknown[]
  | Readonly<Record<string, unknown>>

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
    && (v.data.length === 0) === (v.from === null)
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
  // A stale lastPage must not cut off navigation. Only fall back to the
  // upstream estimate if normalizing the count or page size lost information.
  const lastPage = total === result.meta.total && perPage === result.meta.perPage
    ? derivedLastPage
    : clampPositiveSafeInt(result.meta.lastPage, derivedLastPage)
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
 *  {@link CursorPaginator} shape. Cursors are serialized into opaque
 *  base64url versioned JSON envelopes so scalar and composite cursors
 *  preserve their exact types across URL/JSON round-trips. */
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

const CURSOR_ENVELOPE_VERSION = 1
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/

function base64UrlEncode(input: string): string {
  if (typeof Buffer !== 'undefined')
    return Buffer.from(input, 'utf8').toString('base64url')

  const bytes = new TextEncoder().encode(input)
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function base64UrlDecode(input: string): string | null {
  if (!input || !BASE64URL_RE.test(input))
    return null

  try {
    if (typeof Buffer !== 'undefined')
      return Buffer.from(input, 'base64url').toString('utf8')

    const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4)
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return new TextDecoder().decode(bytes)
  }
  catch {
    return null
  }
}

function encodeCursorValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null) return null
  if (typeof value === 'string' || typeof value === 'boolean') return value

  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      throw new TypeError('Cursor numbers must be finite')

    return Object.is(value, -0) ? 0 : value
  }

  if (typeof value === 'bigint') {
    return { $t: 'bi', v: value.toString() }
  }

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime()))
      throw new TypeError('Cursor dates must be valid')

    return { $t: 'dt', v: value.toISOString() }
  }

  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') {
    throw new TypeError('Cursor must be JSON serializable')
  }

  if (typeof value === 'object') {
    if (seen.has(value))
      throw new TypeError('Cursor must not contain circular references')

    seen.add(value)

    try {
      if (Array.isArray(value)) {
        const out: unknown[] = []

        for (let i = 0; i < value.length; i++) {
          if (!(i in value) || value[i] === undefined)
            throw new TypeError('Cursor tuples must not contain undefined values')

          out.push(encodeCursorValue(value[i], seen))
        }

        return out
      }

      const prototype = Object.getPrototypeOf(value)
      if (prototype !== null && prototype !== Object.prototype)
        throw new TypeError('Cursor objects must be plain objects, arrays or dates')

      const keys = Object.keys(value)
      const needsEscape = keys.includes('$t') || keys.includes('__proto__')

      if (needsEscape) {
        const entries: Array<[string, unknown]> = []

        for (const key of keys) {
          const propVal = (value as Record<string, unknown>)[key]
          entries.push([key, encodeCursorValue(propVal, seen)])
        }

        return { $t: 'obj', v: entries }
      }

      const out: Record<string, unknown> = {}

      for (const key of keys) {
        const propVal = (value as Record<string, unknown>)[key]
        out[key] = encodeCursorValue(propVal, seen)
      }

      return out
    }
    finally {
      seen.delete(value)
    }
  }

  throw new TypeError('Cursor must be JSON serializable')
}

function decodeCursorValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object')
    return value
  if (Array.isArray(value))
    return value.map(item => decodeCursorValue(item))

  const rec = value as Record<string, unknown>

  if (Object.hasOwn(rec, '$t')) {
    if (Object.keys(rec).length !== 2 || !Object.hasOwn(rec, 'v'))
      throw new TypeError('Invalid cursor tag')
    if (rec.$t === 'bi' && typeof rec.v === 'string' && /^-?\d+$/.test(rec.v))
      return BigInt(rec.v)

    if (rec.$t === 'dt' && typeof rec.v === 'string') {
      const parsed = new Date(rec.v)
      if (!Number.isNaN(parsed.getTime()) && parsed.toISOString() === rec.v)
        return parsed
    }

    if (rec.$t === 'obj' && Array.isArray(rec.v)) {
      const out: Record<string, unknown> = {}

      for (const entry of rec.v) {
        if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || Object.hasOwn(out, entry[0]))
          throw new TypeError('Invalid cursor object entry')

        Object.defineProperty(out, entry[0], {
          value: decodeCursorValue(entry[1]),
          writable: true,
          enumerable: true,
          configurable: true,
        })
      }

      return out
    }

    throw new TypeError('Invalid cursor tag')
  }

  const out: Record<string, unknown> = {}

  for (const key of Object.keys(rec)) {
    Object.defineProperty(out, key, {
      value: decodeCursorValue(rec[key]),
      writable: true,
      enumerable: true,
      configurable: true,
    })
  }

  return out
}

/**
 * Serialize a cursor value (scalar, `bigint`, `Date`, composite tuple, or plain
 * object) into an opaque base64url versioned JSON envelope (`{ v: 1, c: ... }`).
 * Returns `null` for `null` / `undefined`.
 */
export function serializeCursor(cursor: null | undefined): null
export function serializeCursor(cursor: CursorValue): string
export function serializeCursor(cursor: unknown): string | null

export function serializeCursor(cursor: unknown): string | null {
  if (cursor === null || cursor === undefined) return null

  const encodedValue = encodeCursorValue(cursor, new WeakSet<object>())
  const envelope = JSON.stringify({ v: CURSOR_ENVELOPE_VERSION, c: encodedValue })
  return base64UrlEncode(envelope)
}

/**
 * Decode an opaque base64url cursor produced by {@link serializeCursor}.
 * Gracefully falls back to returning legacy raw cursors untouched when `raw`
 * is not a valid versioned envelope.
 */
export function deserializeCursor(raw: null | undefined): null
export function deserializeCursor(raw: unknown): unknown

export function deserializeCursor(raw: unknown): unknown {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== 'string') return raw

  const decoded = base64UrlDecode(raw)

  if (decoded !== null && decoded.startsWith('{') && decoded.endsWith('}')) {
    try {
      const parsed: unknown = JSON.parse(decoded)

      if (
        parsed !== null
        && typeof parsed === 'object'
        && !Array.isArray(parsed)
        && Object.hasOwn(parsed, 'v')
        && Object.hasOwn(parsed, 'c')
        && Object.keys(parsed).length === 2
        && (parsed as Record<string, unknown>).v === CURSOR_ENVELOPE_VERSION
      ) {
        return decodeCursorValue((parsed as Record<string, unknown>).c)
      }
    }
    catch {
      // Not a valid cursor envelope — fall back to legacy raw cursor.
    }
  }

  return raw
}

export type PaginationQueryParams = Readonly<Record<string, string | number | boolean | null | undefined>>

export interface PaginationUrlOptions {
  /** Base path or full URL (e.g. `'/users'` or `'https://example.com/users?status=active'`). */
  baseUrl: string
  /** Optional extra query parameters to preserve alongside the pagination parameter. */
  query?: PaginationQueryParams
  /** Query parameter name for offset pagination (default `'page'`). */
  pageParam?: string
  /** Query parameter name for cursor pagination (default `'cursor'`). */
  cursorParam?: string
}

export interface PaginationLinks {
  path: string
  first_page_url?: string
  last_page_url?: string
  prev_page_url: string | null
  next_page_url: string | null
}

function parseBaseUrl(rawBase: string): { origin: string | null, pathname: string, hash: string, searchParams: URLSearchParams } {
  const hasOrigin = /^[a-z][a-z0-9+.-]*:\/\//i.test(rawBase)

  if (hasOrigin) {
    const parsed = new URL(rawBase)
    return {
      origin: parsed.origin,
      pathname: parsed.pathname,
      hash: parsed.hash,
      searchParams: new URLSearchParams(parsed.search),
    }
  }

  const normalized = rawBase.startsWith('/') ? rawBase.replace(/^\/{2,}/, '/') : `/${rawBase}`
  const parsed = new URL(normalized, 'http://stacks.local')
  return {
    origin: null,
    pathname: parsed.pathname.replace(/^\/{2,}/, '/'),
    hash: parsed.hash,
    searchParams: new URLSearchParams(parsed.search),
  }
}

function formatLink(
  path: string,
  hash: string,
  baseParams: URLSearchParams,
  extraQuery: PaginationQueryParams | undefined,
  paramName: string,
  paramValue: string | number,
): string {
  const params = new URLSearchParams(baseParams.toString())

  if (extraQuery) {
    for (const [k, v] of Object.entries(extraQuery)) {
      if (v === undefined || v === null)
        params.delete(k)
      else
        params.set(k, String(v))
    }
  }

  params.set(paramName, String(paramValue))
  return `${path}?${params.toString()}${hash}`
}

export type SimplePaginationLinks = Omit<PaginationLinks, 'first_page_url' | 'last_page_url'>
export type FullPaginationLinks = Required<PaginationLinks>

/**
 * Build pagination URL metadata (`path`, `prev_page_url`, `next_page_url`,
 * and `first_page_url` / `last_page_url` for full {@link Paginator} instances)
 * without mutating the input paginator.
 */
export function buildPaginationLinks<T>(
  paginator: Paginator<T>,
  options: string | PaginationUrlOptions,
): FullPaginationLinks
export function buildPaginationLinks<T>(
  paginator: SimplePaginator<T> | CursorPaginator<T>,
  options: string | PaginationUrlOptions,
): SimplePaginationLinks
export function buildPaginationLinks<T>(
  paginator: Paginator<T> | SimplePaginator<T> | CursorPaginator<T>,
  options: string | PaginationUrlOptions,
): PaginationLinks
export function buildPaginationLinks<T>(
  paginator: Paginator<T> | SimplePaginator<T> | CursorPaginator<T>,
  options: string | PaginationUrlOptions,
): PaginationLinks {
  const resolved: PaginationUrlOptions = typeof options === 'string' ? { baseUrl: options } : options
  const pageParam = resolved.pageParam || 'page'
  const cursorParam = resolved.cursorParam || 'cursor'
  const { origin, pathname, hash, searchParams } = parseBaseUrl(resolved.baseUrl)
  const path = origin ? `${origin}${pathname}` : pathname

  const link = (name: string, value: string | number) => formatLink(path, hash, searchParams, resolved.query, name, value)

  if ('next_cursor' in paginator) {
    return {
      path,
      prev_page_url: paginator.prev_cursor !== null
        ? link(cursorParam, paginator.prev_cursor)
        : null,
      next_page_url: paginator.next_cursor !== null
        ? link(cursorParam, paginator.next_cursor)
        : null,
    }
  }

  const currentPage = paginator.current_page
  const prevUrl = currentPage > 1
    ? link(pageParam, currentPage - 1)
    : null

  if ('total' in paginator) {
    const lastPage = paginator.last_page
    return {
      path,
      first_page_url: link(pageParam, 1),
      last_page_url: link(pageParam, lastPage),
      prev_page_url: prevUrl,
      next_page_url: currentPage < lastPage
        ? link(pageParam, currentPage + 1)
        : null,
    }
  }

  return {
    path,
    prev_page_url: prevUrl,
    next_page_url: paginator.has_more_pages
      ? link(pageParam, currentPage + 1)
      : null,
  }
}

/**
 * Return a copy of `paginator` with its URL link fields populated from `options`.
 */
export function withPaginationUrls<T>(paginator: Paginator<T>, options: string | PaginationUrlOptions): Paginator<T> & FullPaginationLinks
export function withPaginationUrls<T>(paginator: SimplePaginator<T>, options: string | PaginationUrlOptions): SimplePaginator<T> & SimplePaginationLinks
export function withPaginationUrls<T>(paginator: CursorPaginator<T>, options: string | PaginationUrlOptions): CursorPaginator<T> & SimplePaginationLinks
export function withPaginationUrls<T>(
  paginator: Paginator<T> | SimplePaginator<T> | CursorPaginator<T>,
  options: string | PaginationUrlOptions,
): (Paginator<T> & FullPaginationLinks) | (SimplePaginator<T> & SimplePaginationLinks) | (CursorPaginator<T> & SimplePaginationLinks) {
  const links = buildPaginationLinks(paginator, options)
  return { ...paginator, ...links } as (Paginator<T> & FullPaginationLinks) | (SimplePaginator<T> & SimplePaginationLinks) | (CursorPaginator<T> & SimplePaginationLinks)
}
