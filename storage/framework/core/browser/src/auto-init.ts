/**
 * Auto-initialization for @stacksjs/browser
 *
 * This module automatically initializes the browser API configuration
 * when imported. It runs as a side effect to eliminate the need for
 * manual `initApi()` calls in each component.
 *
 * It also exposes all browser exports on `window.StacksBrowser` for
 * STX auto-import support (no explicit imports needed in STX files).
 */

import {
  browserQuery,
  BrowserQueryBuilder,
  BrowserQueryError,
  browserAuth,
  configureBrowser,
  getBrowserConfig,
  createBrowserDb,
  createBrowserModel,
  isBrowser,
} from 'bun-query-builder/browser'

// Composables from core framework
import * as Composables from './composables'
import * as Utils from './utils'

// Model loader - dynamically imports all app models
import { loadBrowserModels } from './model-loader'

// Flag to prevent double initialization
let isInitialized = false

/**
 * Build the complete runtime bag consumed by STX browser auto-imports.
 *
 * Keep utilities and composables together here so the runtime matches the
 * browser auto-import manifest and its generated type declarations.
 */
export function getBrowserAutoImports(): Record<string, unknown> {
  const publicUtils: Record<string, unknown> = { ...Utils }
  // Do not leak hardcoded SaaS marketing plans globally onto window.StacksBrowser
  delete publicUtils.saas

  return {
    browserQuery,
    BrowserQueryBuilder,
    BrowserQueryError,
    browserAuth,
    configureBrowser,
    getBrowserConfig,
    createBrowserDb,
    createBrowserModel,
    isBrowser,
    ...publicUtils,
    ...Composables,
  }
}

/**
 * Auto-initialize the browser API configuration
 * This runs automatically when the module is imported
 */
function autoInit(): void {
  // Skip if already initialized or not in browser
  if (isInitialized) return
  if (typeof window === 'undefined') return
  if (typeof document === 'undefined') return

  // Mark as initialized early to prevent race conditions
  isInitialized = true

  // Determine API base URL
  // Priority: 1) window.__STACKS_API_URL__ (injected by framework)
  //          2) Same origin /api path
  const baseUrl = window.__STACKS_API_URL__
    || `${window.location.origin}/api`

  // Configure the browser query builder
  configureBrowser({
    baseUrl,

    // Token management - reads from localStorage and unwraps JSON-quoted values from useStorage()
    getToken: () => {
      try {
        const raw = localStorage.getItem('token')
        if (!raw) return null
        if (raw.startsWith('"') && raw.endsWith('"')) {
          try {
            const parsed = JSON.parse(raw)
            return typeof parsed === 'string' && parsed ? parsed : null
          }
          catch {
            return raw
          }
        }
        return raw
      } catch {
        return null
      }
    },

    // Handle unauthorized responses
    onUnauthorized: () => {
      // Get the configured redirect URL or default to /login
      const loginUrl = window.__STACKS_LOGIN_URL__ || '/login'

      // Only redirect if not already on login page
      if (!window.location.pathname.startsWith(loginUrl)) {
        window.location.href = loginUrl
      }
    },

    // Transform Stacks API response format { data: ... }
    transformResponse: (data: any) => {
      return data?.data ?? data
    },
  })

  // Expose core browser exports on window.StacksBrowser for STX auto-imports.
  // App-specific models self-register into the same bag when loaded.
  //
  // Merged rather than assigned. Replacing the object discards anything
  // already registered on it, which is only safe while this runs before
  // `loadBrowserModels()` - a coupling nothing states and nothing enforces.
  // It also keeps this readable against the installed @stacksjs/browser
  // declaration, which is a version behind the source beside it and still
  // types the bag as models only.
  window.StacksBrowser = Object.assign(window.StacksBrowser ?? {}, getBrowserAutoImports())

  // Load all app models and register on StacksBrowser
  loadBrowserModels()

  // Dispatch event to notify that API is ready
  window.dispatchEvent(new CustomEvent('stacks:api-ready'))

  // Log in development
  if (window.__STACKS_DEBUG__) {
    console.debug('[Stacks] Browser API initialized:', baseUrl)
  }
}

// Run auto-initialization immediately
autoInit()

// Export for manual re-initialization if needed
export { autoInit, isInitialized }
