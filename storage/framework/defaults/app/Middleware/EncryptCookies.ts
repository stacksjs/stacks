import type { EncryptCookiesMiddlewareOptions } from '@stacksjs/security'
import { config } from '@stacksjs/config'
import { Middleware } from '@stacksjs/router'
import { createEncryptCookiesMiddleware, decryptCookie, encryptCookie, signCookie, verifySignedCookie } from '@stacksjs/security'

const DEFAULT_EXCEPT_COOKIES = [
  'X-CSRF-Token',
  'csrf-token',
  'stacks_form_flash',
]

export interface EncryptCookiesConfig extends EncryptCookiesMiddlewareOptions {
  enabled?: boolean
}

function resolveEncryptCookiesOptions(param?: string): EncryptCookiesMiddlewareOptions {
  const configured = (config.security as { encryptCookies?: EncryptCookiesConfig } | undefined)?.encryptCookies
  const paramExcept = param
    ? param.split(',').map(name => name.trim()).filter(Boolean)
    : []
  const except = [...new Set([
    ...DEFAULT_EXCEPT_COOKIES,
    ...(configured?.except ?? []),
    ...paramExcept,
  ])]

  return {
    except,
    mode: configured?.mode ?? 'encrypt',
    key: configured?.key,
    previousKeys: configured?.previousKeys,
  }
}

function parseCookieHeader(header: string): Array<{ name: string, value: string }> {
  const result: Array<{ name: string, value: string }> = []
  for (const part of header.split(';')) {
    const trimmed = part.trim()
    if (!trimmed)
      continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx <= 0)
      continue
    const name = trimmed.slice(0, eqIdx).trim()
    const value = trimmed.slice(eqIdx + 1).trim()
    if (name)
      result.push({ name, value })
  }
  return result
}

function splitSetCookie(header: string): { name: string, value: string, attributes: string } | null {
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
 * Standard `(request, next) => Response` cookie encryption middleware
 * wrapping `@stacksjs/security`'s `createEncryptCookiesMiddleware`.
 */
export function encryptCookiesMiddleware(options: EncryptCookiesMiddlewareOptions = {}) {
  const merged = {
    ...resolveEncryptCookiesOptions(),
    ...options,
    except: options.except ?? resolveEncryptCookiesOptions().except,
  }
  return createEncryptCookiesMiddleware(merged)
}

/**
 * Decrypt/verify all non-exempt cookies on an incoming Request, returning a
 * map of cookie names to plaintext values.
 */
export async function decryptRequestCookies(
  request: Request,
  options: EncryptCookiesMiddlewareOptions = {},
): Promise<Record<string, string>> {
  const cookieHeader = request.headers.get('cookie')
  if (!cookieHeader)
    return {}

  const except = new Set(options.except ?? DEFAULT_EXCEPT_COOKIES)
  const mode = options.mode ?? 'encrypt'
  const decrypted: Record<string, string> = {}

  for (const { name, value } of parseCookieHeader(cookieHeader)) {
    if (except.has(name)) {
      decrypted[name] = value
      continue
    }
    const plain = mode === 'sign'
      ? await verifySignedCookie(name, value, options)
      : await decryptCookie(name, value, options)
    if (plain !== null)
      decrypted[name] = plain
  }

  return decrypted
}

/**
 * Encrypt/sign all non-exempt outgoing `Set-Cookie` headers on a Response.
 */
export async function encryptResponseCookies(
  response: Response,
  options: EncryptCookiesMiddlewareOptions = {},
): Promise<Response> {
  const setCookies = response.headers.getSetCookie()
  if (setCookies.length === 0)
    return response

  const except = new Set(options.except ?? DEFAULT_EXCEPT_COOKIES)
  const mode = options.mode ?? 'encrypt'
  const newHeaders = new Headers(response.headers)
  newHeaders.delete('set-cookie')

  for (const rawSetCookie of setCookies) {
    const parsed = splitSetCookie(rawSetCookie)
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
      ? await signCookie(parsed.name, parsed.value, options)
      : await encryptCookie(parsed.name, parsed.value, options)

    newHeaders.append('set-cookie', `${parsed.name}=${protectedValue}${parsed.attributes}`)
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: newHeaders,
  })
}

/**
 * Encrypt Cookies Middleware (`encrypt.cookies`)
 *
 * Decrypts incoming request cookies and marks the request so outgoing
 * `Set-Cookie` headers are encrypted with AES-256-GCM (or signed with HMAC-SHA256)
 * using `@stacksjs/security`.
 */
export default new Middleware({
  name: 'encrypt.cookies',
  priority: 2,

  async handle(request) {
    const param = request._middlewareParams?.['encrypt.cookies']
    const options = resolveEncryptCookiesOptions(param)
    ;(request as unknown as Record<string, unknown>)._encryptCookiesOptions = options

    const decrypted = await decryptRequestCookies(request as unknown as Request, options)
    if (Object.keys(decrypted).length > 0) {
      const target = request as unknown as { cookies?: Record<string, string>, _decryptedCookies?: Record<string, string> }
      target._decryptedCookies = decrypted
      if (target.cookies && typeof target.cookies === 'object') {
        Object.assign(target.cookies, decrypted)
      }
      else {
        target.cookies = { ...decrypted }
      }
    }
  },
})
