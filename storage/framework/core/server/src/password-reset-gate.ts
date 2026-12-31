/**
 * Server-side gate for password-reset views (`/reset-password` and
 * `/password/reset/:token`), shared by the dev views server
 * (`core/actions/src/dev/views.ts`) and the production server (`buddy serve`).
 *
 * Without this gate, an unauthenticated visitor navigating directly to
 * `/reset-password` (with no token/email, or with an expired/invalid/used
 * token) received the full SSR HTML of the reset-password page before client
 * JavaScript ran. This gate intercepts GET/HEAD requests to password-reset
 * views before stx renders any HTML:
 *
 *   - Missing `token` or `email` -> 302 redirect to `/login` (empty body).
 *   - Invalid, expired, or already-used token -> 302 redirect to
 *     `/login?error=reset_expired` (empty body).
 *   - Valid token + email (verified against `POST /password/verify-token`) ->
 *     returns `null` so stx renders the reset-password form normally.
 */

import { accessHeaders } from '@stacksjs/router/password-protection'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export interface PasswordResetPageGateOptions {
  /** Base URL of the API server (e.g. `http://127.0.0.1:3008`). */
  apiBase?: string | null
  /** Timeout in milliseconds for the upstream token verification request. Defaults to 5000. */
  timeoutMs?: number
  /** Custom verifier override (for unit tests or in-process callers). */
  verifyToken?: (params: { token: string, email: string }) => Promise<boolean>
  /** Login path to redirect to when rejected. Defaults to `'/login'`. */
  loginPath?: string
  /**
   * Password-reset view routes (`'/reset-password'` and/or `'/password/reset'`)
   * owned by the app's own `resources/views/` templates. Those views manage
   * their own query parameters and verification endpoints, so the framework's
   * default gate passes them through.
   */
  ownedPaths?: ReadonlySet<string>
}

/**
 * Detect password-reset routes that the application provides its own `.stx`
 * view for under `viewsDir`. Called once at server boot.
 */
export function resolveAppOwnedResetPaths(viewsDir: string): Set<string> {
  const owned = new Set<string>()
  if (!viewsDir)
    return owned

  if (existsSync(join(viewsDir, 'reset-password.stx')) || existsSync(join(viewsDir, 'reset-password', 'index.stx')))
    owned.add('/reset-password')

  if (
    existsSync(join(viewsDir, 'password', 'reset.stx'))
    || existsSync(join(viewsDir, 'password', 'reset', 'index.stx'))
    || existsSync(join(viewsDir, 'password', 'reset', '[token].stx'))
  ) {
    owned.add('/password/reset')
  }

  return owned
}

export interface ParsedPasswordResetPage {
  /** Optional 2-letter locale prefix (e.g. `'/de'` or `''`). */
  localePrefix: string
  /** Reset token from path segment or `?token=`. */
  token: string
  /** Target email from `?email=`. */
  email: string
}

const DEFAULT_VERIFY_TIMEOUT_MS = 5000
const LOCALE_PREFIX_RE = /^\/([a-z]{2})(\/.*)$/i
const PATH_TOKEN_RE = /^\/password\/reset\/([^/]+)$/

function normalizePathname(pathname: string): string {
  if (!pathname || pathname === '/')
    return '/'

  return pathname.replace(/\/+$/, '') || '/'
}

function safeDecodeSegment(value: string): string {
  try {
    return decodeURIComponent(value)
  }
  catch {
    return value
  }
}

function randomCsrfToken(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Parse a password-reset view URL. Returns `null` when the pathname does not
 * belong to a password-reset page (`/reset-password`, `/password/reset`, or
 * `/password/reset/:token`, with optional 2-letter locale prefix).
 */
export function parsePasswordResetPage(
  pathname: string,
  searchParams: URLSearchParams,
): ParsedPasswordResetPage | null {
  let normalized = normalizePathname(pathname)
  let localePrefix = ''

  const localeMatch = LOCALE_PREFIX_RE.exec(normalized)

  if (localeMatch && localeMatch[1] && localeMatch[2]) {
    localePrefix = `/${localeMatch[1].toLowerCase()}`
    normalized = normalizePathname(localeMatch[2])
  }

  let token = ''

  if (normalized === '/reset-password' || normalized === '/password/reset') {
    token = String(searchParams.get('token') ?? '').trim()
  }
  else {
    const tokenMatch = PATH_TOKEN_RE.exec(normalized)
    if (!tokenMatch || !tokenMatch[1])
      return null

    token = safeDecodeSegment(tokenMatch[1]).trim() || String(searchParams.get('token') ?? '').trim()
  }

  const email = String(searchParams.get('email') ?? '').trim()
  return { localePrefix, token, email }
}

function redirectToLogin(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      'Location': location,
      'Cache-Control': 'no-store',
    },
  })
}

async function verifyTokenViaApi(
  apiBase: string,
  token: string,
  email: string,
  timeoutMs: number,
): Promise<boolean> {
  const target = `${apiBase.replace(/\/+$/, '')}/password/verify-token`
  const csrf = randomCsrfToken()
  const res = await fetch(target, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'Cookie': `X-CSRF-Token=${csrf}`,
      'X-CSRF-Token': csrf,
      ...accessHeaders(),
    },
    body: JSON.stringify({ token, email }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  return res.ok
}

/**
 * Gate GET/HEAD visits to password-reset pages before any HTML is rendered.
 * Returns a `302` redirect `Response` when access is denied, or `null` when
 * the request is not a password-reset page or the token has been verified.
 */
export async function passwordResetPageGate(
  req: Request,
  url: URL,
  options: PasswordResetPageGateOptions = {},
): Promise<Response | null> {
  if (req.method !== 'GET' && req.method !== 'HEAD')
    return null

  const match = parsePasswordResetPage(url.pathname, url.searchParams)
  if (!match)
    return null

  const stripped = normalizePathname(match.localePrefix ? url.pathname.slice(match.localePrefix.length) : url.pathname)
  const routeKey = stripped === '/reset-password' ? '/reset-password' : '/password/reset'
  if (options.ownedPaths?.has(routeKey))
    return null

  const loginPath = options.loginPath ?? '/login'
  const baseLogin = `${match.localePrefix}${loginPath.startsWith('/') ? loginPath : `/${loginPath}`}`

  if (!match.token || !match.email)
    return redirectToLogin(baseLogin)

  const expiredLocation = `${baseLogin}${baseLogin.includes('?') ? '&' : '?'}error=reset_expired`

  try {
    let valid = false

    if (options.verifyToken) {
      valid = await options.verifyToken({ token: match.token, email: match.email })
    }
    else if (options.apiBase) {
      valid = await verifyTokenViaApi(
        options.apiBase,
        match.token,
        match.email,
        options.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS,
      )
    }

    if (!valid)
      return redirectToLogin(expiredLocation)
  }
  catch {
    return redirectToLogin(expiredLocation)
  }

  return null
}
