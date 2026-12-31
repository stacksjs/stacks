import type { DashboardPreferences, DashboardPreferencesResponse } from './dashboard-preferences'
import { APPEARANCE_STORAGE_KEY, parseDashboardPreferences, PREFERENCE_GROUPS } from './dashboard-preferences'
import { DASHBOARD_THEME_STORAGE_KEY } from './dashboard-themes'

export const PREFERENCE_SCOPE_KEY = 'stacks-dashboard-preference-scope'
const PENDING_KEY = 'stacks-dashboard-preference-pending'

const groupKeys = {
  appearance: APPEARANCE_STORAGE_KEY,
  themes: DASHBOARD_THEME_STORAGE_KEY,
  onboarding: 'stacks-dashboard-onboarding',
} as const

export function preferenceStorage(): Storage | undefined {
  try { return typeof window === 'undefined' ? undefined : window.localStorage }
  catch { return undefined }
}

export function dashboardPreferenceSeed(): DashboardPreferencesResponse | null | undefined {
  return (globalThis as typeof globalThis & { __stacksDashboardPreferenceSeed?: DashboardPreferencesResponse | null }).__stacksDashboardPreferenceSeed
}

export function readPreferenceCache(storage: Storage): DashboardPreferences {
  const values: DashboardPreferences = {}

  for (const group of PREFERENCE_GROUPS) {
    try {
      const item = storage.getItem(groupKeys[group])
      if (item !== null)
        Object.assign(values, parseDashboardPreferences({ [group]: JSON.parse(item) }))
    }
    catch {
      // A browser can contain a value saved by an older dashboard.
    }
  }

  return values
}

export function writePreferenceCache(storage: Storage, preferences: DashboardPreferences): void {
  for (const group of PREFERENCE_GROUPS) {
    const value = preferences[group]
    if (value === undefined) storage.removeItem(groupKeys[group])
    else {
      const json = JSON.stringify(value)
      if (storage.getItem(groupKeys[group]) !== json)
        storage.setItem(groupKeys[group], json)
    }
  }
}

export function readPreferenceQueue(storage: Storage, scope: string): { preferences: DashboardPreferences, initialize: boolean } {
  try {
    const pending = JSON.parse(storage.getItem(PENDING_KEY) ?? 'null')
    if (pending?.scope === scope)
      return { preferences: parseDashboardPreferences(pending.preferences), initialize: pending.initialize === true }
  }
  catch {
    // Treat a damaged queue as empty.
  }

  return { preferences: {}, initialize: false }
}

export function readPendingPreferences(storage: Storage, scope: string): DashboardPreferences {
  return readPreferenceQueue(storage, scope).preferences
}

export function writePendingPreferences(storage: Storage, scope: string, preferences: DashboardPreferences, initialize = false): void {
  if (!Object.keys(preferences).length) storage.removeItem(PENDING_KEY)
  else storage.setItem(PENDING_KEY, JSON.stringify({ scope, preferences, initialize }))
}

export function acknowledgeDashboardPreferences(storage: Storage, scope: string, sent: DashboardPreferences): DashboardPreferences {
  const queued = readPreferenceQueue(storage, scope)

  for (const group of PREFERENCE_GROUPS) {
    if (JSON.stringify(queued.preferences[group]) === JSON.stringify(sent[group]))
      delete queued.preferences[group]
  }
  // A different account may have taken over the cache in another tab.
  if (storage.getItem(PREFERENCE_SCOPE_KEY) === scope)
    writePendingPreferences(storage, scope, queued.preferences, queued.initialize)
  return queued.preferences
}

/** Called synchronously from the theme bootstrap before either layout paints. */
export function applyDashboardPreferenceSeed(storage: Storage, seed: DashboardPreferencesResponse | null): void {
  const previous = storage.getItem(PREFERENCE_SCOPE_KEY)

  if (!seed) {
    if (previous !== null) {
      writePreferenceCache(storage, {})
      storage.removeItem(PENDING_KEY)
      storage.removeItem(PREFERENCE_SCOPE_KEY)
    }

    return
  }

  const legacy = previous === null ? readPreferenceCache(storage) : {}
  if (Object.keys(legacy).length && !Object.keys(seed.preferences).length)
    writePendingPreferences(storage, seed.scope, legacy, true)
  else if (previous !== seed.scope)
    storage.removeItem(PENDING_KEY)
  storage.setItem(PREFERENCE_SCOPE_KEY, seed.scope)
  writePreferenceCache(storage, { ...seed.preferences, ...readPendingPreferences(storage, seed.scope) })
}
