import { addressInRanges, clientAddress, Middleware, peerAddress, PRIVATE_NETWORK_RANGES, trustedProxies } from '@stacksjs/router'

export interface TrustProxiesOptions {
  /**
   * Trusted proxy IPs, CIDRs (IPv4 or IPv6), or `'*'` to trust all proxies.
   * Defaults to `config.security.trustedProxies` or loopback/private networks.
   */
  proxies?: readonly string[]
  /** Override socket peer IP (primarily for unit tests). */
  peerIp?: string | null
}

export interface NormalizedProxyInfo {
  trusted: boolean
  peerIp: string | null
  clientIp: string | null
  host: string | null
  proto: string | null
  port: string | null
}

/**
 * Determine whether `ip` is in the list of trusted proxy IPs/CIDRs.
 */
export function isTrustedProxyIp(ip: string | null | undefined, proxies?: readonly string[]): boolean {
  if (!ip)
    return false

  const list = proxies && proxies.length > 0 ? proxies : PRIVATE_NETWORK_RANGES
  return list.some(entry => ['*', '**'].includes(entry.trim())) || addressInRanges(ip, list)
}

function rightmostForwardedValue(header: string | null): string | null {
  if (!header)
    return null

  const parts = header.split(',').map(p => p.trim()).filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1]! : null
}

function rightmostUntrustedXff(header: string | null, proxies: readonly string[]): string | null {
  if (!header)
    return null

  const hops = header.split(',').map(p => p.trim()).filter(Boolean)

  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = hops[i]!
    if (!isTrustedProxyIp(hop, proxies))
      return hop
  }

  return hops[0] ?? null
}

/**
 * Normalize `X-Forwarded-*` headers on an incoming request according to
 * whether the socket peer IP is a trusted proxy.
 *
 * - If trusted: resolves `clientIp`, `host`, `proto`, `port` from forwarding
 *   headers and normalizes the `X-Forwarded-*` headers to single clean values.
 * - If untrusted: strips spoofed `X-Forwarded-*` headers and preserves only
 *   the direct peer / request URL metadata.
 */
export function normalizeTrustedProxyHeaders(
  request: Request,
  options: TrustProxiesOptions = {},
): NormalizedProxyInfo {
  const proxies = options.proxies ?? trustedProxies() ?? PRIVATE_NETWORK_RANGES
  const peerIp = options.peerIp !== undefined ? options.peerIp : peerAddress(request)
  const trusted = isTrustedProxyIp(peerIp, proxies)

  let urlHost: string | null = null
  let urlProto: string | null = null
  let urlPort: string | null = null

  try {
    const parsed = new URL(request.url)
    urlHost = parsed.host || null
    urlProto = parsed.protocol.replace(':', '') || null
    urlPort = parsed.port || (urlProto === 'https' ? '443' : '80')
  }
  catch {
    // Malformed URL
  }

  if (!trusted) {
    try {
      request.headers.delete('x-forwarded-for')
      request.headers.delete('x-forwarded-host')
      request.headers.delete('x-forwarded-proto')
      request.headers.delete('x-forwarded-port')
      request.headers.delete('forwarded')
      request.headers.delete('x-real-ip')
      request.headers.delete('cf-connecting-ip')
      request.headers.delete('true-client-ip')
      request.headers.delete('x-client-ip')
    }
    catch {
      // Immutable headers
    }

    return {
      trusted: false,
      peerIp: peerIp ?? null,
      clientIp: peerIp ?? null,
      host: request.headers.get('host') ?? urlHost,
      proto: urlProto,
      port: urlPort,
    }
  }

  const resolvedClientIp = clientAddress(request, { trustedProxies: proxies })
    ?? rightmostUntrustedXff(request.headers.get('x-forwarded-for'), proxies)
    ?? peerIp
    ?? null
  const resolvedHost = rightmostForwardedValue(request.headers.get('x-forwarded-host'))
    ?? request.headers.get('host')
    ?? urlHost
  const rawProto = rightmostForwardedValue(request.headers.get('x-forwarded-proto'))?.toLowerCase()
  const resolvedProto = rawProto === 'http' || rawProto === 'https' ? rawProto : urlProto
  const rawPort = rightmostForwardedValue(request.headers.get('x-forwarded-port'))
  const resolvedPort = rawPort && /^\d{1,5}$/.test(rawPort)
    ? rawPort
    : (resolvedProto === 'https' ? '443' : urlPort)

  try {
    if (resolvedClientIp)
      request.headers.set('x-forwarded-for', resolvedClientIp)
    if (resolvedHost)
      request.headers.set('x-forwarded-host', resolvedHost)
    if (resolvedProto)
      request.headers.set('x-forwarded-proto', resolvedProto)
    if (resolvedPort)
      request.headers.set('x-forwarded-port', resolvedPort)
  }
  catch {
    // Immutable headers
  }

  return {
    trusted: true,
    peerIp: peerIp ?? null,
    clientIp: resolvedClientIp,
    host: resolvedHost,
    proto: resolvedProto,
    port: resolvedPort,
  }
}

export function createTrustProxiesMiddleware(options: TrustProxiesOptions = {}) {
  return async <TRequest extends Request>(
    request: TRequest,
    next: (req: TRequest) => Promise<Response> | Response,
  ): Promise<Response> => {
    const info = normalizeTrustedProxyHeaders(request, options)
    const target = request as unknown as Record<string, unknown>
    target._trustedProxy = info
    if (info.clientIp)
      target._clientIp = info.clientIp
    return await next(request)
  }
}

/**
 * Trust Proxies Middleware (`trust.proxies`)
 *
 * Normalizes `X-Forwarded-*` headers when the connecting peer IP matches
 * `config.security.trustedProxies`, and strips untrusted forwarding headers.
 */
export default new Middleware({
  name: 'trust.proxies',
  priority: 0,

  handle(request) {
    const param = request._middlewareParams?.['trust.proxies']
    const paramProxies = param
      ? param.split(',').map(item => item.trim()).filter(Boolean)
      : undefined

    const info = normalizeTrustedProxyHeaders(request as unknown as Request, {
      proxies: paramProxies,
    })
    const target = request as unknown as Record<string, unknown>
    target._trustedProxy = info
    if (info.clientIp)
      target._clientIp = info.clientIp
  },
})
