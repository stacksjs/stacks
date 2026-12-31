const LOGOUT_MARKER = 'stacks:browser-logout'

/** Remove credentials persisted by older Stacks browser clients, without reading them. */
export function removeLegacyBrowserCredentials(): void {
  if (typeof window === 'undefined') return

  for (const name of ['localStorage', 'sessionStorage'] as const) {
    try {
      const storage = globalThis[name]
      for (const key of ['token', 'refresh_token', 'auth_token'])
        storage?.removeItem(key)
    }
    catch { /* Storage can be disabled by the browser. */ }
  }
}

/** Distinct API origins may still need a bearer credential supplied by the client. */
export function usesBrowserBearer(apiBase: string): boolean {
  const origin = typeof window === 'undefined' ? undefined : window.location?.origin
  if (!origin) return false

  try {
    return new URL(apiBase || '/', origin).origin !== origin
  }
  catch {
    return false
  }
}

/** Notify other tabs without storing identity or any reusable credential. */
export function broadcastBrowserLogout(): void {
  try {
    localStorage.setItem(LOGOUT_MARKER, `${Date.now()}:${Math.random()}`)
  }
  catch { /* The server still revokes the shared cookie session. */ }
}

export function onBrowserLogout(listener: () => void): void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return

  window.addEventListener('storage', (event: StorageEvent) => {
    if (event.key === LOGOUT_MARKER && event.newValue !== null) listener()
  })
}

/** Keep logout ordered with a same-origin tab replacing the auth cookie. */
export function withBrowserSessionLock<T>(callback: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  return locks ? locks.request('stacks:browser-session', callback) : callback()
}
