/**
 * Outgoing Set-Cookie post-processing helpers (remember-token rotation,
 * flash-old-input cookie, and EncryptCookies signing/encryption).
 *
 * Extracted from `stacks-router.ts`.
 */

import type { EnhancedRequest } from '@stacksjs/bun-router/runtime'
import { encodeFlashInput } from './flash-input'
import './request-augmentation'

export const FLASH_OLD_INPUT_COOKIE = '_stacks_old_input'

const REQUEST_AUTH_STATE_KEY = Symbol.for('stacks.requestAuthState')
const GUARD_REQUEST_STATE_KEY = Symbol.for('stacks.authGuardStates')
const DEFAULT_ENCRYPT_COOKIES_EXCEPT = ['X-CSRF-Token', 'csrf-token', 'stacks_form_flash']

let routerSecurityCookiesModule: Promise<typeof import('@stacksjs/security')> | undefined

export function consumeRotatedRememberCookies(req: EnhancedRequest): string[] {
  const cookies: string[] = []
  const slots = req as unknown as Record<symbol, unknown>

  const authState = slots[REQUEST_AUTH_STATE_KEY] as { rotatedRememberCookie?: string } | undefined

  if (authState?.rotatedRememberCookie) {
    cookies.push(authState.rotatedRememberCookie)
    authState.rotatedRememberCookie = undefined
  }

  const guardStates = slots[GUARD_REQUEST_STATE_KEY] as Map<string, { rotatedRememberCookie?: string }> | undefined

  if (guardStates && typeof guardStates.values === 'function') {
    for (const state of guardStates.values()) {
      if (state?.rotatedRememberCookie) {
        if (!cookies.includes(state.rotatedRememberCookie))
          cookies.push(state.rotatedRememberCookie)
        state.rotatedRememberCookie = undefined
      }
    }
  }

  // Fallback for apps/tests that expose a global Auth facade with rotatedRememberCookie()
  const globalAuth = (globalThis as {
    Auth?: {
      consumeRotatedRememberCookie?: () => string | undefined
      rotatedRememberCookie?: (options?: { consume?: boolean }) => string | undefined
      clearRotatedRememberCookie?: () => void
    }
  }).Auth

  if (globalAuth) {
    try {
      let cookie: string | undefined

      if (typeof globalAuth.consumeRotatedRememberCookie === 'function') {
        cookie = globalAuth.consumeRotatedRememberCookie()
      }
      else if (typeof globalAuth.rotatedRememberCookie === 'function') {
        cookie = globalAuth.rotatedRememberCookie({ consume: true })
        if (typeof globalAuth.clearRotatedRememberCookie === 'function')
          globalAuth.clearRotatedRememberCookie()
      }

      if (typeof cookie === 'string' && cookie.length > 0 && !cookies.includes(cookie))
        cookies.push(cookie)
    }
    catch {
      // Optional global Auth facade fallback — ignore if unavailable
    }
  }

  return cookies
}

export function applyRotatedRememberCookie(req: EnhancedRequest, response: Response): Response {
  const cookies = consumeRotatedRememberCookies(req)
  if (cookies.length === 0)
    return response

  const existing = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : []
  const toAppend = cookies.filter(c => !existing.includes(c))
  if (toAppend.length === 0)
    return response

  try {
    for (const cookie of toAppend)
      response.headers.append('Set-Cookie', cookie)
    return response
  }
  catch {
    const headers = new Headers(response.headers)
    for (const cookie of toAppend)
      headers.append('Set-Cookie', cookie)
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }
}

export function applyPendingFlashInputCookie(
  req: EnhancedRequest,
  response: Response,
  isSecure: boolean,
): Response {
  const pending = req._pendingFlashInput
  if (!pending)
    return response

  const existingCookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : []
  if (existingCookies.some(c => c.startsWith(`${FLASH_OLD_INPUT_COOKIE}=`)))
    return response

  const secureAttr = isSecure ? '; Secure' : ''
  const cookieVal = `${FLASH_OLD_INPUT_COOKIE}=${encodeFlashInput(pending)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=60${secureAttr}`

  try {
    response.headers.append('Set-Cookie', cookieVal)
    return response
  }
  catch {
    const headers = new Headers(response.headers)
    headers.append('Set-Cookie', cookieVal)
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }
}

export function splitSetCookieHeader(header: string): { name: string, value: string, attributes: string } | null {
  const semiIdx = header.indexOf(';')
  const pair = semiIdx === -1 ? header : header.slice(0, semiIdx)
  const attributes = semiIdx === -1 ? '' : header.slice(semiIdx)
  const eqIdx = pair.indexOf('=')
  if (eqIdx <= 0)
    return null

  const name = pair.slice(0, eqIdx).trim()
  const value = pair.slice(eqIdx + 1).trim()
  if (!name)
    return null

  return { name, value, attributes }
}

/**
 * Consume `request._encryptCookiesOptions` (stamped by `encrypt.cookies`
 * middleware) and encrypt/sign all non-exempt outgoing `Set-Cookie` headers.
 */
export async function applyEncryptCookiesIfConfigured(req: EnhancedRequest, response: Response): Promise<Response> {
  const options = req._encryptCookiesOptions
  if (!options)
    return response

  const setCookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : []
  if (setCookies.length === 0)
    return response

  const sec = await (routerSecurityCookiesModule ??= import('@stacksjs/security'))
  const except = new Set(options.except ?? DEFAULT_ENCRYPT_COOKIES_EXCEPT)
  const mode = options.mode ?? 'encrypt'
  const newHeaders = new Headers(response.headers)
  newHeaders.delete('set-cookie')

  for (const rawSetCookie of setCookies) {
    const parsed = splitSetCookieHeader(rawSetCookie)

    if (!parsed) {
      newHeaders.append('set-cookie', rawSetCookie)
      continue
    }

    const isDeletion = parsed.value === ''
      && /(?:^|;\s*)(?:max-age\s*=\s*0|expires\s*=\s*thu,\s*01\s+jan\s+1970)/i.test(parsed.attributes)

    if (except.has(parsed.name) || isDeletion) {
      newHeaders.append('set-cookie', rawSetCookie)
      continue
    }

    const protectedValue = mode === 'sign'
      ? await sec.signCookie(parsed.name, parsed.value, options)
      : await sec.encryptCookie(parsed.name, parsed.value, options)
    newHeaders.append('set-cookie', `${parsed.name}=${protectedValue}${parsed.attributes}`)
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: newHeaders,
  })
}
