import { APPEARANCE_STORAGE_KEY, DEFAULT_DASHBOARD_ANIMATION, isDashboardAnimation } from './dashboard-preferences'
import { applyDashboardPreferenceSeed, dashboardPreferenceSeed } from './dashboard-preferences-cache'
import { applyDashboardTheme, readDashboardThemes, resolveDashboardTheme } from './dashboard-themes'

const root = document.documentElement
root.dataset.dashboardMotion = DEFAULT_DASHBOARD_ANIMATION
try {
  const seed = dashboardPreferenceSeed()
  if (seed !== undefined)
    applyDashboardPreferenceSeed(window.localStorage, seed)
  const { active, installed } = readDashboardThemes(window.localStorage)
  applyDashboardTheme(root, resolveDashboardTheme(active, installed))
}
catch {
  // The browser can refuse access to localStorage itself.
  applyDashboardTheme(root)
}

try {
  const { animation } = JSON.parse(window.localStorage.getItem(APPEARANCE_STORAGE_KEY) ?? '{}')
  if (isDashboardAnimation(animation))
    root.dataset.dashboardMotion = animation
}
catch {
  // Keep Natural when stored appearance cannot be read.
}

// Router options are read at startup. Settings uses a persistent window shell
// and immediate pane changes, including Back and Forward in that window.
if (document.currentScript?.hasAttribute('data-settings-router')) {
  const settingsWindow = window as Window & { STX_ROUTER_OPTIONS?: { viewTransitions?: boolean, routeFocus?: boolean, progress?: boolean } }
  settingsWindow.STX_ROUTER_OPTIONS = { ...settingsWindow.STX_ROUTER_OPTIONS, viewTransitions: false, routeFocus: false, progress: false }
}
