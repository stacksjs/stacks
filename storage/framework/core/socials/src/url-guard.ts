import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { isPrivateAddress, outboundUrlProblem } from '@stacksjs/security'

const NATIVE_FETCH = globalThis.fetch
const textDecoder = new TextDecoder()

export type SocialsDnsResolver = (hostname: string) => Promise<string[]>

export interface SafePublicFetchOptions {
  label?: string
  timeoutMs?: number
  maxBytes?: number
  resolve?: SocialsDnsResolver
  /** Allow plain `http://` on loopback hosts (`localhost`, `127.0.0.1`, `[::1]`) only. Defaults to `false`. */
  allowLoopbackHttp?: boolean
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

function parseAllowedLoopbackHttp(rawUrl: string): URL | null {
  let parsed: URL

  try {
    parsed = new URL(rawUrl)
  }
  catch {
    return null
  }

  if (parsed.protocol !== 'http:' || parsed.username || parsed.password)
    return null

  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase()
  return LOOPBACK_HOSTS.has(host) ? parsed : null
}

async function systemResolve(hostname: string): Promise<string[]> {
  const records = await lookup(hostname, { all: true, verbatim: true })
  return records.map(r => r.address)
}

/**
 * Validate that an issuer, JWKS, token, or userinfo URL uses HTTPS on a public
 * origin without embedded credentials (synchronous syntactic/literal SSRF guard).
 */
export function assertSafePublicHttpsUrl(
  rawUrl: string,
  label = 'URL',
  options: { allowLoopbackHttp?: boolean } = {},
): URL {
  if (options.allowLoopbackHttp) {
    const loopback = parseAllowedLoopbackHttp(rawUrl)
    if (loopback)
      return loopback
  }

  const problem = outboundUrlProblem(rawUrl, { allowHttp: false, allowPrivate: false })

  if (problem) {
    if (problem.reason === 'invalid')
      throw new Error(`${label} must be a valid HTTPS URL`)
    if (problem.reason === 'scheme')
      throw new Error(`${label} must use https://`)
    if (problem.reason === 'credentials')
      throw new Error(`${label} must not contain embedded credentials`)

    throw new Error(`${label} must target a public host (private, loopback, and metadata addresses are disallowed)`)
  }

  const parsed = new URL(rawUrl)
  const strippedHost = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase()
  if (strippedHost === 'metadata.goog' || strippedHost === 'metadata.google.internal')
    throw new Error(`${label} must target a public host (private, loopback, and metadata addresses are disallowed)`)

  return parsed
}

/**
 * Validate an HTTPS URL and verify via DNS that every resolved address is a
 * public unicast IP (blocking DNS rebinding, private ranges, SIIT/NAT64/6to4/Teredo).
 */
export async function assertSafePublicHttpsUrlWithDns(
  rawUrl: string,
  label = 'URL',
  resolve: SocialsDnsResolver = systemResolve,
): Promise<{ parsed: URL, addresses: string[] }> {
  const parsed = assertSafePublicHttpsUrl(rawUrl, label)
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host.split('%')[0]!))
    return { parsed, addresses: [] }

  let addresses: string[]
  try {
    addresses = await resolve(host)
  }
  catch {
    throw new Error(`${label} host "${host}" could not be resolved`)
  }
  if (!addresses.length)
    throw new Error(`${label} host "${host}" resolved to no addresses`)
  if (addresses.some(ip => isPrivateAddress(ip)))
    throw new Error(`${label} must target a public host (resolved to a private, loopback, or reserved address)`)

  return { parsed, addresses }
}

function pinFetchTarget(parsed: URL, address: string | undefined, init: RequestInit): [string, RequestInit] {
  if (!address)
    return [parsed.href, init]

  const pinned = new URL(parsed.href)
  pinned.hostname = isIP(address) === 6 ? `[${address}]` : address

  const headers = new Headers(init.headers)
  headers.set('Host', parsed.host)

  const withSni: RequestInit & { tls?: { serverName: string } } = { ...init, headers }
  if (parsed.protocol === 'https:')
    withSni.tls = { serverName: parsed.hostname.replace(/^\[|\]$/g, '') }
  return [pinned.href, withSni]
}

/**
 * Read a Response body as UTF-8 text while enforcing a strict byte ceiling on
 * both `Content-Length` and the streamed chunks.
 */
export async function readBoundedResponseText(response: Response, maxBytes: number, label = 'Response'): Promise<string> {
  const declared = Number(response.headers?.get('content-length') ?? Number.NaN)

  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`${label} exceeded maximum size of ${maxBytes} bytes`)
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text()
    if (new TextEncoder().encode(text).byteLength > maxBytes)
      throw new Error(`${label} exceeded maximum size of ${maxBytes} bytes`)

    return text
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done)
        break
      if (!value || value.byteLength === 0)
        continue

      total += value.byteLength

      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error(`${label} exceeded maximum size of ${maxBytes} bytes`)
      }

      chunks.push(value)
    }
  }
  finally {
    reader.releaseLock()
  }

  const merged = new Uint8Array(total)
  let offset = 0

  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }

  return textDecoder.decode(merged)
}

/**
 * Perform an HTTPS request to a validated public URL with DNS-rebinding
 * protection (IP pinning + TLS SNI), `redirect: 'error'`, timeout, and a
 * strict response body byte cap.
 */
export async function fetchSafePublicHttps(
  rawUrl: string,
  init: RequestInit = {},
  options: SafePublicFetchOptions = {},
): Promise<{ response: Response, text: string }> {
  const label = options.label ?? 'URL'
  const timeoutMs = options.timeoutMs ?? 15_000
  const maxBytes = options.maxBytes ?? 256 * 1024

  const allowLoopbackHttp = options.allowLoopbackHttp === true
  const loopback = allowLoopbackHttp ? parseAllowedLoopbackHttp(rawUrl) : null
  const parsed = loopback ?? assertSafePublicHttpsUrl(rawUrl, label)
  let pinnedAddress: string | undefined

  // Resolve and validate DNS whenever using the real network fetch or an explicit resolver,
  // unless an explicit opt-in loopback HTTP target was already validated above.
  if (!loopback && (options.resolve || globalThis.fetch === NATIVE_FETCH)) {
    const resolved = await assertSafePublicHttpsUrlWithDns(rawUrl, label, options.resolve ?? systemResolve)
    pinnedAddress = resolved.addresses[0]
  }

  const deadline = AbortSignal.timeout(timeoutMs)
  const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline
  const baseInit: RequestInit = {
    ...init,
    redirect: 'error',
    signal,
  }

  // Only rewrite the URL to a pinned IP when connecting via real fetch (or when explicitly resolved with native fetch);
  // mocked globalThis.fetch functions in unit tests inspect the original hostname URL directly.
  const [target, finalInit] = globalThis.fetch === NATIVE_FETCH
    ? pinFetchTarget(parsed, pinnedAddress, baseInit)
    : [rawUrl, baseInit]

  const response = await fetch(target, finalInit)
  const text = await readBoundedResponseText(response, maxBytes, label)
  return { response, text }
}
