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

function expandIpv6ToBigInt(rawIp: string): bigint | null {
  let clean = rawIp.split('%')[0]!
  if (!clean.includes(':'))
    return null
  // Convert embedded IPv4 dotted-quad tail (e.g. 64:ff9b::127.0.0.1 or 0:0:0:0:0:ffff:127.0.0.1) to two 16-bit hex groups
  const v4TailMatch = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(clean)

  if (v4TailMatch) {
    const v4 = parseIpv4Octets(v4TailMatch[2]!)
    if (!v4)
      return null

    const hi = ((v4[0] << 8) | v4[1]).toString(16)
    const lo = ((v4[2] << 8) | v4[3]).toString(16)
    clean = `${v4TailMatch[1]}${hi}:${lo}`
  }

  const halves = clean.split('::')
  if (halves.length > 2)
    return null

  const left = halves[0] ? halves[0].split(':') : []
  const right = halves[1] ? halves[1].split(':') : []
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0
  if (missing < 0 || (halves.length === 1 && left.length !== 8))
    return null

  const groups = [...left, ...Array.from({ length: missing }, () => '0'), ...right]
  if (groups.length !== 8)
    return null

  let out = 0n

  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g))
      return null

    out = (out << 16n) | BigInt(Number.parseInt(g, 16))
  }

  return out
}

export type SsrfIpBlockReason =
  | 'empty_ip'
  | 'obfuscated_ip'
  | 'ipv4_unspecified'
  | 'ipv4_loopback'
  | 'ipv4_rfc1918_10'
  | 'ipv4_rfc1918_172'
  | 'ipv4_rfc1918_192'
  | 'ipv4_ietf_protocol_assignments'
  | 'ipv4_documentation'
  | 'ipv4_benchmarking'
  | 'ipv4_link_local_imds'
  | 'ipv4_cgnat'
  | 'ipv4_multicast_or_reserved'
  | 'ipv6_loopback_or_unspecified'
  | 'ipv6_nat64'
  | 'ipv6_discard'
  | 'ipv6_special_or_teredo'
  | 'ipv6_6to4'
  | 'ipv6_link_local'
  | 'ipv6_site_local'
  | 'ipv6_ula_private'
  | 'ipv6_multicast'
  | 'unparseable_ip'

export type SsrfIpCheckResult =
  | { blocked: true, reason: SsrfIpBlockReason }
  | { blocked: false, reason?: undefined }

export type OutboundSsrfBlockReason =
  | 'invalid_url'
  | `disallowed_scheme:${string}`
  | 'non_standard_port_blocked'
  | 'embedded_credentials_blocked'
  | 'local_hostname_blocked'
  | SsrfIpBlockReason
  | `resolved_ip_blocked:${SsrfIpBlockReason}`

export type OutboundSsrfUrlResult =
  | { allowed: true, reason?: undefined }
  | { allowed: false, reason: OutboundSsrfBlockReason }

export interface ValidateOutboundSsrfUrlOptions {
  requireHttps?: boolean
  requireStandardPort?: boolean
}

