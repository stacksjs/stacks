import { defineValidator } from '@stacksjs/validation'

const CONTROL_CHARS = /[\u0000-\u001F\u007F]/
const ALLOWED_FLAGS = new Set(['https', 'public'])

function isPrivateIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if ([a, b, c, d].some(n => !Number.isInteger(n) || n < 0 || n > 255))
    return true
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
  if (a === 192 && b === 0 && (c === 0 || c === 2))
    return true
  if (a === 198 && (b === 18 || b === 19))
    return true
  if (a >= 224)
    return true
  return false
}

function isPrivateOrLocalHostname(rawHostname: string): boolean {
  const host = rawHostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!host)
    return true
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal'))
    return true

  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (ipv4Match) {
    return isPrivateIpv4Octets(
      Number(ipv4Match[1]),
      Number(ipv4Match[2]),
      Number(ipv4Match[3]),
      Number(ipv4Match[4]),
    )
  }

  // IPv6 literals (including loopback, unspecified, ULA fc00::/7, link-local fe80::/10, and IPv4-mapped)
  if (host.includes(':')) {
    if (host === '::' || host === '::1' || host === '0:0:0:0:0:0:0:0' || host === '0:0:0:0:0:0:0:1')
      return true
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host)
    if (mappedHex) {
      const hi = Number.parseInt(mappedHex[1]!, 16)
      const lo = Number.parseInt(mappedHex[2]!, 16)
      return isPrivateIpv4Octets((hi >> 8) & 0xFF, hi & 0xFF, (lo >> 8) & 0xFF, lo & 0xFF)
    }
    const mappedV4 = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
    if (mappedV4) {
      return isPrivateIpv4Octets(
        Number(mappedV4[1]),
        Number(mappedV4[2]),
        Number(mappedV4[3]),
        Number(mappedV4[4]),
      )
    }
    const firstSegment = host.split(':')[0] || ''
    const firstWord = Number.parseInt(firstSegment, 16)
    if (!Number.isNaN(firstWord)) {
      // Unique local addresses (fc00::/7) and link-local (fe80::/10) and multicast (ff00::/8)
      if ((firstWord & 0xFE00) === 0xFC00 || (firstWord & 0xFFC0) === 0xFE80 || (firstWord & 0xFF00) === 0xFF00)
        return true
    }
  }

  return false
}

/**
 * Built-in safe HTTP(S) URL validator (`url: 'SafeUrl'`, `'safe-url'`,
 * `'SafeUrl:https'`, or `'SafeUrl:https,public'`).
 *
 * Rejects non-HTTP(S) schemes (`javascript:`, `data:`, `file:`, etc.) and
 * control characters. Pass `'https'` to require HTTPS, and `'public'` to block
 * localhost, loopback, link-local, and private network hostnames/IP literals.
 */
export default defineValidator({
  name: 'SafeUrl',
  description: 'Absolute http(s) URL',
  example: 'https://example.com',
  rule: schema => schema.string().required(),

  transform: value => value.trim(),

  validate(value, { field, args }) {
    const flags = new Set<string>()
    for (const rawArg of args) {
      const flag = rawArg.trim().toLowerCase()
      if (!flag)
        continue
      if (!ALLOWED_FLAGS.has(flag))
        throw new Error(`[validation] SafeUrl validator received unknown option "${rawArg}". Allowed options: https, public.`)
      flags.add(flag)
    }

    if (!value || CONTROL_CHARS.test(value))
      return `The ${field} must be a valid URL.`

    let parsed: URL
    try {
      parsed = new URL(value)
    }
    catch {
      return `The ${field} must be a valid URL.`
    }

    const requireHttps = flags.has('https')
    if (requireHttps) {
      if (parsed.protocol !== 'https:')
        return `The ${field} must use the https protocol.`
    }
    else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return `The ${field} must use http or https.`
    }

    if (!parsed.hostname)
      return `The ${field} must include a valid hostname.`

    if (flags.has('public') && isPrivateOrLocalHostname(parsed.hostname))
      return `The ${field} must point to a public host.`

    return true
  },
})
