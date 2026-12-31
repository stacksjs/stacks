import { isIPv6 } from 'node:net'
import { defineValidator } from '@stacksjs/validation'

const CONTROL_CHARS = /[\u0000-\u001F\u007F]/
const AUTHORITY_AT = /^https?:\/\/[^/?#]*@/i
const ALLOWED_FLAGS = new Set(['https', 'public'])
const LOCAL_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain', '.lan', '.arpa']
const STRICT_IPV4_PART = /^(?:0|[1-9]\d{0,2})$/

function parseIpv4Octets(value: string): [number, number, number, number] | null {
  const parts = value.split('.')
  if (parts.length !== 4)
    return null

  const octets: number[] = []

  for (const part of parts) {
    if (!STRICT_IPV4_PART.test(part))
      return null

    const num = Number(part)
    if (num < 0 || num > 255)
      return null

    octets.push(num)
  }

  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!]
}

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

  if (a === 192 && b === 88 && c === 99)
    return true

  if (a === 198 && (b === 18 || b === 19))
    return true

  if (a === 198 && b === 51 && c === 100)
    return true

  if (a === 203 && b === 0 && c === 113)
    return true

  if (a >= 224)
    return true

  return false
}

function expandIpv6Words(value: string): number[] | null {
  if (!value || value.includes('%') || !isIPv6(value))
    return null

  let normalized = value
  const lastColon = normalized.lastIndexOf(':')
  const tail = lastColon >= 0 ? normalized.slice(lastColon + 1) : ''

  if (tail.includes('.')) {
    const v4 = parseIpv4Octets(tail)
    if (!v4)
      return null

    const hi = ((v4[0] << 8) | v4[1]).toString(16)
    const lo = ((v4[2] << 8) | v4[3]).toString(16)
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`
  }

  const sides = normalized.split('::')
  if (sides.length > 2)
    return null

  const left = sides[0] ? sides[0].split(':') : []
  const right = sides.length === 2 && sides[1] ? sides[1].split(':') : []
  const missing = 8 - (left.length + right.length)
  if (sides.length === 2 ? missing < 1 : missing !== 0)
    return null

  const groups = sides.length === 2
    ? [...left, ...Array.from({ length: missing }, () => '0'), ...right]
    : left

  if (groups.length !== 8)
    return null

  const words: number[] = []

  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group))
      return null

    words.push(Number.parseInt(group, 16))
  }

  return words
}

function isPrivateOrSpecialIpv6Words(words: number[]): boolean {
  const zero0to3 = words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0
  const zero0to4 = zero0to3 && words[4] === 0

  // ::/96 (unspecified ::, loopback ::1, deprecated IPv4-compatible ::a.b.c.d)
  if (zero0to4 && words[5] === 0)
    return true

  // IPv4-mapped (::ffff:0:0/96)
  if (zero0to4 && words[5] === 0xFFFF) {
    const hi = words[6]!
    const lo = words[7]!
    return isPrivateIpv4Octets((hi >> 8) & 0xFF, hi & 0xFF, (lo >> 8) & 0xFF, lo & 0xFF)
  }

  // IPv4-translated SIIT (::ffff:0:0:0/96, RFC 2765)
  if (zero0to3 && words[4] === 0xFFFF && words[5] === 0)
    return true

  const first = words[0]!
  const second = words[1]!

  // NAT64 well-known prefix (64:ff9b::/96) and local-use prefix (64:ff9b:1::/48)
  if (first === 0x0064 && second === 0xFF9B) {
    if (words[2] === 0x0001)
      return true

    if (words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0)
      return true
  }

  // Discard-only prefix (100::/64, RFC 6666)
  if (first === 0x0100 && second === 0 && words[2] === 0 && words[3] === 0)
    return true

  // 6to4 transition prefix (2002::/16, RFC 3056)
  if (first === 0x2002)
    return true

  // Teredo (2001:0::/32), benchmarking (2001:2::/48), IETF protocol assignments (2001::/23), documentation (2001:db8::/32)
  if (first === 0x2001 && (second < 0x0200 || second === 0x0DB8))
    return true

  // Unique local (fc00::/7), link-local (fe80::/10), deprecated site-local (fec0::/10), multicast (ff00::/8)
  if ((first & 0xFE00) === 0xFC00 || (first & 0xFFC0) === 0xFE80 || (first & 0xFFC0) === 0xFEC0 || (first & 0xFF00) === 0xFF00)
    return true

  return false
}

function isPrivateOrLocalHostname(rawHostname: string): boolean {
  const host = rawHostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!host || host.includes('%'))
    return true

  const ipv4 = parseIpv4Octets(host)
  if (ipv4)
    return isPrivateIpv4Octets(ipv4[0], ipv4[1], ipv4[2], ipv4[3])

  if (host.includes(':')) {
    const words = expandIpv6Words(host)
    if (!words)
      return true

    return isPrivateOrSpecialIpv6Words(words)
  }

  if (host === 'localhost' || !host.includes('.') || LOCAL_SUFFIXES.some(suffix => host.endsWith(suffix)))
    return true

  return false
}

/**
 * Built-in safe HTTP(S) URL validator (`url: 'SafeUrl'`, `'safe-url'`,
 * `'SafeUrl:https'`, or `'SafeUrl:https,public'`).
 *
 * Rejects non-HTTP(S) schemes (`javascript:`, `data:`, `file:`, etc.),
 * embedded URL credentials, and control characters. Pass `'https'` to require
 * HTTPS, and `'public'` to block localhost, single-label internal hostnames,
 * private IPv4/IPv6 ranges, and IPv6 transition/special-purpose prefixes
 * (IPv4-compatible, IPv4-mapped/translated, 6to4, Teredo, NAT64, documentation,
 * discard, site-local, ULA, link-local, multicast, and zone identifiers).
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

    if (parsed.username || parsed.password || AUTHORITY_AT.test(value))
      return `The ${field} must not contain embedded credentials.`

    if (!parsed.hostname)
      return `The ${field} must include a valid hostname.`

    if (flags.has('public') && isPrivateOrLocalHostname(parsed.hostname))
      return `The ${field} must point to a public host.`

    return true
  },
})
