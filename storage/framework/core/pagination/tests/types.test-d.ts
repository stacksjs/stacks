import type {
  AnyPaginator,
  CursorPaginator,
  CursorValue,
  FullPaginationLinks,
  Paginator,
  SimplePaginationLinks,
  SimplePaginator,
} from '../src'
import { buildPaginationLinks, deserializeCursor, serializeCursor, withPaginationUrls } from '../src'

const cursorInput: CursorValue = { id: 42 }
const nonNullCursor: string = serializeCursor(cursorInput)
const nullCursor: null = serializeCursor(null)
const undefCursor: null = serializeCursor(undefined)
const decodedNull: null = deserializeCursor(null)
const decodedUndef: null = deserializeCursor(undefined)

export function checkPaginatorLinkNarrowing(
  full: Paginator<{ id: number }>,
  simple: SimplePaginator<{ id: number }>,
  cursor: CursorPaginator<{ id: number }>,
): void {
  const anyPage: AnyPaginator<{ id: number }> = full
  const fullLinks: FullPaginationLinks = buildPaginationLinks(full, {
    baseUrl: '/users',
    query: { status: 'active', page: 1 } as const,
  })
  const firstUrl: string = fullLinks.first_page_url
  const lastUrl: string = fullLinks.last_page_url

  const simpleLinks: SimplePaginationLinks = buildPaginationLinks(simple, '/users')
  const cursorLinks: SimplePaginationLinks = buildPaginationLinks(cursor, '/users')

  const hydratedFull = withPaginationUrls(full, '/users')
  const hydratedFirst: string = hydratedFull.first_page_url
  const hydratedPath: string = hydratedFull.path
  const hydratedPrev: string | null = hydratedFull.prev_page_url

  const hydratedSimple = withPaginationUrls(simple, '/users')
  const simplePath: string = hydratedSimple.path

  void [
    anyPage,
    nonNullCursor,
    nullCursor,
    undefCursor,
    decodedNull,
    decodedUndef,
    firstUrl,
    lastUrl,
    simpleLinks,
    cursorLinks,
    hydratedFirst,
    hydratedPath,
    hydratedPrev,
    simplePath,
  ]
}
