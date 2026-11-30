/**
 * Who may talk to the debugbar.
 *
 * A dev server is often reachable from more than the machine it runs on: a
 * `0.0.0.0` bind, a tunnel, a phone on the same network. The records hold
 * request data and one endpoint issues sign-in tokens, so by default
 * everything under `/__debugbar/` answers only a client on this machine,
 * asking for this machine by a local name.
 */

const IPV4_OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)'
const LOOPBACK_V4 = new RegExp(`^127(?:\\.${IPV4_OCTET}){3}$`)

export function isLoopbackAddress(address: string | null | undefined): boolean {
  if (!address)
    return false
  const value = address.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (value === '::1' || value === 'localhost')
    return true
  const v4 = value.startsWith('::ffff:') ? value.slice(7) : value
  return LOOPBACK_V4.test(v4)
}

/** A hostname that can only resolve to this machine, or the app's own dev host. */
export function isLocalHostname(host: string | null | undefined, appUrl?: string): boolean {
  if (!host)
    return false
  let name = host.trim().toLowerCase()
  // Strip the port, minding a bracketed IPv6 literal.
  if (name.startsWith('[')) {
    const close = name.indexOf(']')
    if (close === -1)
      return false
    name = name.slice(1, close)
  }
  else {
    name = name.replace(/:\d+$/, '')
  }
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
 * The forwarding headers are checked as well as the peer because a tunnel or
 * a reverse proxy connects from loopback on behalf of somebody who is not.
 * The Host check closes DNS rebinding: a page on another origin can point a
 * name it controls at 127.0.0.1, and its requests then arrive from loopback
 * carrying that name.
 */
export function isLocalRequest(request: Request, options: LocalRequestOptions = {}): boolean {
  if (options.allowRemote === true)
    return true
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
      if (hostValue && !isLocalHostname(hostValue, options.appUrl))
        return false
    }
  }

  const forwardedHost = request.headers.get('x-forwarded-host')
  if (forwardedHost && !forwardedHost.split(',').every(entry => isLocalHostname(entry, options.appUrl)))
    return false

  let host = request.headers.get('host')
  if (!host) {
    try {
      host = new URL(request.url).host
    }
    catch {
      return false
    }
  }
  return isLocalHostname(host, options.appUrl)
}

/**
 * Whether a state-changing request was made by a page of this same origin.
 *
 * A browser says so itself: `Sec-Fetch-Site` on every request, `Origin` on
 * every cross-origin or non-GET one. A request carrying neither did not come
 * from a browser page, and is judged by the token check alone.
 */
export function isSameOriginRequest(request: Request): boolean {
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
    // Only consider x-forwarded-host when it names a local dev host, preventing
    // remote attackers from spoofing X-Forwarded-Host to bypass same-origin checks.
    const forwardedHost = request.headers.get('x-forwarded-host')
    if (forwardedHost) {
      for (const entry of forwardedHost.split(',')) {
        const trimmed = entry.trim().toLowerCase()
        if (trimmed && isLocalHostname(trimmed))
          hosts.push(trimmed)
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
