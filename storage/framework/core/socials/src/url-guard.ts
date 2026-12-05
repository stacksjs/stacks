function parseIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split('.')
  if (parts.length !== 4)
    return null
  const octets: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part))
      return null
    const n = Number(part)
    if (n < 0 || n > 255)
      return null
    octets.push(n)
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!]
}

function isDisallowedIpv4([a, b]: [number, number, number, number]): boolean {
  if (a === 0 || a === 10 || a === 127)
    return true
  if (a === 100 && b >= 64 && b <= 127)
    return true
  if (a === 169 && b === 254)
    return true
  if (a === 172 && b >= 16 && b <= 31)
    return true
  if (a === 192 && b === 168)
    return true
  if (a >= 224)
    return true
  return false
}

function parseIpv6Groups(raw: string): number[] | null {
  const value = raw.replace(/^\[|\]$/g, '').split('%')[0]!.toLowerCase()
  const parts = value.split('::')
  if (parts.length > 2)
    return null
  const parseList = (str: string): number[] | null => {
    if (!str)
      return []
    const tokens = str.split(':')
    const groups: number[] = []
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!
      if (i === tokens.length - 1 && token.includes('.')) {
        const octets = parseIpv4(token)
        if (!octets)
          return null
        groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3])
      }
      else {
        if (!/^[0-9a-f]{1,4}$/.test(token))
          return null
        groups.push(Number.parseInt(token, 16))
      }
    }
    return groups
  }

  if (parts.length === 1) {
    const groups = parseList(parts[0]!)
    return groups && groups.length === 8 ? groups : null
  }
  const left = parseList(parts[0]!)
  const right = parseList(parts[1]!)
  if (!left || !right)
    return null
  const missing = 8 - (left.length + right.length)
  if (missing < 1)
    return null
  return [...left, ...Array.from<number>({ length: missing }).fill(0), ...right]
}

function isDisallowedHost(rawHost: string): boolean {
  const host = rawHost.trim().replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase()
  if (!host)
    return true
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || host === 'metadata.google.internal'
    || host === 'metadata.goog'
  ) {
    return true
  }

  const ipv4 = parseIpv4(host)
  if (ipv4)
    return isDisallowedIpv4(ipv4)

  if (host.includes(':')) {
    const groups = parseIpv6Groups(host)
    if (!groups)
      return true
    if (groups.every(g => g === 0)) // ::
      return true
    if (groups.slice(0, 7).every(g => g === 0) && groups[7] === 1) // ::1
      return true
    if ((groups[0]! & 0xFFC0) === 0xFE80) // fe80::/10
      return true
    if ((groups[0]! & 0xFE00) === 0xFC00) // fc00::/7
      return true
    if ((groups[0]! & 0xFF00) === 0xFF00) // ff00::/8
      return true
    if (groups.slice(0, 5).every(g => g === 0) && groups[5] === 0xFFFF) {
      const mapped: [number, number, number, number] = [
        (groups[6]! >> 8) & 0xFF,
        groups[6]! & 0xFF,
        (groups[7]! >> 8) & 0xFF,
        groups[7]! & 0xFF,
      ]
      return isDisallowedIpv4(mapped)
    }
  }

  return false
}

/**
 * Validate that an issuer, JWKS, token, or userinfo URL uses HTTPS on a public
 * origin without embedded credentials (SSRF guard).
 */
export function assertSafePublicHttpsUrl(rawUrl: string, label = 'URL'): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  }
  catch {
    throw new Error(`${label} must be a valid HTTPS URL`)
  }
  if (parsed.protocol !== 'https:')
    throw new Error(`${label} must use https://`)
  if (parsed.username || parsed.password)
    throw new Error(`${label} must not contain embedded credentials`)
  if (isDisallowedHost(parsed.hostname))
    throw new Error(`${label} must target a public host (private, loopback, and metadata addresses are disallowed)`)
  return parsed
}
