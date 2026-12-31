import type { GeoPoint, SearchEngineSearchParams, SearchFilter, SearchGeoParams, SearchSort } from '@stacksjs/types'

/**
 * The search parameters every driver reads, resolved once.
 *
 * Each driver used to read its own subset of names. The ORM's builder sends
 * `{ q, limit, offset, filter }`; Meilisearch read `query`, `page` and
 * `perPage`, found none of them, and searched for nothing - so
 * `Product.search('widget').get()` returned the first twenty documents in the
 * index, and `.paginate(10, 3)` returned page one every time. Resolving the
 * contract here, once, is what keeps the drivers from drifting apart again.
 */
export interface ResolvedSearchParams {
  /** The search text; '' when none was given. */
  query: string
  limit: number
  offset: number
  filter?: SearchFilter
  sort?: SearchSort
  geo?: ResolvedGeo
}

/** Built-in and custom search engine driver names with literal autocomplete. */
export type SearchDriverName =
  | 'meilisearch'
  | 'algolia'
  | 'opensearch'
  | 'typesense'
  | 'zig-search'
  | 'database'
  | 'collection'
  | 'null'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

export type SearchSortDirection = 'asc' | 'desc'

export type GeoBoundingBox = [south: number, west: number, north: number, east: number]

/** `SearchGeoParams`, checked, with the sort default applied. */
export interface ResolvedGeo {
  field: string
  near?: GeoPoint
  radiusKm?: number
  box?: GeoBoundingBox
  /** Absent when results are not ordered by distance. */
  sort?: SearchSortDirection
  precisionKm?: number
}

export const DEFAULT_SEARCH_LIMIT = 20
export const MAX_SEARCH_LIMIT = 1000

function nonNegativeInteger(name: string, value: unknown): number {
  const n = Number(value)
  if (!Number.isInteger(n) || n < 0)
    throw new TypeError(`[search] \`${name}\` must be a non-negative integer, got ${JSON.stringify(value)}`)

  return n
}

export function resolveSearchParams(
  params: SearchEngineSearchParams | string | undefined,
  defaultLimit: number = DEFAULT_SEARCH_LIMIT,
): ResolvedSearchParams {
  const p: SearchEngineSearchParams = typeof params === 'string' ? { q: params } : (params ?? {})

  const rawQuery = p.q ?? p.query
  const query = rawQuery == null ? '' : String(rawQuery)

  const rawLimit = p.limit ?? p.perPage
  const parsedLimit = rawLimit == null ? defaultLimit : nonNegativeInteger(p.limit != null ? 'limit' : 'perPage', rawLimit)
  const limit = Math.min(parsedLimit, MAX_SEARCH_LIMIT)

  let offset = 0

  if (p.offset != null) {
    offset = nonNegativeInteger('offset', p.offset)
  }
  else if (p.page != null) {
    const page = nonNegativeInteger('page', p.page)
    if (page < 1)
      throw new TypeError('[search] `page` is 1-based and must be at least 1')

    offset = (page - 1) * limit
  }

  const geo = p.geo == null ? undefined : resolveGeo(p.geo)

  return { query, limit, offset, filter: p.filter, sort: p.sort, ...(geo ? { geo } : {}) }
}

function finite(name: string, value: unknown, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number.NaN
  if (!Number.isFinite(n) || n < min || n > max)
    throw new TypeError(`[search] \`geo.${name}\` must be a number from ${min} to ${max}, got ${JSON.stringify(value)}`)

  return n
}

function positive(name: string, value: unknown): number {
  const n = typeof value === 'number' ? value : Number.NaN
  if (!Number.isFinite(n) || n <= 0)
    throw new TypeError(`[search] \`geo.${name}\` must be a positive number of kilometres, got ${JSON.stringify(value)}`)

  return n
}

/**
 * The geo parameters, refused when they cannot mean anything: an unsafe field
 * name, coordinates off the globe, a radius or a sort with no point to measure
 * from, a box whose south edge is north of its north edge.
 */
