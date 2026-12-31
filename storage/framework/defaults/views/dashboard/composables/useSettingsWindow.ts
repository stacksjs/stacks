import { defineStore, state } from '@stacksjs/stx'
import { settingsPanePath } from '@stacksjs/defaults/resources/functions/dashboard/settings-panes'

const historyKey = 'stacksSettingsIndex'
const lastIndexStorageKey = 'stacks-dashboard-settings-last-index'

function readStoredLastIndex(): number {
  try {
    if (typeof sessionStorage !== 'undefined') {
      const raw = Number(sessionStorage.getItem(lastIndexStorageKey))
      if (Number.isInteger(raw) && raw >= 0)
        return raw
    }
  }
  catch {}
  return 0
}

function writeStoredLastIndex(value: number): void {
  try {
    if (typeof sessionStorage !== 'undefined')
      sessionStorage.setItem(lastIndexStorageKey, String(value))
  }
  catch {}
}

export const useSettingsWindow = defineStore('dashboard-settings-window', () => {
  const query = state('')
  const activePath = state(settingsPanePath(typeof location === 'undefined' ? '/settings' : location.pathname))
  const browserNavOpen = state(false)
  const index = state(0)
  const lastIndex = state(readStoredLastIndex())
  let initialized = false
  let cleanupListeners: (() => void) | null = null

  function syncHistory(): void {
    const saved = history.state?.[historyKey]
    const isEntry = typeof saved === 'number'
    const next = isEntry ? saved : initialized ? index() + 1 : 0
    if (!isEntry)
      history.replaceState({ ...history.state, [historyKey]: next }, '')
    index.set(next)
    const nextLast = isEntry ? Math.max(lastIndex(), readStoredLastIndex(), next) : next
    lastIndex.set(nextLast)
    writeStoredLastIndex(nextLast)
    initialized = true
  }

  // The routed pane changes its STX setup on navigation. This listener
  // belongs to the settings window, so its chrome survives those swaps.
  function listen(): () => void {
    if (cleanupListeners)
      return cleanupListeners

    syncHistory()
    const onNavigate = (event: Event) => {
      const href = (event as CustomEvent<{ url?: string }>).detail?.url ?? location.href
      const next = settingsPanePath(new URL(href, location.href).pathname)
      if (next !== activePath())
        browserNavOpen.set(false)
      activePath.set(next)
    }
    const onPopOrShow = () => {
      activePath.set(settingsPanePath(location.pathname))
      syncHistory()
    }
    window.addEventListener('stx:navigate', onNavigate)
    window.addEventListener('stx:load', syncHistory)
    window.addEventListener('popstate', onPopOrShow)
    window.addEventListener('pageshow', onPopOrShow)
    cleanupListeners = () => {
      window.removeEventListener('stx:navigate', onNavigate)
      window.removeEventListener('stx:load', syncHistory)
      window.removeEventListener('popstate', onPopOrShow)
      window.removeEventListener('pageshow', onPopOrShow)
      cleanupListeners = null
    }
    return cleanupListeners
  }

  return { query, activePath, browserNavOpen, index, lastIndex, listen }
})
