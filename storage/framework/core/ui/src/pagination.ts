/**
 * Pagination view helpers (stacksjs/stacks#1909, P5 from #1910).
 *
 * Pure functions consumed by the `<Pagination>` stx component
 * (`defaults/resources/components/Pagination.stx`). Extracted here so
 * the page-sequence + URL-templating logic is unit-testable independent
 * of the stx render pipeline, and so apps that want to roll their own
 * pagination UI can reuse the same algorithms.
 *
 * The functions operate on the canonical paginator shapes from
 * `@stacksjs/orm` (Paginator / SimplePaginator / CursorPaginator), but
 * accept any duck-typed object with the right fields so callers don't
 * need a runtime import dependency on the orm module just to format
 * page numbers.
 */

export type PageSequenceItem = number | '…'

export type PaginatorVariant = 'full' | 'simple' | 'cursor' | 'unknown'

/**
 * Subset of {@link Paginator} fields that the view-side helpers actually
 * touch. Keeping this minimal keeps the helper decoupled from the orm.
 */
export interface PaginatorView {
  current_page?: number
  last_page?: number
  prev_page_url?: string | null
  next_page_url?: string | null
  first_page_url?: string
  last_page_url?: string
}

/**
 * Build the page-number sequence for a full paginator, inserting an
 * ellipsis placeholder (`'…'`) for the gap between page 1 / the
 * current-page window / the last page.
 *
 * Examples (window=2):
 *
 *   current=5, last=12  → [1, '…', 3, 4, 5, 6, 7, '…', 12]
 *   current=1, last=3   → [1, 2, 3]                 (window covers all)
 *   current=1, last=1   → []                        (single page → no UI)
 *   current=5, last=5   → [1, 2, 3, 4, 5]           (last is current, no trailing ellipsis)
 *
 * Always anchors the sequence with `1` and `last_page` (when they
 * exist and differ from the current window) so users always have a
 * "jump to start" / "jump to end" affordance.
 *
 * @param current   1-indexed current page
 * @param last      1-indexed last page (`Paginator.last_page`)
 * @param window    Number of neighbors on EACH side of `current` to
 *                  show before the ellipsis kicks in. Default 2 gives
 *                  the canonical compact shape.
 */
export function buildPageSequence(
  current: number,
  last: number,
  window: number = 2,
): PageSequenceItem[] {
  if (!Number.isFinite(last)) return []

  const totalPages = Math.floor(last)
  if (totalPages <= 1) return []

  const safeWindow = Number.isFinite(window) ? Math.max(0, Math.floor(window)) : 2
  const safeCurrent = Number.isFinite(current)
    ? Math.min(totalPages, Math.max(1, Math.floor(current)))
    : 1
  const out: PageSequenceItem[] = []
  // Window bounds, clamped to [2, totalPages-1] so we don't double-emit 1 or last.
  const lo = Math.max(2, safeCurrent - safeWindow)
  const hi = Math.min(totalPages - 1, safeCurrent + safeWindow)
  out.push(1)
  // Only emit the leading ellipsis when the gap is >1 page wide; a gap of
  // exactly 1 (e.g. lo=3, hiding only page 2) is just shown as the real
  // page number — the ellipsis would be wider on screen than the digit it
  // replaces, and clicking it does nothing.
  if (lo === 3) out.push(2)
  else if (lo > 3) out.push('…')
  for (let i = lo; i <= hi; i++) out.push(i)
  // Symmetric for the trailing side.
  if (hi === totalPages - 2) out.push(totalPages - 1)
  else if (hi < totalPages - 2) out.push('…')
  out.push(totalPages)
  return out
}

/**
 * Compute the URL for a specific page number, re-templating the
 * `page=N` parameter on whichever existing paginator URL is present.
 * Preserves all other query params (search filters, sort, etc.) — the
 * URLs filled in by `enrichPaginatorUrls()` (P2) already carry them,
 * so the re-template just swaps the page number.
 *
 * Falls back to `?page=N` when no template URL is available — covers
 * the case where the paginator was built outside a request scope (CLI
 * / queue / cron) and rendered via a non-default view; produces a
 * relative link that still works against the active page.
 */
export function urlForPage(view: PaginatorView, page: number): string {
  const template = view.next_page_url || view.prev_page_url || view.first_page_url || view.last_page_url

  if (template) {
    const hashIndex = template.indexOf('#')
    const base = hashIndex === -1 ? template : template.slice(0, hashIndex)
    const hash = hashIndex === -1 ? '' : template.slice(hashIndex)
    const queryIndex = base.indexOf('?')
    if (queryIndex === -1) return `${base}?page=${page}${hash}`

    // Keep other parameters byte-for-byte, including nested URLs and repeated filters.
    const params: string[] = []
    let replaced = false

    for (const field of base.slice(queryIndex + 1).split('&')) {
      if (field === 'page' || field.startsWith('page=')) {
        if (!replaced) params.push(`page=${page}`)
        replaced = true
      }
      else if (field) params.push(field)
    }

    if (!replaced) params.push(`page=${page}`)
    return `${base.slice(0, queryIndex)}?${params.join('&')}${hash}`
  }

  return `?page=${page}`
}

/**
 * Classify a paginator instance by shape so the view picks the right
 * UI variant. Returns one of `'full'` / `'simple'` / `'cursor'` based
 * on which fields are present. This mirrors `isPaginator` /
 * `isSimplePaginator` / `isCursorPaginator` in `@stacksjs/orm` but
 * lives here so the view layer doesn't need to import the orm.
 */
export function paginatorVariant(p: unknown): PaginatorVariant {
  if (p === null || typeof p !== 'object' || Array.isArray(p)) return 'unknown'

  const v = p as Record<string, unknown>
  if ('next_cursor' in v) return 'cursor'
  if ('total' in v && 'last_page' in v) return 'full'
  if ('current_page' in v && 'per_page' in v) return 'simple'

  return 'unknown'
}
