/**
 * Hardened SSRF IP / CIDR Classifier (IPv4, IPv6 & IPv4-Mapped IPv6).
 *
 * Blocks loopback, RFC 1918 private networks, link-local / AWS IMDS (169.254.169.254),
 * CGNAT (100.64.0.0/10), multicast, IPv6 ULA (`fc00::/7`), and IPv4-mapped IPv6
 * bypasses (`::ffff:127.0.0.1`, `::ffff:7f00:1`).
 */

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.trim().split('.')
  if (parts.length !== 4)
    return null
  const nums = parts.map(p => /^\d{1,3}$/.test(p) ? Number(p) : -1)
  if (nums.some(n => n < 0 || n > 255))
    return null
  return nums as [number, number, number, number]
}

export function isBlockedSsrfIp(rawIp: string): { blocked: boolean, reason?: string } {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!ip)
    return { blocked: true, reason: 'empty_ip' }

  // Unwrap IPv4-mapped IPv6 addresses: ::ffff:a.b.c.d or ::ffff:xxxx:yyyy
  if (ip.startsWith('::ffff:')) {
    const tail = ip.slice(7)
    if (tail.includes('.'))
      return isBlockedSsrfIp(tail)
    const hexParts = tail.split(':')
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0], 16)
      const lo = Number.parseInt(hexParts[1], 16)
      if (!Number.isNaN(hi) && !Number.isNaN(lo))
        return isBlockedSsrfIp(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`)
    }
    return { blocked: true, reason: 'ipv4_mapped_ipv6' }
  }

  const v4 = parseIpv4Octets(ip)
  if (v4) {
    const [a, b] = v4
    if (a === 0)
      return { blocked: true, reason: 'ipv4_unspecified' }
    if (a === 127)
      return { blocked: true, reason: 'ipv4_loopback' }
    if (a === 10)
      return { blocked: true, reason: 'ipv4_rfc1918_10' }
    if (a === 172 && b >= 16 && b <= 31)
      return { blocked: true, reason: 'ipv4_rfc1918_172' }
    if (a === 192 && b === 168)
      return { blocked: true, reason: 'ipv4_rfc1918_192' }
    if (a === 169 && b === 254)
      return { blocked: true, reason: 'ipv4_link_local_imds' }
    if (a === 100 && b >= 64 && b <= 127)
      return { blocked: true, reason: 'ipv4_cgnat' }
    if (a >= 224)
      return { blocked: true, reason: 'ipv4_multicast_or_reserved' }
    return { blocked: false }
  }

  // IPv6 checks
  if (ip === '::' || ip === '::1')
    return { blocked: true, reason: 'ipv6_loopback_or_unspecified' }
  if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb'))
    return { blocked: true, reason: 'ipv6_link_local' }
  if (ip.startsWith('fc') || ip.startsWith('fd'))
    return { blocked: true, reason: 'ipv6_ula_private' }
  if (ip.startsWith('ff'))
    return { blocked: true, reason: 'ipv6_multicast' }

  return { blocked: false }
}

export function validateOutboundSsrfUrl(rawUrl: string, resolvedIps: string[] = []): {
  allowed: boolean
  reason?: string
} {
  let u: URL
  try {
    u = new URL(rawUrl)
  }
  catch {
    return { allowed: false, reason: 'invalid_url' }
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:')
    return { allowed: false, reason: `disallowed_scheme:${u.protocol}` }

  const host = u.hostname.toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local'))
    return { allowed: false, reason: 'local_hostname_blocked' }

  const hostIpCheck = parseIpv4Octets(host) || host.includes(':') ? isBlockedSsrfIp(host) : { blocked: false }
  if (hostIpCheck.blocked)
    return { allowed: false, reason: hostIpCheck.reason }

  for (const ip of resolvedIps) {
    const check = isBlockedSsrfIp(ip)
    if (check.blocked)
      return { allowed: false, reason: `resolved_ip_blocked:${check.reason}` }
  }

  return { allowed: true }
}
