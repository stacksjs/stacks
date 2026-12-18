export interface ParsedCidr {
  version: 4 | 6
  network: bigint
  prefixLength: number
  raw: string
}

export interface IpAccessPolicy {
  allowCidrs?: string[]
  denyCidrs?: string[]
}

export interface IpAccessDecision {
  allowed: boolean
  clientIp: string
  matchedRule: string | null
  reason: 'allowed_by_rule' | 'denied_by_rule' | 'not_in_allowlist' | 'default_allow' | 'invalid_ip'
}

function normalizeIp(raw: string): string {
  const clean = raw.trim().replace(/^\[|\]$/g, '').split('%')[0]!.toLowerCase()
  const mappedV4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(clean)
  return mappedV4 ? mappedV4[1]! : clean
}

function ipv4ToBigInt(ip: string): bigint | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let out = 0n
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null
    const n = Number(p)
    if (n < 0 || n > 255) return null
    out = (out << 8n) | BigInt(n)
  }
  return out
}

function ipv6ToBigInt(ip: string): bigint | null {
  if (!ip.includes(':')) return null
  const halves = ip.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves[1] ? halves[1].split(':') : []
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null
  const groups = [...left, ...Array.from({ length: missing }, () => '0'), ...right]
  if (groups.length !== 8) return null
  let out = 0n
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null
    out = (out << 16n) | BigInt(Number.parseInt(g, 16))
  }
  return out
}

function parseIpAddress(raw: string): { version: 4 | 6, value: bigint, normalized: string } | null {
  const normalized = normalizeIp(raw)
  const v4 = ipv4ToBigInt(normalized)
  if (v4 !== null) return { version: 4, value: v4, normalized }
  const v6 = ipv6ToBigInt(normalized)
  if (v6 !== null) return { version: 6, value: v6, normalized }
  return null
}

export function parseCidr(rawCidr: string): ParsedCidr {
  const trimmed = rawCidr.trim()
  const [ipPart, prefixPart] = trimmed.split('/')
  const parsed = parseIpAddress(ipPart ?? '')
  if (!parsed) throw new Error(`Invalid CIDR IP address: ${rawCidr}`)
  const maxBits = parsed.version === 4 ? 32 : 128
  const prefixLength = prefixPart === undefined ? maxBits : Number(prefixPart)
  if (!Number.isInteger(prefixLength) || prefixLength < 0 || prefixLength > maxBits) {
    throw new Error(`Invalid CIDR prefix length: ${rawCidr}`)
  }
  const shift = BigInt(maxBits - prefixLength)
  const mask = prefixLength === 0 ? 0n : (((1n << BigInt(maxBits)) - 1n) >> shift) << shift
  return {
    version: parsed.version,
    network: parsed.value & mask,
    prefixLength,
    raw: trimmed,
  }
}

export function ipMatchesCidr(rawIp: string, rawCidr: string): boolean {
  const ip = parseIpAddress(rawIp)
  if (!ip) return false
  let cidr: ParsedCidr
  try {
    cidr = parseCidr(rawCidr)
  }
  catch {
    return false
  }
  if (ip.version !== cidr.version) return false
  const maxBits = ip.version === 4 ? 32 : 128
  const shift = BigInt(maxBits - cidr.prefixLength)
  const mask = cidr.prefixLength === 0 ? 0n : (((1n << BigInt(maxBits)) - 1n) >> shift) << shift
  return (ip.value & mask) === cidr.network
}

/**
 * Extracts the real client IP from `X-Forwarded-For` + socket remote address by
 * walking right-to-left and stopping at the first hop NOT in `trustedProxyCidrs`.
 * Prevents spoofed leftmost `X-Forwarded-For` header injection.
 */
export function extractTrustedClientIp(
  remoteAddress: string,
  xForwardedFor: string | null | undefined,
  trustedProxyCidrs: readonly string[],
): string {
  const remoteNorm = normalizeIp(remoteAddress)
  if (!xForwardedFor || trustedProxyCidrs.length === 0) return remoteNorm
  if (!trustedProxyCidrs.some(cidr => ipMatchesCidr(remoteNorm, cidr))) {
    return remoteNorm
  }
  const chain = xForwardedFor.split(',').map(h => normalizeIp(h)).filter(Boolean)
  chain.push(remoteNorm)
  for (let i = chain.length - 1; i >= 0; i--) {
    const hop = chain[i]!
    if (!trustedProxyCidrs.some(cidr => ipMatchesCidr(hop, cidr))) {
      return hop
    }
  }
  return chain[0] ?? remoteNorm
}

export function evaluateIpAccessPolicy(rawIp: string, policy: IpAccessPolicy): IpAccessDecision {
  const parsed = parseIpAddress(rawIp)
  if (!parsed) {
    return { allowed: false, clientIp: rawIp, matchedRule: null, reason: 'invalid_ip' }
  }
  for (const deny of policy.denyCidrs ?? []) {
    if (ipMatchesCidr(parsed.normalized, deny)) {
      return { allowed: false, clientIp: parsed.normalized, matchedRule: deny, reason: 'denied_by_rule' }
    }
  }
  if (policy.allowCidrs && policy.allowCidrs.length > 0) {
    for (const allow of policy.allowCidrs) {
      if (ipMatchesCidr(parsed.normalized, allow)) {
        return { allowed: true, clientIp: parsed.normalized, matchedRule: allow, reason: 'allowed_by_rule' }
      }
    }
    return { allowed: false, clientIp: parsed.normalized, matchedRule: null, reason: 'not_in_allowlist' }
  }
  return { allowed: true, clientIp: parsed.normalized, matchedRule: null, reason: 'default_allow' }
}