export function resolveGeo(geo: SearchGeoParams): ResolvedGeo {
  if (typeof geo !== 'object' || geo === null)
    throw new TypeError(`[search] \`geo\` must be an object, got ${JSON.stringify(geo)}`)
  if (typeof geo.field !== 'string')
    throw new TypeError('[search] `geo.field` names the geopoint field to search')

  assertSafeField('search', geo.field)

  const resolved: ResolvedGeo = { field: geo.field }

  if (geo.near != null) {
    resolved.near = {
      lat: finite('near.lat', geo.near.lat, -90, 90),
      lng: finite('near.lng', geo.near.lng, -180, 180),
    }
  }

  if (geo.radiusKm != null) {
    if (!resolved.near)
      throw new TypeError('[search] `geo.radiusKm` needs `geo.near`, the point to measure the radius from')

    resolved.radiusKm = positive('radiusKm', geo.radiusKm)
  }

  if (geo.box != null) {
    if (!Array.isArray(geo.box) || geo.box.length !== 4)
      throw new TypeError('[search] `geo.box` is [south, west, north, east]')

    const [south, west, north, east] = geo.box
    const box: [number, number, number, number] = [
      finite('box[0] (south)', south, -90, 90),
      finite('box[1] (west)', west, -180, 180),
      finite('box[2] (north)', north, -90, 90),
      finite('box[3] (east)', east, -180, 180),
    ]
    if (box[0] > box[2])
      throw new TypeError('[search] `geo.box` south edge is north of its north edge; the box is [south, west, north, east]')

    resolved.box = box
  }

  if (geo.sort !== undefined && geo.sort !== false && geo.sort !== 'asc' && geo.sort !== 'desc')
    throw new TypeError(`[search] \`geo.sort\` is 'asc', 'desc' or false, got ${JSON.stringify(geo.sort)}`)

  const sort = geo.sort === false ? undefined : (geo.sort ?? (resolved.near ? 'asc' : undefined))

  if (sort) {
    if (!resolved.near)
      throw new TypeError('[search] sorting by distance needs `geo.near`, the point to measure from')

    resolved.sort = sort
  }

  if (geo.precisionKm != null) {
    if (!resolved.sort)
      throw new TypeError('[search] `geo.precisionKm` buckets the distance sort, so it needs one')

    resolved.precisionKm = positive('precisionKm', geo.precisionKm)
  }

  if (!resolved.radiusKm && !resolved.box && !resolved.sort)
    throw new TypeError('[search] `geo` needs `radiusKm`, `box` or a distance sort to do anything')

  return resolved
}

/** An object filter: `{ field: value }`, as opposed to engine syntax. */
export function isObjectFilter(filter: unknown): filter is Record<string, unknown> {
  return typeof filter === 'object' && filter !== null && !Array.isArray(filter)
}

/**
 * Field names go into a filter DSL as identifiers, so only identifier
 * characters (plus `.` for nested paths) are accepted. Without the check a key
 * like `"category';TRUNCATE INDEX;'"` closes the clause and injects its own.
 */
export const SAFE_FILTER_FIELD: RegExp = /^[a-z_]\w*(?:\.[a-z_]\w*)*$/i

export function assertSafeField(driver: SearchDriverName, field: string): void {
  if (!SAFE_FILTER_FIELD.test(field))
    throw new Error(`[search/${driver}] Refusing to build filter with unsafe field name: ${field}`)
}

/** `{ price: 'desc', name: 'asc' }` as `['price:desc', 'name:asc']`; strings pass through. */
export function sortToList(
  driver: SearchDriverName,
  sort: Readonly<Record<string, SearchSortDirection>>,
): `${string}:${SearchSortDirection}`[]
export function sortToList(driver: SearchDriverName, sort: SearchSort | undefined): string[]

export function sortToList(driver: SearchDriverName, sort: SearchSort | undefined): string[] {
  if (sort == null)
    return []
  if (typeof sort === 'string')
    return sort ? [sort] : []
  if (Array.isArray(sort))
    return sort.filter(Boolean)

  const rules: string[] = []

  for (const [field, direction] of Object.entries(sort)) {
    assertSafeField(driver, field)
    rules.push(`${field}:${String(direction).toLowerCase() === 'desc' ? 'desc' : 'asc'}`)
  }

  return rules
}
