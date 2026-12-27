import type { CursorPaginator, FullPaginationLinks, Paginator, SimplePaginationLinks, SimplePaginator } from '../src'
import { buildPaginationLinks, serializeCursor, withPaginationUrls } from '../src'

const nonNullCursor: string = serializeCursor({ id: 42 })
const nullCursor: null = serializeCursor(null)
const undefCursor: null = serializeCursor(undefined)

export function checkPaginatorLinkNarrowing(
  full: Paginator<{ id: number }>,
  simple: SimplePaginator<{ id: number }>,
  cursor: CursorPaginator<{ id: number }>,
): void {
  const fullLinks: FullPaginationLinks = buildPaginationLinks(full, '/users')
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

  void [nonNullCursor, nullCursor, undefCursor, firstUrl, lastUrl, simpleLinks, cursorLinks, hydratedFirst, hydratedPath, hydratedPrev, simplePath]
}
