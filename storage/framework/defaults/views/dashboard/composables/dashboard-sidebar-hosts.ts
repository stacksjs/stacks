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
