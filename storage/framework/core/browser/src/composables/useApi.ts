/**
 * API Composable
 *
 * Provides API utilities and configuration helpers.
 * The browser query builder is auto-configured via ../auto-init.ts
 * when @stacksjs/browser is imported, so manual initApi() is optional.
 *
 * Models are loaded dynamically via model-loader.ts - no hardcoded
 * model imports needed here.
 */

import type { LoginResponse, RegisterResponse, UserData } from '../types/dashboard'
import type { StacksBrowserConfig } from '../types/globals'
import { BrowserQueryError, configureBrowser, getBrowserConfig } from 'bun-query-builder/browser'
import { CSRF_COOKIE_NAME, readCsrfToken } from './csrf'
import { usesBrowserBearer } from './browser-session'
import { browserBearerForOrigin, useAuth } from './useAuth'

export function browserQuerySession(baseUrl: string): { getToken: () => string | null, headers: Record<string, string> } {
  const headers: Record<string, string> = usesBrowserBearer(baseUrl) ? {} : {
    get [CSRF_COOKIE_NAME]() { return readCsrfToken() ?? '' },
  }
  return {
    getToken: () => browserBearerForOrigin(baseUrl),
    // The builder spreads these headers for each request. Read the cookie at
    // that point, because sign-in rotates it while the builder stays mounted.
    headers,
  }
}

/**
 * Initialize the API client with custom configuration
 *
 * NOTE: This is now OPTIONAL. The framework auto-initializes with
 * sensible defaults when @stacksjs/browser is imported.
 *
 * Only call this if you need custom configuration:
 * - Different API base URL
 * - Custom unauthorized handler
 * - Custom token retrieval
 *
 * @example
 * // Custom base URL
 * initApi({ baseUrl: 'https://api.example.com' })
 *
 * @example
 * // Custom unauthorized handler
 * initApi({
 *   onUnauthorized: () => showLoginModal()
 * })
 */
export function initApi(options?: {
  baseUrl?: string
  onUnauthorized?: () => void
}): void {

  const stacksConfig: StacksBrowserConfig = globalThis.__STACKS_CONFIG__ || {}
  const configuredApiUrl = stacksConfig.API_URL
    || (globalThis as { __STACKS_API_URL__?: string }).__STACKS_API_URL__
  const rawBaseUrl = options?.baseUrl || configuredApiUrl || (
    typeof window !== 'undefined'
      ? `${window.location.origin}/api`
      : '/api'
  )
  const baseUrl = rawBaseUrl.length > 1 ? rawBaseUrl.replace(/\/+$/, '') : rawBaseUrl

  configureBrowser({
    baseUrl,
    ...browserQuerySession(baseUrl),
    onUnauthorized: options?.onUnauthorized || (() => {
      // Default: redirect to login unless already on the login page
      if (typeof window !== 'undefined') {
        const loginUrl = (window as { __STACKS_LOGIN_URL__?: string }).__STACKS_LOGIN_URL__ || '/login'
        const currentPath = window.location?.pathname || ''

        if (currentPath !== loginUrl && !currentPath.startsWith(`${loginUrl}/`)) {
          window.location.href = loginUrl
        }
      }
    }),
    transformResponse: <T>(data: unknown): T => {
      // Handle Stacks API response format { data: ... }
      return (data && typeof data === 'object' && 'data' in data ? (data as { data?: unknown }).data ?? data : data) as T
    },
  })
}

export interface BrowserAuthClient {
  login: (credentials: { email: string, password: string }) => Promise<LoginResponse>
  register: (data: { name: string, email: string, password: string }) => Promise<RegisterResponse>
  logout: () => Promise<void>
  user: () => Promise<UserData | null>
  check: () => Promise<boolean>
  getToken: () => Promise<string | null>
}

/** Browser model clients use the same state and session transport as `useAuth`. */
export const browserAuth: BrowserAuthClient = {
  async login(credentials: { email: string, password: string }): Promise<LoginResponse> {
    const result = await useAuth().login(credentials)

    if (!('token' in result)) {
      if ('requires_two_factor' in result)
        throw new BrowserQueryError('Complete two-factor sign-in with useAuth().', 401)

      throw new BrowserQueryError(result.message || 'Sign-in failed', 401)
    }

    return result
  },
  async register(data: { name: string, email: string, password: string }): Promise<RegisterResponse> {
    const result = await useAuth().register(data)
    if (!('token' in result))
      throw new BrowserQueryError(result.message || 'Registration failed', 422)

    return result
  },
  logout: (): Promise<void> => useAuth().logout(),
  user: (): Promise<UserData | null> => useAuth().fetchAuthUser(),
  check: (): Promise<boolean> => useAuth().checkAuthentication(),
  getToken: async (): Promise<string | null> => (await getBrowserConfig().getToken?.()) ?? null,
}

export const auth: BrowserAuthClient = browserAuth

/**
 * Helper to format area size for display
 */
export function formatAreaSize(sqMeters: number): string {
  if (sqMeters >= 1000000) {
    return `${(sqMeters / 1000000).toFixed(2)} km²`
  }

  if (sqMeters >= 10000) {
    return `${(sqMeters / 10000).toFixed(2)} ha`
  }

  return `${sqMeters.toLocaleString()} m²`
}

/**
 * Helper to format distance for display
 */
export function formatDistance(miles: number): string {
  return `${miles.toFixed(1)} mi`
}

/**
 * Helper to format elevation for display
 */
export function formatElevation(feet: number): string {
  return `${feet.toLocaleString()} ft`
}

/**
 * Helper to format duration for display
 */
export function formatDuration(seconds: number): string {
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const secs = seconds % 60

  if (hours > 0) {
    return `${hours}h ${minutes}m`
  }

  if (minutes > 0) {
    return `${minutes}m ${secs}s`
  }

  return `${secs}s`
}

/**
 * Helper to get relative time (e.g., "2 hours ago")
 */
export function getRelativeTime(dateString: string): string {
  const date = new Date(dateString)
  const now = new Date()
  const diffMs = now.getTime() - date.getTime()
  const diffSeconds = Math.floor(diffMs / 1000)
  const diffMinutes = Math.floor(diffSeconds / 60)
  const diffHours = Math.floor(diffMinutes / 60)
  const diffDays = Math.floor(diffHours / 24)
  const diffWeeks = Math.floor(diffDays / 7)

  if (diffSeconds < 60) return 'just now'
  if (diffMinutes < 60) return `${diffMinutes} minute${diffMinutes === 1 ? '' : 's'} ago`
  if (diffHours < 24) return `${diffHours} hour${diffHours === 1 ? '' : 's'} ago`
  if (diffDays < 7) return `${diffDays} day${diffDays === 1 ? '' : 's'} ago`
  if (diffWeeks < 4) return `${diffWeeks} week${diffWeeks === 1 ? '' : 's'} ago`

  return date.toLocaleDateString()
}

/**
 * Type-safe API fetch wrapper with error handling
 */
export async function fetchData<T>(
  fetcher: () => Promise<T>,
  options?: {
    onError?: (error: Error) => void
    fallback?: T
  }
): Promise<T | undefined> {
  try {
    return await fetcher()
  } catch (error) {
    if (options?.onError) {
      options.onError(error as Error)
    } else {
      console.error('API Error:', error)
    }

    return options?.fallback
  }
}
