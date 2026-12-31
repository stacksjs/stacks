import type { SocialPublishingProvider } from './types'

/**
 * Isolated browser-session driver contracts for social networks that authenticate
 * through a persistent webview profile rather than an OAuth/API token (stacksjs/stacks#3372).
 *
 * Kept network-neutral and strictly safety-bounded: challenge detection only ever
 * stops automation, persists a hold, and hands the window to a person. It never
 * attempts to solve or bypass challenges.
 */

/** Matches Craft's `dataStore` profile constraint: 1..64 letters, digits, `.`, `_`, or `-`. */
export const BROWSER_PROFILE_NAME_PATTERN: RegExp = /^[A-Za-z0-9._-]{1,64}$/

/** Whether `name` is a valid isolated webview profile identifier. */
export function isValidBrowserProfileName(name: unknown): name is string {
  return typeof name === 'string'
    && BROWSER_PROFILE_NAME_PATTERN.test(name)
    && name !== '.'
    && name !== '..'
    && !name.includes('..')
}

/** Validate a webview profile name before creating or erasing a persistent store. */
export function assertValidBrowserProfileName(name: string): string {
  if (!isValidBrowserProfileName(name)) {
    throw new Error(
      `Invalid browser-session profile name "${String(name)}". Use 1-64 characters of letters, digits, ".", "_", or "-" without "..".`,
    )
  }

  return name
}

/** Identity and window settings for a persistent isolated browser profile. */
export interface BrowserSessionProfile {
  /** Stable isolated store name (e.g. `postline-x-primary`). */
  id: string
  /** Optional expected origin (e.g. `https://x.com`) used for navigation guards. */
  origin?: string
  /** Window title when revealed for sign-in or human handoff. */
  title?: string
  width?: number
  height?: number
}

export type BrowserSessionStatus = 'ready' | 'signed-out' | 'challenged' | 'closed'

/**
 * Persisted hold recorded when a site challenges or signs out an automated session.
 * Automated actions refuse to run while a hold is active until a person resolves it.
 */
export interface BrowserSessionHold {
  reason: 'challenge' | 'session-lost'
  /** ISO-8601 timestamp of when the hold was recorded. */
  detectedAt: string
  /** Current page URL where the challenge or sign-out was observed (query stripped if needed by caller). */
  url?: string
  /** Identifier of the challenge rule that matched. */
  ruleId?: string
  /** Short human-readable summary of what stopped the run (never raw tokens/cookies). */
  detail?: string
}

export interface BrowserSessionState {
  profile: string
  status: BrowserSessionStatus
  hold?: BrowserSessionHold | null
  url?: string
}

/**
 * Persistence adapter for per-profile holds.
 * Apps persist holds across launches (SQLite/settings); tests use {@link memoryBrowserSessionHoldStore}.
 */
export interface BrowserSessionHoldStore {
  get: (profile: string) => Promise<BrowserSessionHold | null> | BrowserSessionHold | null
  set: (profile: string, hold: BrowserSessionHold) => Promise<void> | void
  clear: (profile: string) => Promise<void> | void
}

/** In-memory hold store for tests and ephemeral processes. */
export function memoryBrowserSessionHoldStore(): BrowserSessionHoldStore {
  const holds = new Map<string, BrowserSessionHold>()
  return {
    get(profile) {
      const existing = holds.get(profile)
      return existing ? { ...existing } : null
    },
    set(profile, hold) {
      holds.set(profile, { ...hold })
    },
    clear(profile) {
      holds.delete(profile)
    },
  }
}

/**
 * Declarative rule that stops an automated webview run when a site asks for
 * human verification or loses its signed-in session.
 */
export interface ChallengeRule {
  id: string
  reason: 'challenge' | 'session-lost'
  detail: string
  /** Substring or RegExp tested against `location.href`. */
  urlPatterns?: ReadonlyArray<string | RegExp>
  /** CSS selectors whose presence indicates this challenge or sign-out state. */
  selectors?: readonly string[]
  /** Substring or RegExp tested against visible document text. */
  textPatterns?: ReadonlyArray<string | RegExp>
  /** Optional captured HTTP response statuses that indicate this state (when paired with `urlPatterns`). */
  responseStatuses?: readonly number[]
}

/**
 * Network-neutral default rules for common anti-bot / human-verification surfaces.
 * Callers can append network-specific session-loss or challenge rules via `extraChallengeRules`.
 */
export const DEFAULT_CHALLENGE_RULES: readonly ChallengeRule[] = [
  {
    id: 'captcha-iframe',
    reason: 'challenge',
    detail: 'Human verification challenge frame detected',
    selectors: [
      'iframe[src*="arkoselabs"]',
      'iframe[src*="funcaptcha"]',
      'iframe[src*="recaptcha"]',
      'iframe[src*="hcaptcha"]',
      'iframe[src*="challenges.cloudflare.com"]',
      'iframe[src*="captcha"]',
    ],
  },
  {
    id: 'challenge-url',
    reason: 'challenge',
    detail: 'Browser navigated to a security challenge URL',
    urlPatterns: [
      '/cdn-cgi/challenge-platform',
      '/account/access',
      '/checkpoint/challenge',
    ],
  },
  {
    id: 'human-verification-text',
    reason: 'challenge',
    detail: 'Page requested human verification',
    textPatterns: [
      /verify you are human/i,
      /just a moment\.\.\./i,
      /confirm you(?:'|’)re not a robot/i,
      /complete the security check/i,
    ],
  },
]

/**
 * Raised whenever challenge detection or an active hold stops automation.
 * Callers should keep the hold active until a person resolves the prompt.
 */
export class BrowserSessionChallengeError extends Error {
  override readonly name = 'BrowserSessionChallengeError'
  readonly profile: string
  readonly hold: BrowserSessionHold
  readonly handedOff: boolean

  constructor(profile: string, hold: BrowserSessionHold, handedOff: boolean, message?: string) {
    super(
      message
      ?? `Browser session '${profile}' paused (${hold.reason}${hold.ruleId ? `: ${hold.ruleId}` : ''}): ${hold.detail ?? 'human attention required'}.`,
    )
    this.profile = profile
    this.hold = hold
    this.handedOff = handedOff
  }
}

/**
 * Driver capability for platforms backed by a persistent, isolated browser session
 * rather than API/OAuth credentials.
 *
 * Separate from {@link SocialPublishingDriver} so apps can feature-detect browser-session
 * lifecycle operations (`checkSession`, `openForSignIn`, `clearSession`) without conflating
 * them with token-based API drivers.
 */
export interface SocialBrowserSessionDriver {
  provider: SocialPublishingProvider
  readonly authMode: 'browser-session'
  /** Check whether the isolated profile holds an active, unchallenged session. */
  checkSession: (profile: BrowserSessionProfile) => Promise<BrowserSessionState>
  /** Reveal and focus the isolated profile window so the account owner can sign in or resolve a hold. */
  openForSignIn: (profile: BrowserSessionProfile) => Promise<void>
  /** Destroy any open window for this profile, erase its isolated data store, and clear persisted holds. */
  clearSession: (profile: BrowserSessionProfile) => Promise<void>
}

/** Feature-detection guard for browser-session social drivers. */
export function isBrowserSessionDriver(driver: unknown): driver is SocialBrowserSessionDriver {
  if (!driver || typeof driver !== 'object')
    return false

  const candidate = driver as Partial<SocialBrowserSessionDriver>
  return candidate.authMode === 'browser-session'
    && typeof candidate.checkSession === 'function'
    && typeof candidate.openForSignIn === 'function'
    && typeof candidate.clearSession === 'function'
}
