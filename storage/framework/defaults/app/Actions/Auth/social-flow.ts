import type { OAuthFlowCookieOptions } from '@stacksjs/socials'
import { config } from '@stacksjs/config'

/**
 * Shared by the default social sign-in actions (SocialRedirectAction,
 * SocialCallbackAction, SessionHandoffAction). Not an action itself.
 */

/** A provider round trip: consent screens, 2FA at the provider, a slow phone. */
export const SOCIAL_FLOW_TTL_MS = 10 * 60_000

const BLOCKED_RETURN_SCHEMES = new Set(['http', 'https', 'javascript', 'data', 'vbscript', 'file', 'blob', 'about'])
const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*$/
const HANDOFF_CHALLENGE_PATTERN = /^[a-f0-9]{64}$/

/** One purpose per provider, so a Google state can never complete an Apple callback. */
export function socialFlowPurpose(provider: string): string {
  return `social:${provider}`
}

/**
 * A provider that returns with a cross-site POST (Apple's `form_post`) only
 * gets the flow cookie back when it is `SameSite=None; Secure`. Everything
 * else returns with a top-level GET, which `Lax` covers.
 */
export function socialFlowCookieOptions(postCallback: boolean): OAuthFlowCookieOptions {
  return { path: '/', sameSite: postCallback ? 'None' : 'Lax' }
}

/**
 * Custom URI schemes explicitly allowed as native social sign-in return targets,
 * collected from `config/auth.ts` (`socials.allowedReturnSchemes` / `social.allowedReturnSchemes`),
 * `config/mobile.ts` (`ios.scheme` / `ios.urlSchemes` / `android.scheme` / `android.urlSchemes`),
 * and `config/desktop.ts` (`macos.urlSchemes`).
 */
export function configuredSocialReturnSchemes(cfg: Record<string, any> = config as Record<string, any>): string[] {
  const candidates: unknown[] = [
    ...(Array.isArray(cfg?.auth?.socials?.allowedReturnSchemes) ? cfg.auth.socials.allowedReturnSchemes : []),
    ...(Array.isArray(cfg?.auth?.social?.allowedReturnSchemes) ? cfg.auth.social.allowedReturnSchemes : []),
    cfg?.mobile?.ios?.scheme,
    ...(Array.isArray(cfg?.mobile?.ios?.urlSchemes) ? cfg.mobile.ios.urlSchemes : []),
    cfg?.mobile?.android?.scheme,
    ...(Array.isArray(cfg?.mobile?.android?.urlSchemes) ? cfg.mobile.android.urlSchemes : []),
    ...(Array.isArray(cfg?.desktop?.macos?.urlSchemes) ? cfg.desktop.macos.urlSchemes : []),
  ]

  const schemes = new Set<string>()

  for (const candidate of candidates) {
    if (typeof candidate !== 'string')
      continue

    const normalized = candidate.trim().replace(/:$/, '').toLowerCase()
    if (!normalized || BLOCKED_RETURN_SCHEMES.has(normalized) || !SCHEME_PATTERN.test(normalized))
      continue

    schemes.add(normalized)
  }

  return [...schemes]
}

/** Validate a PKCE handoff challenge (lowercase hex SHA-256 of the redeeming client's verifier). */
export function safeHandoffChallenge(value: unknown): string | null {
  if (typeof value !== 'string')
    return null

  const trimmed = value.trim()
  return HANDOFF_CHALLENGE_PATTERN.test(trimmed) ? trimmed : null
}

/**
 * Where a finished sign-in may land: a same-origin path, an explicitly
 * configured native custom-scheme URL, or nothing.
 *
 * Backslashes and control characters are refused because browsers normalize
 * them while parsing, so `/\evil.example` is an absolute URL to them. `//`
 * is protocol-relative for the same reason.
 */
export function safeSocialReturnPath(
  value: unknown,
  options?: { allowedSchemes?: readonly string[] },
): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048)
    return null
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001F\u007F]/.test(value))
    return null
  if (value.startsWith('//'))
    return null

  if (value.startsWith('/')) {
    try {
      const parsed = new URL(value, 'https://stacks.invalid')
      if (parsed.origin !== 'https://stacks.invalid')
        return null

      return `${parsed.pathname}${parsed.search}${parsed.hash}`
    }
    catch {
      return null
    }
  }

  const allowedSchemes = options?.allowedSchemes ?? configuredSocialReturnSchemes()
  if (!allowedSchemes.length)
    return null

  try {
    const parsed = new URL(value)
    if (parsed.username || parsed.password)
      return null

    const scheme = parsed.protocol.replace(/:$/, '').toLowerCase()
    if (BLOCKED_RETURN_SCHEMES.has(scheme) || !SCHEME_PATTERN.test(scheme))
      return null

    const allowed = allowedSchemes.some(entry => entry.trim().replace(/:$/, '').toLowerCase() === scheme)
    return allowed ? parsed.toString() : null
  }
  catch {
    return null
  }
}

/**
 * Where the browser takes the one-use code. A web destination goes through
 * `/login?redirect=<destination>`: the login page redeems the code, asks for
 * a 2FA code when the account has one, and then moves on, so no other page
 * has to know about hand-offs. A native app's custom-scheme return
 * (`myapp://…`) redeems the code itself and is left as it is.
 */
export function handoffLanding(redirectTo: string): string {
  if (!redirectTo.startsWith('/'))
    return redirectTo

  return redirectTo === '/' ? '/login' : `/login?redirect=${encodeURIComponent(redirectTo)}`
}
