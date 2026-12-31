export const DASHBOARD_APP_ICON_OPTIONS = [
  { id: 'app', label: 'Your app’s icon' },
  { id: 'glacier', label: 'Glacier' },
  { id: 'midnight', label: 'Midnight' },
] as const

export type DashboardAppIcon = typeof DASHBOARD_APP_ICON_OPTIONS[number]['id']
export const DEFAULT_DASHBOARD_APP_ICON: DashboardAppIcon = 'app'

export function isDashboardAppIcon(value: unknown): value is DashboardAppIcon {
  return DASHBOARD_APP_ICON_OPTIONS.some(icon => icon.id === value)
}

export function dashboardAppIconUrl(icon: DashboardAppIcon): string {
  const path = '/__deps/dashboard-app-icon.png'
  return icon === DEFAULT_DASHBOARD_APP_ICON ? path : `${path}?icon=${icon}`
}

export function applyDashboardAppIcon(document: Document, icon: DashboardAppIcon): void {
  const url = dashboardAppIconUrl(icon)

  for (const link of document.querySelectorAll<HTMLLinkElement>('link[data-dashboard-app-icon]')) {
    if (link.getAttribute('href') === url) continue

    link.type = 'image/png'
    link.href = url
  }
}
