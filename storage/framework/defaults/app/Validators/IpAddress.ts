import { isIPv6 } from 'node:net'
import { defineValidator } from '@stacksjs/validation'

const ALLOWED_FLAGS = new Set(['v4', 'ipv4', 'v6', 'ipv6', 'public'])
const STRICT_IPV4_PART = /^(?:0|[1-9]\d{0,2})$/

function parseStrictIpv4(value: string): [number, number, number, number] | null {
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
    const v4 = parseStrictIpv4(tail)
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

function isPrivateIpv6Words(words: number[]): boolean {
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

/**
 * Built-in IPv4 / IPv6 address validator (`ip: 'IpAddress'`, `'ip-address'`,
 * `'IpAddress:v4'`, `'IpAddress:v6'`, or `'IpAddress:v4,public'`).
 *
 * Trims and lowercases input, validates canonical IPv4 (rejecting leading-zero
 * octets) and IPv6 (rejecting zone identifiers). Pass `'v4'`/`'ipv4'` or
 * `'v6'`/`'ipv6'` to pin an address family, and `'public'` to reject loopback,
 * link-local, private, CGNAT, multicast, and IPv4-mapped private addresses.
 */
export default defineValidator({
  name: 'IpAddress',
  description: 'Canonical IPv4 or IPv6 address',
  example: '93.184.216.34',
  rule: schema => schema.string().required(),

  transform: value => value.trim().toLowerCase(),

  validate(value, { field, args }) {
    let requireV4 = false
    let requireV6 = false
    let requirePublic = false

    for (const rawArg of args) {
      const flag = rawArg.trim().toLowerCase()
      if (!flag)
        continue
      if (!ALLOWED_FLAGS.has(flag))
        throw new Error(`[validation] IpAddress validator received unknown option "${rawArg}". Allowed options: v4, ipv4, v6, ipv6, public.`)

      if (flag === 'v4' || flag === 'ipv4')
        requireV4 = true
      else if (flag === 'v6' || flag === 'ipv6')
        requireV6 = true
      else if (flag === 'public')
        requirePublic = true
    }

    if (requireV4 && requireV6)
      throw new Error('[validation] IpAddress validator cannot require both v4 and v6 simultaneously.')

    const v4 = parseStrictIpv4(value)

    if (v4) {
      if (requireV6)
        return `The ${field} must be a valid IPv6 address.`
      if (requirePublic && isPrivateIpv4Octets(v4[0], v4[1], v4[2], v4[3]))
        return `The ${field} must be a public IP address.`

      return true
    }

    const v6 = expandIpv6Words(value)

    if (v6) {
      if (requireV4)
        return `The ${field} must be a valid IPv4 address.`
      if (requirePublic && isPrivateIpv6Words(v6))
        return `The ${field} must be a public IP address.`

      return true
    }

    if (requireV4)
      return `The ${field} must be a valid IPv4 address.`
    if (requireV6)
      return `The ${field} must be a valid IPv6 address.`

    return `The ${field} must be a valid IP address.`
  },
})
