import type { ColorMode, SidebarStyle } from './dashboard-preferences'
import { applyDashboardAppIcon, DEFAULT_DASHBOARD_APP_ICON, isDashboardAppIcon, type DashboardAppIcon } from './dashboard-app-icon'
import { APPEARANCE_STORAGE_KEY, DEFAULT_DASHBOARD_ANIMATION, isColorMode, isDashboardAnimation, resolvesToDark } from './dashboard-preferences'
import { applyDashboardPreferenceSeed, dashboardPreferenceSeed } from './dashboard-preferences-cache'
import { applyDashboardTheme, DEFAULT_DASHBOARD_THEMES, readDashboardThemes } from './dashboard-themes'

const root = document.documentElement
root.dataset.dashboardMotion = DEFAULT_DASHBOARD_ANIMATION
let themes = DEFAULT_DASHBOARD_THEMES
let colorMode: ColorMode = 'system'
let sidebar: SidebarStyle | undefined
let appIcon: DashboardAppIcon = DEFAULT_DASHBOARD_APP_ICON

try {
  const seed = dashboardPreferenceSeed()
  if (seed !== undefined)
    applyDashboardPreferenceSeed(window.localStorage, seed)
  themes = readDashboardThemes(window.localStorage)
  const saved = JSON.parse(window.localStorage.getItem(APPEARANCE_STORAGE_KEY) ?? '{}')
  if (isColorMode(saved?.colorMode))
    colorMode = saved.colorMode
  if (saved?.themeSidebarOverride === true && (saved.sidebarStyle === 'macos' || saved.sidebarStyle === 'arc'))
    sidebar = saved.sidebarStyle
  if (isDashboardAnimation(saved?.animation))
    root.dataset.dashboardMotion = saved.animation
  if (isDashboardAppIcon(saved?.appIcon))
    appIcon = saved.appIcon
}
catch {
  // Keep the defaults when the stored preferences cannot be read.
}

const systemDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false
applyDashboardAppIcon(document, appIcon)
applyDashboardTheme(root, themes, resolvesToDark(colorMode, systemDark) ? 'dark' : 'light', sidebar)

// Router options are read at startup. Settings uses a persistent window shell
// and immediate pane changes, including Back and Forward in that window.
if (document.currentScript?.hasAttribute('data-settings-router')) {
  const settingsWindow = window as Window & { STX_ROUTER_OPTIONS?: { viewTransitions?: boolean, routeFocus?: boolean, progress?: boolean } }
  settingsWindow.STX_ROUTER_OPTIONS = { ...settingsWindow.STX_ROUTER_OPTIONS, viewTransitions: false, routeFocus: false, progress: false }
}
