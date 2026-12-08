/**
 * Global keyboard shortcuts for the dashboard shell (`layouts/default.stx`).
 *
 * Kept in a dedicated module so layout templates stay free of raw DOM globals
 * and every shortcut rule can be unit-tested in isolation.
 */
export interface DashboardShortcutItem {
  keys: string[]
  description: string
}

export interface DashboardShortcutGroup {
  title: string
  items: DashboardShortcutItem[]
}

export const DASHBOARD_SHORTCUT_GROUPS: DashboardShortcutGroup[] = [
  {
    title: 'General',
    items: [
      { keys: ['Cmd/Ctrl', 'K'], description: 'Open command palette' },
      { keys: ['/'], description: 'Focus search palette' },
      { keys: ['Cmd/Ctrl', ','], description: 'Open dashboard settings' },
      { keys: ['?'], description: 'Show keyboard shortcuts' },
      { keys: ['Esc'], description: 'Close dialog or exit sidebar reorder mode' },
    ],
  },
  {
    title: 'Go to (press g, then key)',
    items: [
      { keys: ['g', 'h'], description: 'Go to Home' },
      { keys: ['g', 'd'], description: 'Go to Deployments' },
      { keys: ['g', 'l'], description: 'Go to Logs' },
      { keys: ['g', 's'], description: 'Go to Settings' },
    ],
  },
]

export interface DashboardShortcutActions {
  openSearch: () => void
  openHelp: () => void
  openSettings: () => boolean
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
    if (el.closest('input, textarea, select, [contenteditable="true"], .cm-editor, [data-code-editor], dialog[open]'))
      return true
  }
  return false
}

export function createDashboardShortcutHandler(actions: DashboardShortcutActions) {
  let pendingChord: { key: string, at: number } | null = null
  const now = actions.now ?? (() => Date.now())

  function reset(): void {
    pendingChord = null
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing)
      return

    if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key === ',') {
      if (actions.openSettings())
        event.preventDefault()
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

    if (event.metaKey || event.ctrlKey || event.altKey) {
      reset()
      return
    }

    if (isShortcutEditableTarget(event.target)) {
      reset()
      return
    }

    const key = event.key
    const lower = key.toLowerCase()

    if (pendingChord && pendingChord.key === 'g' && now() - pendingChord.at <= CHORD_WINDOW_MS) {
      reset()
      const href = GO_TARGETS[lower]
      if (href) {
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
