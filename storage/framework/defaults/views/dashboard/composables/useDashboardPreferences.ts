import type { DashboardPreferences, DashboardPreferencesResponse, OnboardingPreferences } from './dashboard-preferences'
import { defineStore, state } from '@stacksjs/stx'
import { dashboardApi, DashboardApiError } from '../../../functions/dashboard-api'
import { pushToast } from '../../../functions/toasts'
import { PREFERENCE_GROUPS } from './dashboard-preferences'
import {
  acknowledgeDashboardPreferences,
  applyDashboardPreferenceSeed,
  dashboardPreferenceSeed,
  PREFERENCE_SCOPE_KEY,
  preferenceStorage,
  readPreferenceCache,
  readPreferenceQueue,
  writePendingPreferences,
  writePreferenceCache,
} from './dashboard-preferences-cache'

const ENDPOINT = '/api/dashboard/preferences'
export const DASHBOARD_PREFERENCES_CHANGED = 'stacks:dashboard-preferences-changed'

export const dashboardPreferences = defineStore('dashboard-preferences', () => {
  const storage = preferenceStorage()
  const seed = dashboardPreferenceSeed()
  const initial = storage ? readPreferenceCache(storage) : seed?.preferences ?? {}
  const onboarding = state(initial.onboarding)
  const ready = state(seed !== undefined && seed !== null)
  let scope = seed?.scope ?? storage?.getItem(PREFERENCE_SCOPE_KEY) ?? undefined
  const initialQueue = storage && scope ? readPreferenceQueue(storage, scope) : { preferences: {}, initialize: false }
  let pending = initialQueue.preferences
  let initialize = initialQueue.initialize
  let running: Promise<void> | undefined
  let pendingRefresh = false
  let retry: ReturnType<typeof setTimeout> | undefined
  let failures = 0
  let epoch = 0
  let started = false
  let switching = false

  function apply(preferences: DashboardPreferences): void {
    if (storage) writePreferenceCache(storage, preferences)
    onboarding.set(preferences.onboarding)
    window.dispatchEvent(new CustomEvent(DASHBOARD_PREFERENCES_CHANGED, { detail: preferences }))
  }

  function savePending(): void {
    if (storage && scope && storage.getItem(PREFERENCE_SCOPE_KEY) === scope) {
      const existing = readPreferenceQueue(storage, scope)
      writePendingPreferences(storage, scope, { ...existing.preferences, ...pending }, initialize)
    }
  }

  async function sync(refresh: boolean): Promise<void> {
    if (switching) return

    if (running) {
      if (refresh)
        pendingRefresh = true
      return running
    }

    const attempt = epoch
    running = Promise.resolve().then(() => synchronize(refresh, attempt))
    return running
  }

  async function synchronize(refresh: boolean, attempt: number): Promise<void> {
    let lastSent: DashboardPreferences | undefined

    try {
      if (attempt !== epoch || switching) return

      if (refresh || !scope) {
        const value = await dashboardApi<DashboardPreferencesResponse>(ENDPOINT, { timeoutMs: 5000 })
        if (attempt !== epoch) return

        if (storage && scope !== value.scope) {
          applyDashboardPreferenceSeed(storage, value)
          const queued = readPreferenceQueue(storage, value.scope)
          const unscoped = scope === undefined && Object.keys(pending).length > 0 ? pending : {}
          pending = { ...queued.preferences, ...unscoped }
          initialize = queued.initialize && !Object.keys(unscoped).length
        }

        scope = value.scope
        if (Object.keys(pending).length) savePending()
        const cached = storage ? readPreferenceQueue(storage, scope).preferences : {}
        apply({ ...value.preferences, ...cached, ...pending })
        ready.set(true)
      }

      while (scope && Object.keys(pending).length) {
        const sent = pending
        lastSent = sent
        const saved = await dashboardApi<DashboardPreferencesResponse>(ENDPOINT, {
          method: 'PATCH',
          timeoutMs: 5000,
          body: { scope, preferences: sent, ...(initialize ? { initialize: true } : {}) },
        })
        lastSent = undefined
        if (attempt !== epoch) return

        const remaining = { ...pending }

        for (const group of PREFERENCE_GROUPS) {
          if (JSON.stringify(remaining[group]) === JSON.stringify(sent[group]))
            delete remaining[group]
        }

        pending = remaining
        initialize = false
        const cached = storage ? acknowledgeDashboardPreferences(storage, scope, sent) : {}
        if (!storage || storage.getItem(PREFERENCE_SCOPE_KEY) === scope)
          apply({ ...saved.preferences, ...cached, ...pending })
      }

      failures = 0
    }
    catch (error) {
      if (attempt !== epoch) return

      if (error instanceof DashboardApiError && error.status === 401) {
        if (storage) applyDashboardPreferenceSeed(storage, null)
        scope = undefined
        pending = {}
        // An expired session has no onboarding decision. Stop the route effect
        // before clearing the previous operator’s onboarding preference.
        ready.set(false)
        apply({})
        return
      }

      if (error instanceof DashboardApiError && error.status === 409) {
        scope = undefined
        // Preserve edits added while the conflicting PATCH was in flight.
        if (lastSent) {
          const remaining = { ...pending }

          for (const group of PREFERENCE_GROUPS) {
            if (JSON.stringify(remaining[group]) === JSON.stringify(lastSent[group]))
              delete remaining[group]
          }

          pending = remaining
        }
        else {
          pending = {}
        }

        initialize = false
        pendingRefresh = true
      }

      failures++
      if (failures === 3 && Object.keys(pending).length)
        pushToast('warning', 'Dashboard preferences are saved on this device. We’ll keep trying to sync them.')
      retry = setTimeout(() => { void sync(refresh) }, Math.min(300_000, 1000 * 2 ** Math.min(failures, 9)))
    }
    finally {
      running = undefined

      if (!switching && (attempt !== epoch || pendingRefresh)) {
        pendingRefresh = false
        void sync(true)
      }
    }
  }

  function start(): void {
    if (started || typeof window === 'undefined') return

    started = true
    window.addEventListener('online', () => {
      clearTimeout(retry)
      void sync(true)
    })
    window.addEventListener('focus', () => { void sync(true) })
    window.addEventListener('stacks:auth-changing', () => {
      switching = true
      epoch++
      clearTimeout(retry)
    })
    window.addEventListener('stacks:auth-changed', () => {
      switching = false
      if (running)
        pendingRefresh = true
      else
        void sync(true)
    })
    window.addEventListener('storage', (event) => {
      if (storage && (event.key === 'stacks-dashboard-onboarding' || event.key === null))
        onboarding.set(readPreferenceCache(storage).onboarding)
    })
    void sync(seed == null)
  }

  function save<K extends keyof DashboardPreferences>(group: K, value: NonNullable<DashboardPreferences[K]>): Promise<void> | undefined {
    if (typeof window === 'undefined') return

    start()
    pending = { ...pending, [group]: value }
    initialize = false
    savePending()

    if (group === 'onboarding') {
      if (storage) writePreferenceCache(storage, { ...readPreferenceCache(storage), onboarding: value as OnboardingPreferences })
      onboarding.set(value as OnboardingPreferences)
    }

    clearTimeout(retry)
    return sync(false)
  }

  return { ready, onboarding, start, save }
})
