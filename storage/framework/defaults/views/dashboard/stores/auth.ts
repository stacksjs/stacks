import type { DashboardMeResponse } from '../../../types/dashboard'
import { defineStore, derived, registerStoresClient, state } from '@stacksjs/stx'
import { dashboardApi } from '../../../functions/dashboard-api'

/**
 * Dashboard auth/identity store — single source of truth for "who is
 * looking at the dashboard right now and what can they see?".
 *
 * Backs the `useRole()` composable
 * (stacksjs/stacks#1843, plumbing landed for #1844). Fetches from
 * `/api/dashboard/auth/me` on first use; subsequent consumers hit the
 * cached signal.
 *
 * Auth modes the store is designed to handle:
 *
 *   1. **Local dev dashboard, no auth** — `/api/dashboard/auth/me`
 *      returns `{ user: null, roles: [], unauthenticated: true }`.
 *      We treat that as "dev mode" so dev-only surfaces (CI tracking,
 *      runner alerts, query inspector) stay visible without forcing
 *      anyone to authenticate against their own dev DB.
 *   2. **Authenticated** — the endpoint returns the real user + their
 *      RBAC role names from the `user_roles` pivot. The role-derived
 *      flags (`isAdmin`, `isDev`, `isClient`) reflect that membership.
 *   3. **Fetch failed** — network down, route 404, server error.
 *      `error` is set and role flags fail closed until a later successful
 *      refresh resolves the viewer's identity.
 */
const DASHBOARD_ADMIN_ROLE_SET = new Set(['admin', 'superadmin', 'super-admin', 'owner'])

export const authStore = defineStore('auth', () => {
  const userId = state<number | null>(null)
  const userName = state<string | null>(null)
  const userEmail = state<string | null>(null)
  const roles = state<string[]>([])
  const unauthenticated = state(false)
  const localDev = state(false)
  const loading = state(false)
  const error = state<string | null>(null)
  const loaded = state(false)
  // What the shell may offer this viewer of its own features, as
  // `/api/dashboard/auth/me` reports it (stacksjs/stacks#3526).
  const capabilities = state<{ sidebarOrder: boolean }>({ sidebarOrder: false })
  let pendingLoad: Promise<void> | null = null

  const hasAdminRole = (list: string[]): boolean =>
    list.some(role => DASHBOARD_ADMIN_ROLE_SET.has(role.trim().toLowerCase()))

  const isAdmin = derived(() => {
    if (!loaded()) return false
    if (unauthenticated()) return localDev()

    return hasAdminRole(roles())
  })
  const isDev = derived(() => {
    if (!loaded()) return false
    if (unauthenticated()) return localDev()

    const current = roles()
    return hasAdminRole(current) || current.some(role => role.trim().toLowerCase() === 'dev')
  })
  const isClient = derived(() => {
    if (!loaded()) return false
    if (unauthenticated()) return !localDev()

    const current = roles()
    return current.some(role => role.trim().toLowerCase() === 'client')
      || (!hasAdminRole(current) && !current.some(role => role.trim().toLowerCase() === 'dev'))
  })
  // True only when the server confirmed this unauthenticated viewer is on a
  // local development deployment, never on hosted deployments.
  const isLocalViewer = derived(() => loaded() && unauthenticated() && localDev())
  // Whether to load, save and offer sidebar ordering. False until identity
  // resolves and when it fails: a viewer the route would refuse is shown the
  // default navigation, not a failed request and a retry button.
  const canOrderSidebar = derived(() => loaded() && capabilities().sidebarOrder === true)

  async function resolveIdentity(): Promise<void> {
    loading.set(true)
    error.set(null)

    try {
      const data = await dashboardApi<DashboardMeResponse>('/api/dashboard/auth/me')

      if (data.user) {
        userId.set(data.user.id)
        userName.set(data.user.name)
        userEmail.set(data.user.email)
      }
      else {
        userId.set(null)
        userName.set(null)
        userEmail.set(null)
      }

      roles.set(data.roles ?? [])
      unauthenticated.set(Boolean(data.unauthenticated))
      localDev.set(data.localDev === true)
      capabilities.set({ sidebarOrder: data.capabilities?.sidebarOrder === true })
      loaded.set(true)
    }
    catch (e) {
      error.set(e instanceof Error ? e.message : String(e))
      userId.set(null)
      userName.set(null)
      userEmail.set(null)
      roles.set([])
      unauthenticated.set(false)
      localDev.set(false)
      capabilities.set({ sidebarOrder: false })
      // Do not mark `loaded`, so a later explicit `refresh()` can retry.
    }
    finally {
      loading.set(false)
    }
  }

  function load(): Promise<void> {
    if (loaded())
      return Promise.resolve()

    if (pendingLoad)
      return pendingLoad

    pendingLoad = resolveIdentity().finally(() => {
      pendingLoad = null
    })

    return pendingLoad
  }

  async function refresh(): Promise<void> {
    if (pendingLoad)
      await pendingLoad

    loaded.set(false)
    await load()
  }

  if (typeof globalThis.addEventListener === 'function') {
    const authGlobal = globalThis as typeof globalThis & { __stacksAuthStoreListener?: () => void }
    if (authGlobal.__stacksAuthStoreListener && typeof globalThis.removeEventListener === 'function')
      globalThis.removeEventListener('stacks:auth-changed', authGlobal.__stacksAuthStoreListener)
    const onAuthChanged = () => {
      void refresh()
    }
    authGlobal.__stacksAuthStoreListener = onAuthChanged
    globalThis.addEventListener('stacks:auth-changed', onAuthChanged)
  }

  return {
    userId,
    userName,
    userEmail,
    roles,
    unauthenticated,
    localDev,
    isLocalViewer,
    loading,
    error,
    loaded,
    isAdmin,
    isDev,
    isClient,
    canOrderSidebar,
    load,
    refresh,
  }
}, {
  persist: {
    storage: 'sessionStorage',
    key: 'stacks-dashboard-auth',
    // Don't persist authorization state. Every fresh tab re-fetches identity
    // (the user may have been assigned a new role, or signed out, since
    // the last visit). User info remains a display-only soft cache.
    pick: ['userId', 'userName', 'userEmail'],
  },
})

if (typeof window !== 'undefined')
  registerStoresClient({ authStore })
