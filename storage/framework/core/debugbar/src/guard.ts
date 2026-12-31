/**
 * Who may talk to the debugbar.
 *
 * A dev server is often reachable from more than the machine it runs on: a
 * `0.0.0.0` bind, a tunnel, a phone on the same network. The records hold
 * request data and one endpoint issues sign-in tokens, so by default
 * everything under `/__debugbar/` answers only a client on this machine,
 * asking for this machine by a local name.
 */
import type { DebugbarAuthorizeFn } from './types'

const IPV4_OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)'
const LOOPBACK_V4 = new RegExp(`^127(?:\\.${IPV4_OCTET}){3}$`)

function normalizeIp(address: string | null | undefined): string {
  if (!address)
    return ''

  const value = address.trim().toLowerCase().replace(/^\[|\]$/g, '')
  return value.startsWith('::ffff:') ? value.slice(7) : value
}

export function isLoopbackAddress(address: string | null | undefined): boolean {
  if (!address)
    return false

  const value = normalizeIp(address)
  if (value === '::1' || value === 'localhost')
    return true

  return LOOPBACK_V4.test(value)
}

export function isIpAllowed(address: string | null | undefined, allowedIps: readonly string[] | undefined): boolean {
  if (!address || !Array.isArray(allowedIps) || allowedIps.length === 0)
    return false

  const normalized = normalizeIp(address)
  if (!normalized)
    return false

  for (const candidate of allowedIps) {
    if (typeof candidate !== 'string')
      continue

    const normCandidate = normalizeIp(candidate)
    if (normCandidate && normCandidate === normalized)
      return true
  }

  return false
}

function stripPort(host: string): string | null {
  let name = host.trim().toLowerCase()
  if (!name)
    return null

  if (name.startsWith('[')) {
    const close = name.indexOf(']')
    if (close === -1)
      return null

    name = name.slice(1, close)
  }
  else {
    name = name.replace(/:\d+$/, '')
  }

  return name
}

function isDotTestHost(host: string | null | undefined): boolean {
  if (!host)
    return false

  const name = stripPort(host)
  return name !== null && name.endsWith('.test')
}

/** A hostname that can only resolve to this machine, or the app's own dev host. */
export function isLocalHostname(host: string | null | undefined, appUrl?: string): boolean {
  if (!host)
    return false

  const name = stripPort(host)
  if (!name)
    return false
  if (isLoopbackAddress(name) || name === 'localhost' || name.endsWith('.localhost') || name.endsWith('.test'))
    return true

  if (appUrl) {
    try {
      const app = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(appUrl) ? appUrl : `https://${appUrl}`).hostname.toLowerCase()
      // Only a local-looking app host counts. An app whose URL is its public
      // domain must not make that domain a way in.
      if (name === app && (app === 'localhost' || app.endsWith('.localhost') || app.endsWith('.test') || isLoopbackAddress(app)))
        return true
    }
    catch { /* an unparsable app URL adds nothing */ }
  }

  return false
}

export interface LocalRequestOptions {
  allowRemote?: boolean
  /** Explicit IP allow-list required when `allowRemote: true` if no `authorize` callback is provided. */
  allowedIps?: readonly string[]
  /** Set true when the caller enforces an async `authorize` callback for `allowRemote: true`. */
  hasAuthorize?: boolean
  /** Trusted reverse-proxy peer IPs whose forwarding headers may be honored. */
  trustedProxies?: readonly string[]
  appUrl?: string
  /**
   * The socket peer the server resolved. `undefined` when the caller has no
   * way to know it, in which case only the headers are judged. `null` when it
   * tried and could not, which is refused.
   */
  peer?: string | null
}

/**
 * Whether a request comes from this machine and asks for it by a local name.
 *
 * When `allowRemote: true` is set, this fails CLOSED unless either `allowedIps`
 * matches the peer or `hasAuthorize: true` signals that an explicit `authorize`
 * callback will adjudicate the request.
 */
