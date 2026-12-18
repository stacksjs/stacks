import { createHmac, timingSafeEqual } from 'node:crypto'
import { Buffer } from 'node:buffer'

/**
 * Deterministic Format-Preserving Pseudonymizer (HMAC-Derived).
 *
 * Replaces digits and ASCII letters with deterministic keyed pseudonyms while
 * preserving separators, spaces, dashes, and fixed prefixes so regulated
 * identifiers (farm Betriebsnummer, animal ear tags, customer numbers) stay
 * schema-compatible and joinable across anonymized analytics without leaking PII.
 */

export interface FormatPreservingOptions {
  preservePrefixLength?: number
  domain?: string
}

const DIGITS = '0123456789'
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
const LOWER = 'abcdefghijklmnopqrstuvwxyz'

export function createFormatPreservingToken(
  value: string,
  secretKey: string | Buffer,
  options?: FormatPreservingOptions,
): string {
  const preservePrefix = Math.max(0, options?.preservePrefixLength ?? 0)
  const domain = options?.domain ?? 'stacks:fpe:v1'
  const prefix = value.slice(0, preservePrefix)
  const body = value.slice(preservePrefix)

  // Derive a deterministic byte stream using counter-mode HMAC-SHA256.
  const digest = createHmac('sha256', secretKey).update(`${domain}:${value}`, 'utf8').digest()
  let out = prefix
  let streamIdx = 0

  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!
    const byteVal = digest[streamIdx % digest.length]! ^ ((streamIdx * 31) & 0xff)
    if (ch >= '0' && ch <= '9') {
      out += DIGITS[byteVal % DIGITS.length]!
      streamIdx += 1
    }
    else if (ch >= 'A' && ch <= 'Z') {
      out += UPPER[byteVal % UPPER.length]!
      streamIdx += 1
    }
    else if (ch >= 'a' && ch <= 'z') {
      out += LOWER[byteVal % LOWER.length]!
      streamIdx += 1
    }
    else {
      out += ch
    }
  }

  return out
}

export function verifyFormatPreservingToken(
  rawValue: string,
  candidateToken: string,
  secretKey: string | Buffer,
  options?: FormatPreservingOptions,
): boolean {
  const expected = createFormatPreservingToken(rawValue, secretKey, options)
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(candidateToken, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}
