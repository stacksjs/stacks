/**
 * Team API & MCP IP CIDR / ASN network allowlist policy (`403 network_not_allowed`).
 *
 * Keeps REST and MCP API keys restricted to approved corporate/egress networks
 * while leaving SMTP submission credentials exempt.
 */

export interface NetworkPolicyConfig {
  enabled: boolean
  allowedCidrs?: readonly string[]
  allowedAsns?: readonly (string | number)[]
}

export interface NetworkPolicyVerdict {
  allowed: boolean
  ip: string
  asn: string | null
  reason?: 'network_not_allowed'
}

function parseIpv4(ip: string): number | null {
  const clean = ip.trim().replace(/^::ffff:/i, '')
  const parts = clean.split('.')
  if (parts.length !== 4) return null

  let value = 0

  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null

    const octet = Number(part)
    if (octet < 0 || octet > 255) return null

    value = ((value << 8) | octet) >>> 0
  }

  return value
}

export function ipv4InCidr(ip: string, cidr: string): boolean {
  const trimmed = cidr.trim()
  const slash = trimmed.indexOf('/')
  const baseIp = slash === -1 ? trimmed : trimmed.slice(0, slash)
  const prefix = slash === -1 ? 32 : Number(trimmed.slice(slash + 1))
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false

  const ipNum = parseIpv4(ip)
  const baseNum = parseIpv4(baseIp)
  if (ipNum === null || baseNum === null) return false
  if (prefix === 0) return true

  const mask = (0xFFFFFFFF << (32 - prefix)) >>> 0
  return (ipNum & mask) === (baseNum & mask)
}

function normalizeAsn(asn: string | number | null | undefined): string | null {
  if (asn === null || asn === undefined) return null

  const digits = String(asn).trim().toUpperCase().replace(/^AS/, '')
  return /^\d+$/.test(digits) ? `AS${digits}` : null
}

export function evaluateNetworkPolicy(
  policy: NetworkPolicyConfig | null | undefined,
  request: { ip: string, asn?: string | number | null },
): NetworkPolicyVerdict {
  const ip = String(request.ip || '').trim()
  const asn = normalizeAsn(request.asn)

  if (!policy || !policy.enabled) {
    return { allowed: true, ip, asn }
  }

  const cidrs = (policy.allowedCidrs ?? []).map(c => c.trim()).filter(Boolean)
  const asns = new Set((policy.allowedAsns ?? []).map(normalizeAsn).filter((v): v is string => Boolean(v)))
  if (cidrs.length === 0 && asns.size === 0) {
    return { allowed: true, ip, asn }
  }

  for (const cidr of cidrs) {
    if (cidr.toLowerCase() === ip.toLowerCase() || ipv4InCidr(ip, cidr)) {
      return { allowed: true, ip, asn }
    }
  }

  if (asn && asns.has(asn)) {
    return { allowed: true, ip, asn }
  }

  return { allowed: false, ip, asn, reason: 'network_not_allowed' }
}