export function isBlockedSsrfIp(rawIp: string): SsrfIpCheckResult {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]!
  if (!ip)
    return { blocked: true, reason: 'empty_ip' }

  // Block integer / hex / octal single-token OR dotted octal/hex IPv4 obfuscations (e.g. 2130706433, 0x7f000001, 0177.0.0.1, 0x7f.0.0.1)
  if (/^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(ip))
    return { blocked: true, reason: 'obfuscated_ip' }

  if (ip.includes('.') && !ip.includes(':')) {
    const segs = ip.split('.')

    if (segs.length >= 2 && segs.length <= 4 && segs.every(s => /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(s))) {
      const hasObfuscated = segs.length !== 4 || segs.some(s => /^0x/i.test(s) || (s.length > 1 && s.startsWith('0')))
      if (hasObfuscated)
        return { blocked: true, reason: 'obfuscated_ip' }
    }
  }

  // Unwrap IPv4-mapped IPv6 addresses: ::ffff:a.b.c.d, ::ffff:xxxx:yyyy, or expanded 0:0:0:0:0:ffff:...
  const expandedMappedV4 = /^(?:0{1,4}:){5}ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)
  if (expandedMappedV4)
    return isBlockedSsrfIp(expandedMappedV4[1]!)

  if (ip.startsWith('::ffff:')) {
    const tail = ip.slice(7)
    if (tail.includes('.') && !tail.includes(':'))
      return isBlockedSsrfIp(tail)

    const [high, low, extra] = tail.split(':')

    if (high && low && extra === undefined && !tail.includes('.')) {
      const hi = Number.parseInt(high, 16)
      const lo = Number.parseInt(low, 16)
      if (!Number.isNaN(hi) && !Number.isNaN(lo))
        return isBlockedSsrfIp(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`)
    }
  }

  const v4 = parseIpv4Octets(ip)

  if (v4) {
    const [a, b, c] = v4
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
    if (a === 192 && b === 0 && c === 0)
      return { blocked: true, reason: 'ipv4_ietf_protocol_assignments' }
    if (a === 192 && b === 0 && c === 2)
      return { blocked: true, reason: 'ipv4_documentation' }
    if (a === 198 && (b === 18 || b === 19))
      return { blocked: true, reason: 'ipv4_benchmarking' }
    if (a === 198 && b === 51 && c === 100)
      return { blocked: true, reason: 'ipv4_documentation' }
    if (a === 203 && b === 0 && c === 113)
      return { blocked: true, reason: 'ipv4_documentation' }
    if (a === 169 && b === 254)
      return { blocked: true, reason: 'ipv4_link_local_imds' }
    if (a === 100 && b >= 64 && b <= 127)
      return { blocked: true, reason: 'ipv4_cgnat' }
    if (a >= 224)
      return { blocked: true, reason: 'ipv4_multicast_or_reserved' }

    return { blocked: false }
  }

  // Parsed 128-bit IPv6 checks (handles both compressed and expanded forms)
  const v6 = expandIpv6ToBigInt(ip)

  if (v6 !== null) {
    if (v6 === 0n || v6 === 1n)
      return { blocked: true, reason: 'ipv6_loopback_or_unspecified' }
    // IPv4-compatible IPv6 (::a.b.c.d / ::/96)
    if ((v6 >> 32n) === 0n) {
      const compat = v6 & 0xFFFFFFFFn
      return isBlockedSsrfIp(`${(compat >> 24n) & 255n}.${(compat >> 16n) & 255n}.${(compat >> 8n) & 255n}.${compat & 255n}`)
    }
    // IPv4-mapped IPv6 (::ffff:0:0/96)
    if ((v6 >> 32n) === 0xFFFFn) {
      const mapped = v6 & 0xFFFFFFFFn
      return isBlockedSsrfIp(`${(mapped >> 24n) & 255n}.${(mapped >> 16n) & 255n}.${(mapped >> 8n) & 255n}.${mapped & 255n}`)
    }
    // IPv4-translated IPv6 (::ffff:0:0/96 -> 0:0:0:0:ffff:0:xxxx:yyyy)
    if ((v6 >> 32n) === 0xFFFF0000n) {
      const translated = v6 & 0xFFFFFFFFn
      return isBlockedSsrfIp(`${(translated >> 24n) & 255n}.${(translated >> 16n) & 255n}.${(translated >> 8n) & 255n}.${translated & 255n}`)
    }
    // NAT64 well-known prefix 64:ff9b::/96 and local-use 64:ff9b:1::/48
    if ((v6 >> 32n) === 0x0064FF9B0000000000000000n || (v6 >> 80n) === 0x0064FF9B0001n)
      return { blocked: true, reason: 'ipv6_nat64' }
    // Discard prefix 100::/64
    if ((v6 >> 64n) === 0x0100000000000000n)
      return { blocked: true, reason: 'ipv6_discard' }
    // Teredo tunneling 2001::/32 & Documentation 2001:db8::/32
    if ((v6 >> 96n) === 0x20010000n || (v6 >> 96n) === 0x20010DB8n)
      return { blocked: true, reason: 'ipv6_special_or_teredo' }
    // 6to4 tunneling 2002::/16 (embeds IPv4 in bits 16..47)
    if ((v6 >> 112n) === 0x2002n)
      return { blocked: true, reason: 'ipv6_6to4' }
    // fe80::/10 link-local
    if ((v6 >> 118n) === 0x3FAn)
      return { blocked: true, reason: 'ipv6_link_local' }
    // fec0::/10 deprecated site-local (0xfec0 >> 6 === 0x3fb)
    if ((v6 >> 118n) === 0x3FBn)
      return { blocked: true, reason: 'ipv6_site_local' }
    // fc00::/7 ULA private
    if ((v6 >> 121n) === 0x7En)
      return { blocked: true, reason: 'ipv6_ula_private' }
    // ff00::/8 multicast
    if ((v6 >> 120n) === 0xFFn)
      return { blocked: true, reason: 'ipv6_multicast' }

    return { blocked: false }
  }

  return { blocked: true, reason: 'unparseable_ip' }
}

export function validateOutboundSsrfUrl(
  rawUrl: string,
  resolvedIps: readonly string[] = [],
  options: ValidateOutboundSsrfUrlOptions = {},
): OutboundSsrfUrlResult {
  let u: URL

  try {
    u = new URL(rawUrl)
  }
  catch {
    return { allowed: false, reason: 'invalid_url' }
  }

  if (options.requireHttps) {
    if (u.protocol !== 'https:')
      return { allowed: false, reason: `disallowed_scheme:${u.protocol}` }
  }
  else if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    return { allowed: false, reason: `disallowed_scheme:${u.protocol}` }
  }

  if (options.requireStandardPort && u.port && u.port !== (u.protocol === 'https:' ? '443' : '80'))
    return { allowed: false, reason: 'non_standard_port_blocked' }
  if (u.username || u.password)
    return { allowed: false, reason: 'embedded_credentials_blocked' }

  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '')
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local'))
    return { allowed: false, reason: 'local_hostname_blocked' }

  const hostIpCheck: SsrfIpCheckResult = parseIpv4Octets(host)
    || host.includes(':')
    || /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(host)
    || (host.includes('.') && host.split('.').every(s => /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(s)))
    ? isBlockedSsrfIp(host)
    : { blocked: false }
  if (hostIpCheck.blocked)
    return { allowed: false, reason: hostIpCheck.reason }

  for (const ip of resolvedIps) {
    const check = isBlockedSsrfIp(ip)
    if (check.blocked)
      return { allowed: false, reason: `resolved_ip_blocked:${check.reason}` }
  }

  return { allowed: true }
}