export function isLocalRequest(request: Request, options: LocalRequestOptions = {}): boolean {
  if (options.allowRemote === true) {
    if (options.hasAuthorize === true)
      return true
    if (Array.isArray(options.allowedIps) && options.allowedIps.length > 0)
      return isIpAllowed(options.peer, options.allowedIps)
    // Fail closed when allowRemote is enabled without an explicit authorize gate or allowedIps.
    return false
  }

  if (options.peer !== undefined && !isLoopbackAddress(options.peer))
    return false

  const forwarded = request.headers.get('x-forwarded-for')
  if (forwarded && !forwarded.split(',').every(entry => isLoopbackAddress(entry)))
    return false

  // Also check single-value proxy/CDN client IP headers so reverse proxies or
  // tunnels that omit X-Forwarded-For cannot be mistaken for local clients.
  for (const headerName of ['x-real-ip', 'cf-connecting-ip', 'true-client-ip']) {
    const ip = request.headers.get(headerName)
    if (ip && !isLoopbackAddress(ip))
      return false
  }

  // RFC 7239 Forwarded header (`for=...;host=...`)
  const rfcForwarded = request.headers.get('forwarded')

  if (rfcForwarded) {
    for (const part of rfcForwarded.split(',')) {
      const forMatch = /\bfor=(?:"([^"]+)"|([^;\s]+))/i.exec(part)
      const forValue = (forMatch?.[1] ?? forMatch?.[2])?.replace(/^\[|\]$/g, '').replace(/:\d+$/, '')
      if (forValue && !isLoopbackAddress(forValue))
        return false

      const hostMatch = /\bhost=(?:"([^"]+)"|([^;\s]+))/i.exec(part)
      const hostValue = hostMatch?.[1] ?? hostMatch?.[2]

      if (hostValue) {
        if (!isLocalHostname(hostValue, options.appUrl))
          return false
        if (isDotTestHost(hostValue) && !isLoopbackAddress(options.peer))
          return false
      }
    }
  }

  const forwardedHost = request.headers.get('x-forwarded-host')

  if (forwardedHost) {
    const entries = forwardedHost.split(',')
    if (!entries.every(entry => isLocalHostname(entry, options.appUrl)))
      return false
    // Matching `*.test` via X-Forwarded-Host requires a verified loopback peer.
    if (entries.some(entry => isDotTestHost(entry)) && !isLoopbackAddress(options.peer))
      return false
  }

  let host = request.headers.get('host')

  if (!host) {
    try {
      host = new URL(request.url).host
    }
    catch {
      return false
    }
  }

  if (!isLocalHostname(host, options.appUrl))
    return false
  // Matching `*.test` requires a verified loopback peer to prevent non-loopback spoofing.
  if (isDotTestHost(host) && !isLoopbackAddress(options.peer))
    return false

  return true
}

export interface AuthorizeRequestOptions extends LocalRequestOptions {
  authorize?: DebugbarAuthorizeFn
}

/**
 * Full async authorization gate for debugbar/Telescope/Pulse requests.
 *
 * - When `allowRemote: true`:
 *   - Requires an explicit `authorize` callback or non-empty `allowedIps`.
 *   - If neither is configured, fails closed (`false`).
 *   - If `allowedIps` is configured, the peer must match it (or `authorize` must also approve if both are given).
 *   - If `authorize` is configured, it must return truthy (throwing fails closed).
 * - Otherwise delegates to `isLocalRequest`.
 */
export async function authorizeDebugbarRequest(request: Request, options: AuthorizeRequestOptions = {}): Promise<boolean> {
  if (options.allowRemote === true) {
    const hasAuthorize = typeof options.authorize === 'function'
    const hasAllowedIps = Array.isArray(options.allowedIps) && options.allowedIps.length > 0
    if (!hasAuthorize && !hasAllowedIps)
      return false

    if (hasAllowedIps && !isIpAllowed(options.peer, options.allowedIps)) {
      // If allowedIps is set alongside authorize, still fail if IP is not allowed unless peer is loopback?
      // Require IP to be allowed whenever allowedIps is configured.
      return false
    }

    if (hasAuthorize) {
      try {
        return Boolean(await options.authorize!(request))
      }
      catch {
        return false
      }
    }

    return true
  }

  return isLocalRequest(request, options)
}

export interface SameOriginOptions {
  /** Peer IP of the incoming socket connection. */
  peer?: string | null
  /** Trusted reverse-proxy peer IPs whose `X-Forwarded-Host` header may be honored. */
  trustedProxies?: readonly string[]
  /** Explicitly trust `X-Forwarded-Host` for this call (e.g. behind a verified proxy). */
  trustProxy?: boolean
}

/**
 * Whether a state-changing request was made by a page of this same origin.
 *
 * `X-Forwarded-Host` is only considered when the request comes through a
 * configured trusted proxy (`trustedProxies` matching `peer`, or `trustProxy: true`).
 */
export function isSameOriginRequest(request: Request, options: SameOriginOptions = {}): boolean {
  const site = request.headers.get('sec-fetch-site')
  if (site && site !== 'same-origin')
    return false

  const origin = request.headers.get('origin')

  if (origin) {
    let originHost: string

    try {
      originHost = new URL(origin).host.toLowerCase()
    }
    catch {
      return false
    }

    const directHost = request.headers.get('host')?.trim().toLowerCase()
    const hosts: string[] = []
    if (directHost)
      hosts.push(directHost)

    const proxyTrusted = options.trustProxy === true
      || (Array.isArray(options.trustedProxies) && isIpAllowed(options.peer, options.trustedProxies))

    if (proxyTrusted) {
      const forwardedHost = request.headers.get('x-forwarded-host')

      if (forwardedHost) {
        for (const entry of forwardedHost.split(',')) {
          const trimmed = entry.trim().toLowerCase()
          if (trimmed && isLocalHostname(trimmed))
            hosts.push(trimmed)
        }
      }
    }

    try {
      hosts.push(new URL(request.url).host.toLowerCase())
    }
    catch { /* the headers are enough */ }
    if (!hosts.includes(originHost))
      return false
  }

  return true
}

/** Compare two secrets without leaking where they differ. */
export function tokensMatch(given: string | null | undefined, expected: string): boolean {
  if (typeof given !== 'string' || given.length !== expected.length || expected.length === 0)
    return false

  let difference = 0
  for (let index = 0; index < expected.length; index++)
    difference |= given.charCodeAt(index) ^ expected.charCodeAt(index)
  return difference === 0
}
