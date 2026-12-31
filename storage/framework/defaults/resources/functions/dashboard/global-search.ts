/**
 * The event `GlobalSearch.stx` opens on.
 *
 * The palette is mounted once by the dashboard layout; a page that wants to
 * offer search (the 404 page's "Search" button) has no handle on it, so it
 * asks through the window instead.
 */
export const OPEN_GLOBAL_SEARCH_EVENT = 'stacks:open-global-search'

/** Open the dashboard's search palette from anywhere on the page. */
export function openGlobalSearch(): void {
  if (typeof globalThis.dispatchEvent !== 'function')
    return

  globalThis.dispatchEvent(new Event(OPEN_GLOBAL_SEARCH_EVENT))
}
