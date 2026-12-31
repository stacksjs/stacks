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

function createCtrHmacByteStream(secretKey: string | Buffer, domain: string, value: string): () => number {
  let blockCounter = 0
  let block: Buffer = Buffer.alloc(0)
  let offset = 0
  return () => {
    if (offset >= block.length) {
      block = createHmac('sha256', secretKey)
        .update(JSON.stringify(['stacks:fpe:v2', domain, value, blockCounter]), 'utf8')
        .digest()
      blockCounter += 1
      offset = 0
    }

    const b = block[offset]!
    offset += 1
    return b
  }
}

function sampleUnbiasedChar(nextByte: () => number, alphabet: string): string {
  const n = alphabet.length
  const limit = 256 - (256 % n)
  let b = nextByte()

  while (b >= limit) {
    b = nextByte()
  }

  return alphabet[b % n]!
}

export function createFormatPreservingToken(
  value: string,
  secretKey: string | Buffer,
  options?: FormatPreservingOptions,
): string {
  if ((typeof secretKey === 'string' && secretKey.trim().length === 0) || (Buffer.isBuffer(secretKey) && secretKey.length === 0)) {
    throw new RangeError('Format-preserving token secretKey must not be empty')
  }

  const rawPrefix = options?.preservePrefixLength ?? 0
  const preservePrefix = Number.isFinite(rawPrefix) ? Math.max(0, Math.floor(rawPrefix)) : 0
  const domain = options?.domain ?? 'stacks:fpe:v1'
  const prefix = value.slice(0, preservePrefix)
  const body = value.slice(preservePrefix)

  // True counter-mode HMAC-SHA256 stream with rejection sampling (zero modulo bias).
  const nextByte = createCtrHmacByteStream(secretKey, domain, value)
  let out = prefix

  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!

    if (ch >= '0' && ch <= '9') {
      out += sampleUnbiasedChar(nextByte, DIGITS)
    }
    else if (ch >= 'A' && ch <= 'Z') {
      out += sampleUnbiasedChar(nextByte, UPPER)
    }
    else if (ch >= 'a' && ch <= 'z') {
      out += sampleUnbiasedChar(nextByte, LOWER)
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
