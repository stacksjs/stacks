/**
 * A native dashboard has one sidebar and two places to mount it. On a
 * client-side transition STX can replace the dashboard chrome, so browser
 * events must read the hosts in the live layout instead of holding page refs
 * to the layout that installed the handler.
 */
export function dashboardSidebarHosts(root: ParentNode = document): {
  home: HTMLElement | null
  drawer: HTMLElement | null
} {
  return {
    home: root.querySelector<HTMLElement>('[data-dashboard-web-sidebar]'),
    drawer: root.querySelector<HTMLElement>('[data-dashboard-mobile-sidebar]'),
  }
}

export function escapeCssSelectorValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
    return CSS.escape(value)

  return value.replace(/["\\]/g, '\\$&')
}

/**
 * Open a collapsed row so the page nested under it shows in the sidebar.
 *
 * The chevron sits inside the row's own link. While the Sidebar is mounting
 * nothing answers a click on it yet, so the browser followed that link: opening
 * `/jobs/history` landed on `/jobs`. The link is held here for the length of the
 * click, and a row nobody opened is marked open for the Sidebar to read as it
 * mounts.
 */
export function expandSidebarRow(row: HTMLElement): void {
  if (row.dataset.expanded !== 'false')
    return

  const holdLink = (event: Event) => event.preventDefault()
  row.addEventListener('click', holdLink)
  row.querySelector<HTMLElement>('[data-sidebar-disclosure]')?.click()
  row.removeEventListener('click', holdLink)
  if (row.dataset.expanded === 'false')
    row.dataset.expanded = 'true'
}

export function dispatchCloseMobileSidebar(): void {
  if (typeof window !== 'undefined')
    window.dispatchEvent(new CustomEvent('stacks:close-mobile-sidebar'))
}

export function toggleDashboardSidebar(): void {
  const pane = dashboardSidebarHosts().home?.querySelector('[data-stx-sidebar]')
  const owner = pane?.closest('[data-stx-scope]') as (HTMLElement & {
    __stx_exposed?: { toggle?: () => void }
  }) | null
  owner?.__stx_exposed?.toggle?.()
}
