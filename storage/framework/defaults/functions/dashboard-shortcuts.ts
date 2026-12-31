/**
 * Global keyboard shortcuts for the dashboard shell (`layouts/default.stx`).
 *
 * Kept in a dedicated module so layout templates stay free of raw DOM globals
 * and every shortcut rule can be unit-tested in isolation.
 */
export interface DashboardShortcutItem {
  keys: string[]
  description: string
  href?: string
}

export interface DashboardShortcutGroup {
  title: string
  items: DashboardShortcutItem[]
}

const primaryKeys = ['Cmd/Ctrl']
const alternateKeys = ['Alt', 'Shift']

const DASHBOARD_BINDINGS = {
  search: { modifiers: primaryKeys, key: 'K', description: 'Open command palette' },
  settings: { modifiers: primaryKeys, key: ',', description: 'Open dashboard settings' },
  theme: { modifiers: alternateKeys, key: 'L', description: 'Switch light or dark mode' },
  sidebar: { modifiers: alternateKeys, key: 'B', description: 'Collapse or expand the sidebar' },
}

type DashboardBinding = keyof typeof DASHBOARD_BINDINGS

export const DASHBOARD_ONBOARDING_SHORTCUTS = Object.values(DASHBOARD_BINDINGS).map(({ modifiers, key, description }) => {
  const keys = [...modifiers, key]
  return { keys, label: keys.join(' + '), description }
})

export function matchesDashboardShortcut(event: KeyboardEvent, name: DashboardBinding): boolean {
  const { key, modifiers } = DASHBOARD_BINDINGS[name]
  const primary = modifiers.includes('Cmd/Ctrl')

  if ((event.metaKey || event.ctrlKey) !== primary
    || event.altKey !== modifiers.includes('Alt') || event.shiftKey !== modifiers.includes('Shift'))
    return false
  // Option can produce an accented character on a Mac. The physical letter
  // still names the announced binding for this modifier combination.
  const eventKey = typeof event.key === 'string' ? event.key : ''
  return eventKey.toUpperCase() === key || (event.altKey && event.code === `Key${key}`)
}

export const DASHBOARD_SHORTCUT_GROUPS: DashboardShortcutGroup[] = [
  {
    title: 'General',
    items: [
      ...DASHBOARD_ONBOARDING_SHORTCUTS,
      { keys: ['/'], description: 'Focus search palette' },
      { keys: ['?'], description: 'Show keyboard shortcuts' },
      { keys: ['Esc'], description: 'Close dialog or exit sidebar reorder mode' },
    ],
  },
  {
    title: 'Go to (press g, then key)',
    items: [
      { keys: ['g', 'h'], description: 'Go to Home', href: '/' },
      { keys: ['g', 'd'], description: 'Go to Deployments', href: '/deployments' },
      { keys: ['g', 'l'], description: 'Go to Logs', href: '/logs' },
      { keys: ['g', 's'], description: 'Go to Settings', href: '/settings' },
    ],
  },
]

export function filterDashboardShortcutGroups(availablePaths?: readonly string[]): DashboardShortcutGroup[] {
  if (!availablePaths)
    return DASHBOARD_SHORTCUT_GROUPS

  const allowed = new Set(availablePaths)
  return DASHBOARD_SHORTCUT_GROUPS
    .map(group => ({
      ...group,
      items: group.items.filter(item => !item.href || item.href === '/' || allowed.has(item.href)),
    }))
    .filter(group => group.items.length > 0)
}

export interface DashboardShortcutActions {
  openSearch: () => void
  openHelp: () => void
  openSettings: () => boolean
  /** The settings page this panel has. Defaults to the project's. */
  settingsHref?: string
  toggleColorMode?: () => void
  toggleSidebar?: () => void
  /** True when the native Craft menu already handles Cmd/Ctrl+, so the web listener should not double-fire. */
  isSettingsShortcutHandledByNative?: () => boolean
  /** Optional list of available dashboard paths used to suppress unavailable `g <key>` targets. */
  availablePaths?: readonly string[]
  isReordering: () => boolean
  exitReorderMode: () => void
  isHelpOpen: () => boolean
  closeHelp: () => void
  navigate: (href: string) => void
  now?: () => number
}

const CHORD_WINDOW_MS = 900

const GO_TARGETS: Record<string, string> = {
  h: '/',
  d: '/deployments',
  l: '/logs',
  s: '/settings',
}

export function isShortcutEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object')
    return false

  const el = target as {
    tagName?: string
    isContentEditable?: boolean
    closest?: (selector: string) => unknown
  }
  const tag = (el.tagName || '').toUpperCase()
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT')
    return true
  if (el.isContentEditable)
    return true

  if (typeof el.closest === 'function') {
    if (el.closest('input, textarea, select, [contenteditable="true"], .cm-editor, [data-code-editor], dialog[open], [data-dashboard-overlay], .dashboard-mobile-sidebar-open'))
      return true
  }

  return false
}

function hasBlockingDashboardOverlay(): boolean {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function')
    return false

  return Boolean(document.querySelector('dialog[open], .dashboard-mobile-sidebar-open'))
}

export function createDashboardShortcutHandler(actions: DashboardShortcutActions) {
  let pendingChord: { key: string, at: number } | null = null
  const now = actions.now ?? (() => Date.now())
  const allowedPaths = actions.availablePaths ? new Set(actions.availablePaths) : null

  function reset(): void {
    pendingChord = null
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing)
      return

    if (matchesDashboardShortcut(event, 'settings')) {
      if (!actions.isSettingsShortcutHandledByNative?.()) {
        event.preventDefault()
        if (!actions.openSettings())
          actions.navigate(actions.settingsHref ?? '/settings')
      }

      reset()
      return
    }

    if (event.key === 'Escape') {
      reset()

      if (actions.isHelpOpen()) {
        event.preventDefault()
        actions.closeHelp()
        return
      }

      if (actions.isReordering()) {
        event.preventDefault()
        actions.exitReorderMode()
      }

      return
    }

    const alternateAction = matchesDashboardShortcut(event, 'theme')
      ? actions.toggleColorMode
      : matchesDashboardShortcut(event, 'sidebar') ? actions.toggleSidebar : undefined

    if (alternateAction) {
      reset()

      if (!event.repeat && !isShortcutEditableTarget(event.target) && !hasBlockingDashboardOverlay()) {
        event.preventDefault()
        alternateAction()
      }

      return
    }

    if (event.metaKey || event.ctrlKey || event.altKey) {
      reset()
      return
    }

    if (isShortcutEditableTarget(event.target) || hasBlockingDashboardOverlay()) {
      reset()
      return
    }

    const key = typeof event.key === 'string' ? event.key : ''
    if (!key)
      return

    const lower = key.toLowerCase()

    if (pendingChord && pendingChord.key === 'g' && now() - pendingChord.at <= CHORD_WINDOW_MS) {
      reset()
      const href = GO_TARGETS[lower]

      if (href && (!allowedPaths || href === '/' || allowedPaths.has(href))) {
        event.preventDefault()

        if (href === '/settings') {
          if (!actions.openSettings())
            actions.navigate(href)
        }
        else {
          actions.navigate(href)
        }

        return
      }
    }
    else {
      reset()
    }

    if (key === '/' && !event.shiftKey) {
      event.preventDefault()
      actions.openSearch()
      return
    }

    if (key === '?') {
      event.preventDefault()
      actions.openHelp()
      return
    }

    if (lower === 'g' && !event.shiftKey)
      pendingChord = { key: 'g', at: now() }
  }

  return { handleKeydown, reset }
}
