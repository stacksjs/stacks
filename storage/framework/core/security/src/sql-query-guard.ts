const SAFE_SQL_IDENT_RE = /^[a-z_][a-z0-9_]{0,63}$/i

export function assertSafeSqlIdentifier(identifier: string, label = 'identifier'): string {
  const trimmed = identifier.trim()
  if (!SAFE_SQL_IDENT_RE.test(trimmed)) {
    throw new Error(`Unsafe SQL ${label}: ${identifier}`)
  }

  return trimmed
}

export function resolveSafeOrderBy(
  rawColumn: string | null | undefined,
  rawDirection: string | null | undefined,
  allowedColumns: readonly string[],
  defaultColumn?: string,
): { column: string, direction: 'asc' | 'desc' } {
  const safeAllowed = allowedColumns.map(c => assertSafeSqlIdentifier(c, 'column'))
  const fallback = defaultColumn ? assertSafeSqlIdentifier(defaultColumn, 'defaultColumn') : safeAllowed[0]
  if (!fallback) throw new Error('allowedColumns must not be empty')

  const requested = (rawColumn ?? '').trim()
  const column = safeAllowed.includes(requested) ? requested : fallback
  const dir = (rawDirection ?? 'desc').trim().toLowerCase() === 'asc' ? 'asc' : 'desc'
  return { column, direction: dir }
}

export function resolveSafePagination(input: {
  page?: unknown
  perPage?: unknown
  defaultPerPage?: number
  maxPerPage?: number
  maxPage?: number
}): { page: number, perPage: number, offset: number } {

  const maxPerPage = Math.max(1, input.maxPerPage ?? 100)
  const defaultPerPage = Math.min(maxPerPage, Math.max(1, input.defaultPerPage ?? 25))
  const maxPage = Math.max(1, input.maxPage ?? 10_000)

  const parsedPage = Number(input.page)
  const page = Number.isFinite(parsedPage) ? Math.max(1, Math.min(maxPage, Math.floor(parsedPage))) : 1

  const parsedPer = Number(input.perPage)
  const perPage = Number.isFinite(parsedPer) && parsedPer > 0
    ? Math.max(1, Math.min(maxPerPage, Math.floor(parsedPer)))
    : defaultPerPage

  return {
    page,
    perPage,
    offset: (page - 1) * perPage,
  }
}
