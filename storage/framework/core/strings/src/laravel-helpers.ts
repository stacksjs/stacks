import { slugCharMap, slugLocales } from './slug'
import { isJSON, isURL, isUUID } from './validators'

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const ULID_TIME_LEN = 10
const ULID_RANDOM_LEN = 16
const ULID_MAX_TIME = 2 ** 48 - 1 // 281474976710655

let lastUlidTime = -1
let lastUlidRandom = new Uint8Array(ULID_RANDOM_LEN)

function getSecureRandomBytes(size: number): Uint8Array {
  const g = globalThis as { crypto?: { getRandomValues?: (arr: Uint8Array) => Uint8Array } }
  if (!g.crypto?.getRandomValues) {
    throw new Error('[@stacksjs/strings] crypto.getRandomValues is not available')
  }

  const buf = new Uint8Array(size)
  g.crypto.getRandomValues(buf)
  return buf
}

function secureRandomInt(maxExclusive: number): number {
  if (maxExclusive <= 1) return 0
  // Rejection sampling to eliminate modulo bias
  const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive
  const buf = new Uint32Array(1)
  const g = globalThis as { crypto?: { getRandomValues?: (arr: Uint32Array) => Uint32Array } }
  if (!g.crypto?.getRandomValues) {
    throw new Error('[@stacksjs/strings] crypto.getRandomValues is not available')
  }

  while (true) {
    g.crypto.getRandomValues(buf)
    const val = buf[0]!
    if (val < limit) return val % maxExclusive
  }
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// ── Identifiers & Validators ──────────────────────────────────────────────────

/**
 * Generate a monotonically increasing ULID (Universally Unique Lexicographically
 * Sortable Identifier) encoded in 26-character Crockford Base32.
 */
export function ulid(timestamp?: number | Date): string {
  const time = timestamp instanceof Date
    ? timestamp.getTime()
    : (timestamp ?? Date.now())

  if (!Number.isFinite(time) || time < 0 || time > ULID_MAX_TIME) {
    throw new RangeError('ULID timestamp must be between 0 and 281474976710655')
  }

  const intTime = Math.floor(time)

  // Encode 48-bit timestamp into 10 Crockford Base32 characters
  let remaining = intTime
  const timeChars = new Array<string>(ULID_TIME_LEN)

  for (let i = ULID_TIME_LEN - 1; i >= 0; i--) {
    const mod = remaining % 32
    timeChars[i] = CROCKFORD_ALPHABET[mod]!
    remaining = Math.floor(remaining / 32)
  }

  // Generate or monotonically increment 80-bit (16 x 5-bit) random component
  const randomDigits = new Uint8Array(ULID_RANDOM_LEN)

  if (timestamp === undefined && intTime === lastUlidTime) {
    randomDigits.set(lastUlidRandom)
    let carry = 1

    for (let i = ULID_RANDOM_LEN - 1; i >= 0 && carry > 0; i--) {
      const sum = randomDigits[i]! + carry

      if (sum >= 32) {
        randomDigits[i] = 0
        carry = 1
      }
      else {
        randomDigits[i] = sum
        carry = 0
      }
    }

    if (carry > 0) {
      // Extremely unlikely 80-bit overflow within 1ms: re-sample fresh random bits
      const raw = getSecureRandomBytes(ULID_RANDOM_LEN)

      for (let i = 0; i < ULID_RANDOM_LEN; i++) {
        randomDigits[i] = raw[i]! & 31
      }
    }
  }
  else {
    const raw = getSecureRandomBytes(ULID_RANDOM_LEN)

    for (let i = 0; i < ULID_RANDOM_LEN; i++) {
      randomDigits[i] = raw[i]! & 31
    }
  }

  if (timestamp === undefined) {
    lastUlidTime = intTime
    lastUlidRandom = randomDigits
  }

  let randStr = ''

  for (let i = 0; i < ULID_RANDOM_LEN; i++) {
    randStr += CROCKFORD_ALPHABET[randomDigits[i]!]!
  }

  return timeChars.join('') + randStr
}

/**
 * Determine if a string is a valid 26-character Crockford Base32 ULID.
 */
export function isUlid(value: unknown): value is string {
  if (typeof value !== 'string') return false

  return /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i.test(value)
}

/**
 * Generate a RFC 4122 version 4 UUID.
 */
export function uuid(): string {
  const g = globalThis as { crypto?: { randomUUID?: () => string } }
  if (g.crypto?.randomUUID) {
    return g.crypto.randomUUID()
  }

  const bytes = getSecureRandomBytes(16)
  bytes[6] = (bytes[6]! & 0x0F) | 0x40
  bytes[8] = (bytes[8]! & 0x3F) | 0x80
  return formatUuidBytes(bytes)
}

function formatUuidBytes(bytes: Uint8Array): string {
  const hex: string[] = []

  for (let i = 0; i < 16; i++) {
    hex.push(bytes[i]!.toString(16).padStart(2, '0'))
  }

  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`
}

/**
 * Generate a time-ordered RFC 9562 UUID version 7 (delegates to `Bun.randomUUIDv7` when available).
 */
export function uuid7(timestamp?: number | Date): string {
  const bunGlobal = (globalThis as { Bun?: { randomUUIDv7?: (encoding?: 'hex', ts?: number | Date) => string } }).Bun

  if (bunGlobal?.randomUUIDv7) {
    return timestamp !== undefined
      ? bunGlobal.randomUUIDv7('hex', timestamp)
      : bunGlobal.randomUUIDv7('hex')
  }

  const ms = timestamp instanceof Date ? timestamp.getTime() : (timestamp ?? Date.now())
  const bytes = getSecureRandomBytes(16)
  const big = BigInt(Math.max(0, Math.floor(ms)))
  bytes[0] = Number((big >> 40n) & 0xFFn)
  bytes[1] = Number((big >> 32n) & 0xFFn)
  bytes[2] = Number((big >> 24n) & 0xFFn)
  bytes[3] = Number((big >> 16n) & 0xFFn)
  bytes[4] = Number((big >> 8n) & 0xFFn)
  bytes[5] = Number(big & 0xFFn)
  bytes[6] = (bytes[6]! & 0x0F) | 0x70
  bytes[8] = (bytes[8]! & 0x3F) | 0x80
  return formatUuidBytes(bytes)
}

/**
 * Generate a time-ordered UUID suitable for database primary keys (Laravel `Str::orderedUuid`).
 */
export function orderedUuid(timestamp?: number | Date): string {
  return uuid7(timestamp)
}

/**
 * Determine if a value is a valid UUID (RFC 9562 versions 1-8, nil, or max).
 */
export function isUuid(value: unknown): value is string {
  if (typeof value !== 'string') return false

  return isUUID(value)
}

/**
 * Determine if a value is a valid JSON string.
 */
export function isJson(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim() === '') return false

  return isJSON(value)
}

/** Common URL scheme names with autocomplete while allowing any custom protocol. */
// eslint-disable-next-line ts/no-empty-object-type
export type UrlProtocol = 'http' | 'https' | 'ws' | 'wss' | 'ftp' | 'ftps' | 'mailto' | 'tel' | 'file' | (string & {})

/**
 * Determine if a value is a valid URL (defaults to http/https unless `protocols` are provided).
 */
export function isUrl(value: unknown, protocols?: readonly UrlProtocol[]): value is string {
  if (typeof value !== 'string') return false

  if (!protocols || protocols.length === 0) {
    return isURL(value)
  }

  try {
    const parsed = new URL(value)
    const proto = parsed.protocol.replace(/:$/, '').toLowerCase()
    return protocols.some(p => p.replace(/:$/, '').toLowerCase() === proto)
  }
  catch {
    return false
  }
}

// ── Whitespace, Wrapping & Chops ──────────────────────────────────────────────

/**
 * Remove all extraneous white space from a string, including extraneous white space between words.
 */
export function squish(str: string): string {
  return str
    .replace(/^[\s\u00A0\u1680\u2000-\u200B\u202F\u205F\u3000\uFEFF]+|[\s\u00A0\u1680\u2000-\u200B\u202F\u205F\u3000\uFEFF]+$/g, '')
    .replace(/[\s\u00A0\u1680\u2000-\u200B\u202F\u205F\u3000\uFEFF]+/g, ' ')
}

/**
 * Replace consecutive instances of a given character (or characters) with a single character.
 */
export function deduplicate(str: string, char: string | readonly string[] = ' '): string {
  const chars = Array.isArray(char) ? char : [char]
  let result = str

  for (const ch of chars) {
    if (!ch) continue

    const pattern = new RegExp(`(?:${escapeRegExp(ch)})+`, 'g')
    result = result.replace(pattern, () => ch)
  }

  return result
}

export type UnwrappedString<S extends string, B extends string, A extends string> =
  string extends S ? string
    : string extends B ? string
      : string extends A ? string
        : B extends ''
          ? (A extends '' ? S : S extends `${infer Rest}${A}` ? Rest : S)
          : A extends ''
            ? (S extends `${B}${infer Rest}` ? Rest : S)
            : S extends `${B}${infer Mid}${A}` ? Mid
              : S extends `${B}${infer Rest}` ? Rest
                : S extends `${infer Rest}${A}` ? Rest
                  : S

/**
 * Wrap the string with the given strings.
 */
export function wrap<S extends string, B extends string>(str: S, before: B): `${B}${S}${B}`
export function wrap<S extends string, B extends string, A extends string>(str: S, before: B, after: A): `${B}${S}${A}`
export function wrap(str: string, before: string, after?: string): string

export function wrap(str: string, before: string, after: string = before): string {
  return `${before}${str}${after}`
}

/**
 * Unwrap the string with the given strings.
 */
export function unwrap<S extends string, B extends string>(str: S, before: B): UnwrappedString<S, B, B>
export function unwrap<S extends string, B extends string, A extends string>(str: S, before: B, after: A): UnwrappedString<S, B, A>
export function unwrap(str: string, before: string, after?: string): string

export function unwrap(str: string, before: string, after: string = before): string {
  let result = str

  if (before && result.startsWith(before)) {
    result = result.slice(before.length)
  }

  if (after && result.endsWith(after)) {
    result = result.slice(0, result.length - after.length)
  }

  return result
}

/**
 * Remove the first matching prefix from the start of a string (once).
 */
export function chopStart<S extends string, N extends string>(
  str: S,
  needle: N,
): string extends S ? string : string extends N ? string : N extends '' ? S : S extends `${N}${infer Rest}` ? Rest : S
export function chopStart(str: string, needle: string | readonly string[]): string

export function chopStart(str: string, needle: string | readonly string[]): string {
  const needles = Array.isArray(needle) ? needle : [needle]

  for (const n of needles) {
    if (n && str.startsWith(n)) {
      return str.slice(n.length)
    }
  }

  return str
}

/**
 * Remove the first matching suffix from the end of a string (once).
 */
export function chopEnd<S extends string, N extends string>(
  str: S,
  needle: N,
): string extends S ? string : string extends N ? string : N extends '' ? S : S extends `${infer Rest}${N}` ? Rest : S
export function chopEnd(str: string, needle: string | readonly string[]): string

export function chopEnd(str: string, needle: string | readonly string[]): string {
  const needles = Array.isArray(needle) ? needle : [needle]

  for (const n of needles) {
    if (n && str.endsWith(n)) {
      return str.slice(0, str.length - n.length)
    }
  }

  return str
}

// ── Substring Extraction ──────────────────────────────────────────────────────

/**
 * Return the remainder of a string after the first occurrence of a given value.
 */
export function after(str: string, search: string): string {
  if (search === '') return str

  const idx = str.indexOf(search)
  return idx === -1 ? str : str.slice(idx + search.length)
}

/**
 * Return the remainder of a string after the last occurrence of a given value.
 */
export function afterLast(str: string, search: string): string {
  if (search === '') return str

  const idx = str.lastIndexOf(search)
  return idx === -1 ? str : str.slice(idx + search.length)
}

/**
 * Get the portion of a string before the first occurrence of a given value.
 */
export function before(str: string, search: string): string {
  if (search === '') return str

  const idx = str.indexOf(search)
  return idx === -1 ? str : str.slice(0, idx)
}

/**
 * Get the portion of a string before the last occurrence of a given value.
 */
export function beforeLast(str: string, search: string): string {
  if (search === '') return str

  const idx = str.lastIndexOf(search)
  return idx === -1 ? str : str.slice(0, idx)
}

/**
 * Get the portion of a string between two given values (outermost match).
 */
export function between(str: string, from: string, to: string): string {
  if (from === '' || to === '') return str

  return beforeLast(after(str, from), to)
}

/**
 * Get the smallest possible portion of a string between two given values.
 */
export function betweenFirst(str: string, from: string, to: string): string {
  if (from === '' || to === '') return str

  return before(after(str, from), to)
}

// ── Limiting, Taking & Wrapping ───────────────────────────────────────────────

/**
 * Limit the number of characters (code points) in a string and append `end`.
 */
export function limit(str: string, max = 100, end = '...', preserveWords = false): string {
  const chars = Array.from(str)
  const cap = Number.isFinite(max)
    ? Math.max(0, Math.floor(max))
    : (max === Number.POSITIVE_INFINITY ? chars.length : 0)
  if (chars.length <= cap) return str

  if (!preserveWords) {
    return chars.slice(0, cap).join('').trimEnd() + end
  }

  let cut = chars.slice(0, cap).join('')
  const nextChar = chars[cap]

  if (nextChar && !/\s/.test(nextChar)) {
    const lastSpace = cut.search(/\s+\S*$/)

    if (lastSpace > 0) {
      cut = cut.slice(0, lastSpace)
    }
  }

  return cut.trimEnd() + end
}

const WHITESPACE_CHAR_RE = /\s/u

/**
 * Limit the number of words in a string (linear O(N) scan — no ReDoS).
 */
export function words(str: string, maxWords = 100, end = '...'): string {
  if (maxWords === Number.POSITIVE_INFINITY) return str

  const cap = Number.isFinite(maxWords) ? Math.max(0, Math.floor(maxWords)) : 0
  if (cap === 0) return str.trim() === '' ? str : end

  const len = str.length
  let i = 0
  // Skip leading whitespace
  while (i < len && WHITESPACE_CHAR_RE.test(str[i]!)) i++
  if (i === len) return str

  let count = 0
  let endOfWord = 0

  while (i < len && count < cap) {
    // Advance through non-whitespace word
    while (i < len && !WHITESPACE_CHAR_RE.test(str[i]!)) i++
    endOfWord = i
    count++
    // Advance through trailing whitespace
    while (i < len && WHITESPACE_CHAR_RE.test(str[i]!)) i++
  }

  if (i >= len) {
    return str
  }

  return str.slice(0, endOfWord) + end
}

/**
 * Take the first or last `count` code points of a string.
 */
export function take(str: string, count: number): string {
  const chars = Array.from(str)
  const n = Math.trunc(count)
  if (n === 0) return ''

  if (n < 0) {
    return chars.slice(Math.max(0, chars.length + n)).join('')
  }

  return chars.slice(0, n).join('')
}

/**
 * Wrap a string to a given number of characters.
 */
export function wordWrap(str: string, characters = 75, breakStr = '\n', cutLongWords = false): string {
  if (characters === Number.POSITIVE_INFINITY) {
    return str.split('\n').join(breakStr)
  }

  const width = Number.isFinite(characters) ? Math.max(1, Math.floor(characters)) : 1
  const lines = str.split('\n')
  const wrappedLines: string[] = []

  for (const line of lines) {
    if (Array.from(line).length <= width) {
      wrappedLines.push(line)
      continue
    }

    const tokens = line.split(' ')
    let current = ''
    let currentLen = 0

    for (const token of tokens) {
      const tokenChars = Array.from(token)

      if (currentLen === 0) {
        if (cutLongWords && tokenChars.length > width) {
          for (let i = 0; i < tokenChars.length; i += width) {
            const sliceChars = tokenChars.slice(i, i + width)
            const slice = sliceChars.join('')

            if (i + width < tokenChars.length) {
              wrappedLines.push(slice)
            }
            else {
              current = slice
              currentLen = sliceChars.length
            }
          }
        }
        else {
          current = token
          currentLen = tokenChars.length
        }
      }
      else if (currentLen + 1 + tokenChars.length <= width) {
        current += ` ${token}`
        currentLen += 1 + tokenChars.length
      }
      else {
        wrappedLines.push(current)

        if (cutLongWords && tokenChars.length > width) {
          current = ''
          currentLen = 0

          for (let i = 0; i < tokenChars.length; i += width) {
            const sliceChars = tokenChars.slice(i, i + width)
            const slice = sliceChars.join('')

            if (i + width < tokenChars.length) {
              wrappedLines.push(slice)
            }
            else {
              current = slice
              currentLen = sliceChars.length
            }
          }
        }
        else {
          current = token
          currentLen = tokenChars.length
        }
      }
    }

    if (current.length > 0 || tokens.length === 0) {
      wrappedLines.push(current)
    }
  }

  return wrappedLines.join(breakStr)
}

// ── Padding ───────────────────────────────────────────────────────────────────

function buildPad(needed: number, pad: string): string {
  if (needed <= 0 || pad.length === 0) return ''

  const padChars = Array.from(pad)
  const repeats = Math.ceil(needed / padChars.length)
  return Array.from(pad.repeat(repeats)).slice(0, needed).join('')
}

/**
 * Pad the left side of a string with another string up to `length` code points.
 */
export function padLeft(str: string, length: number, pad = ' '): string {
  const needed = Math.floor(length) - Array.from(str).length
  if (needed <= 0 || pad === '') return str

  return buildPad(needed, pad) + str
}

/**
 * Pad the right side of a string with another string up to `length` code points.
 */
export function padRight(str: string, length: number, pad = ' '): string {
  const needed = Math.floor(length) - Array.from(str).length
  if (needed <= 0 || pad === '') return str

  return str + buildPad(needed, pad)
}

/**
 * Pad both sides of a string with another string up to `length` code points.
 */
export function padBoth(str: string, length: number, pad = ' '): string {
  const needed = Math.floor(length) - Array.from(str).length
  if (needed <= 0 || pad === '') return str

  const left = Math.floor(needed / 2)
  const right = needed - left
  return buildPad(left, pad) + str + buildPad(right, pad)
}

// ── Targeted Replacements & Counting ──────────────────────────────────────────

/**
 * Replace the first occurrence of `search` in `subject`.
 */
export function replaceFirst(search: string, replace: string, subject: string): string {
  if (search === '') return subject

  const idx = subject.indexOf(search)
  if (idx === -1) return subject

  return subject.slice(0, idx) + replace + subject.slice(idx + search.length)
}

/**
 * Replace the last occurrence of `search` in `subject`.
 */
export function replaceLast(search: string, replace: string, subject: string): string {
  if (search === '') return subject

  const idx = subject.lastIndexOf(search)
  if (idx === -1) return subject

  return subject.slice(0, idx) + replace + subject.slice(idx + search.length)
}

/**
 * Replace a given value in the string sequentially using an array of replacements.
 */
export function replaceArray(search: string, replace: readonly string[], subject: string): string {
  if (search === '') return subject

  const segments = subject.split(search)
  if (segments.length === 1) return subject

  let result = segments[0]!

  for (let i = 1; i < segments.length; i++) {
    const replacement = i - 1 < replace.length ? replace[i - 1]! : search
    result += replacement + segments[i]!
  }

  return result
}

/**
 * Count non-overlapping occurrences within a code point range, as in Stringable.substr.
 */
export function substrCount(haystack: string, needle: string, offset = 0, length?: number): number {
  if (needle === '') return 0

  let slice = haystack

  if (offset !== 0 || length !== undefined) {
    const chars = Array.from(haystack)
    const start = offset < 0 ? Math.max(0, chars.length + offset) : offset
    const end = length === undefined ? chars.length : length < 0 ? Math.max(0, chars.length + length) : start + length
    slice = chars.slice(start, end).join('')
  }

  let count = 0
  let pos = 0

  while (true) {
    const idx = slice.indexOf(needle, pos)
    if (idx === -1) break

    count++
    pos = idx + needle.length
  }

  return count
}

// ── Digits & Base64 ───────────────────────────────────────────────────────────

/**
 * Remove all non-numeric characters from a string.
 */
export function numbers(str: string): string {
  return str.replace(/\D+/g, '')
}

/**
 * Encode a UTF-8 string into Base64.
 */
export function toBase64(str: string): string {
  return Buffer.from(str, 'utf8').toString('base64')
}

/**
 * Decode a Base64 string back into UTF-8.
 */
export function fromBase64(str: string, strict = false): string {
  if (strict) {
    const cleaned = str.trim()
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned) || cleaned.length % 4 !== 0) {
      throw new Error('Invalid Base64 input')
    }

    const decoded = Buffer.from(cleaned, 'base64')
    if (decoded.toString('base64') !== cleaned) {
      throw new Error('Invalid Base64 input')
    }

    return decoded.toString('utf8')
  }

  return Buffer.from(str, 'base64').toString('utf8')
}

// ── Typography, Excerpt & Transliteration ─────────────────────────────────────

/**
 * Convert a string from camelCase, PascalCase, snake_case, or kebab-case into
 * space-delimited Title-Cased words (Laravel `Str::headline`).
 */
export function headline(str: string): string {
  const parts = str
    .replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
    .split(/[\s_\-]+/)
    .filter(Boolean)

  return parts
    .map((word) => {
      const chars = Array.from(word)
      if (chars.length === 0) return ''

      return chars[0]!.toLocaleUpperCase() + chars.slice(1).join('').toLocaleLowerCase()
    })
    .join(' ')
}

const APA_MINOR_WORDS = new Set([
  'a',
  'an',
  'and',
  'as',
  'at',
  'but',
  'by',
  'for',
  'if',
  'in',
  'nor',
  'of',
  'off',
  'on',
  'or',
  'per',
  'so',
  'the',
  'to',
  'up',
  'via',
  'yet',
])

function capitalizeWord(word: string): string {
  const chars = Array.from(word)
  if (chars.length === 0) return ''

  const idx = chars.findIndex(ch => /\p{L}/u.test(ch))
  if (idx === -1) return word

  chars[idx] = chars[idx]!.toLocaleUpperCase()

  for (let i = idx + 1; i < chars.length; i++) {
    chars[i] = chars[i]!.toLocaleLowerCase()
  }

  return chars.join('')
}

/**
 * Convert a string to APA style title case (Laravel `Str::apa`).
 */
export function apa(str: string): string {
  const trimmed = str.trim()
  if (trimmed === '') return str

  const tokens = trimmed.split(/(\s+)/)
  const wordIndices: number[] = []

  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] && !/^\s+$/.test(tokens[i]!)) {
      wordIndices.push(i)
    }
  }

  const firstWordIdx = wordIndices[0]
  const lastWordIdx = wordIndices[wordIndices.length - 1]
  let forceNextCap = false

  for (const idx of wordIndices) {
    const token = tokens[idx]!
    const isFirst = idx === firstWordIdx
    const isLast = idx === lastWordIdx

    // Handle hyphenated words: capitalize each part (except minor interior words unless major/first/last)
    if (token.includes('-') && !/^-+$/.test(token)) {
      const parts = token.split('-')
      tokens[idx] = parts
        .map((part, pIdx) => {
          const clean = part.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').toLowerCase()
          if (pIdx === 0 || pIdx === parts.length - 1 || clean.length >= 4 || !APA_MINOR_WORDS.has(clean)) {
            return capitalizeWord(part)
          }

          return part.toLowerCase()
        })
        .join('-')
    }
    else {
      const clean = token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').toLowerCase()

      if (isFirst || isLast || forceNextCap || clean.length >= 4 || !APA_MINOR_WORDS.has(clean)) {
        tokens[idx] = capitalizeWord(token)
      }
      else {
        tokens[idx] = token.toLowerCase()
      }
    }

    forceNextCap = /[:.?!—–]$/.test(token)
  }

  return tokens.join('')
}

export interface ExcerptOptions {
  radius?: number
  omission?: string
}

/**
 * Extract an excerpt from text around the first case-insensitive match of `phrase`.
 */
export function excerpt(
  text: string,
  phrase = '',
  options: ExcerptOptions = {},
): string | null {
  const radius = Math.max(0, Math.floor(options.radius ?? 100))
  const omission = options.omission ?? '...'

  if (phrase === '') {
    const chars = Array.from(text)
    if (chars.length <= radius) return text.trim()

    return chars.slice(0, radius).join('').trim() + omission
  }

  const match = new RegExp(escapeRegExp(phrase), 'iu').exec(text)
  if (!match) return null

  const beforeChars = Array.from(text.slice(0, match.index))
  const matched = match[0]
  const afterChars = Array.from(text.slice(match.index + matched.length))

  const startTruncated = beforeChars.length > radius
  const endTruncated = afterChars.length > radius

  const startSlice = startTruncated
    ? beforeChars.slice(beforeChars.length - radius).join('').trimStart()
    : beforeChars.join('').trimStart()

  const endSlice = endTruncated
    ? afterChars.slice(0, radius).join('').trimEnd()
    : afterChars.join('').trimEnd()

  return `${startTruncated ? omission : ''}${startSlice}${matched}${endSlice}${endTruncated ? omission : ''}`
}

/**
 * Transliterate a string to its closest ASCII representation using the slug
 * character maps plus Unicode NFD normalization. Characters that are already
 * ASCII are kept (`&` stays `&`) unless the `locale` map names them.
 */
export function ascii(str: string, locale?: string): string {
  const localeMap = locale && Object.hasOwn(slugLocales, locale) ? slugLocales[locale]! : {}
  let mapped = ''

  for (const ch of str.normalize('NFC')) {
    mapped += (Object.hasOwn(localeMap, ch) ? localeMap[ch] : undefined)
      ?? (ch < '\x80' ? ch : undefined)
      ?? (Object.hasOwn(slugCharMap, ch) ? slugCharMap[ch] : undefined)
      ?? ch
  }

  return mapped
    .normalize('NFD')
    .replace(/[\u0300-\u036F]/g, '')
    .replace(/[^\x20-\x7E\r\n\t]/g, '')
}

/**
 * Transliterate a UTF-8 string to ASCII, replacing unknown non-ASCII characters
 * with `unknown` (defaults to `'?'`).
 */
export function transliterate(str: string, unknown = '?'): string {
  let mapped = ''

  for (const ch of str.normalize('NFC')) {
    // ASCII is already ASCII: the slug map spells `&`, `$`, `%`, `<` and `|`
    // as words, which is right in a URL and wrong in text.
    mapped += ch < '\x80' ? ch : (Object.hasOwn(slugCharMap, ch) ? slugCharMap[ch] : undefined) ?? ch
  }

  const normalized = mapped
    .normalize('NFD')
    .replace(/[\u0300-\u036F]/g, '')

  let result = ''

  for (const ch of normalized) {
    const code = ch.codePointAt(0) ?? 0

    if (code <= 0x7F) {
      result += ch
    }
    else {
      result += unknown
    }
  }

  return result
}

// ── Markdown Rendering ────────────────────────────────────────────────────────

export interface MarkdownOptions {
  htmlInput?: 'escape' | 'strip' | 'allow'
  allowUnsafeLinks?: boolean
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function stripHtmlTags(text: string): string {
  let current = text
  // Loop until fixed point (each pass strictly shrinks `current.length` when a tag/comment is removed).
  while (true) {
    const next = current
      // Remove complete HTML comments and unclosed comment tails
      .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
      // Remove complete tags (including declarations/instructions)
      .replace(/<\/?[a-z!?][^<>]*>/gi, '')
      // Remove unclosed opening/closing tags at the end of a string
      .replace(/<\/?[a-z!?][^<>]*$/gi, '')
    if (next === current) break

    current = next
  }
  // Defuse any residual `<` that could form a tag opener when combined with surrounding text
  return current.replace(/<(?=\/?[a-z!?])/gi, '&lt;')
}

const SAFE_RASTER_DATA_URI = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif)(?:;[^,]*)?,/i
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i

function sanitizeUrl(rawUrl: string, allowUnsafeLinks: boolean): string {
  const trimmed = rawUrl.trim()
  if (allowUnsafeLinks) return trimmed

  const normalized = trimmed.replace(/[\s\u0000-\u001F\u007F]+/g, '')
  if (normalized.startsWith('//') || normalized.startsWith('/\\') || normalized.startsWith('\\')) {
    return ''
  }

  const lower = normalized.toLowerCase()

  if (URL_SCHEME.test(lower)) {
    if (
      lower.startsWith('http:')
      || lower.startsWith('https:')
      || lower.startsWith('mailto:')
      || lower.startsWith('tel:')
      || SAFE_RASTER_DATA_URI.test(lower)
    ) {
      return trimmed
    }

    return ''
  }

  return trimmed
}

let markdownRenderSeq = 0

function makeRenderSentinel(text: string): string {
  let sentinel = `\u0000MD${(++markdownRenderSeq).toString(36)}X`

  while (text.includes(sentinel)) {
    sentinel += 'X'
  }

  return sentinel
}

const MAX_URL_PAREN_DEPTH = 8

/**
 * Linear-time parser for Markdown link/image destination `(url "optional title")`
 * starting at the index of `(`. Returns `null` if not a valid destination.
 * Bounding paren nesting guarantees O(1) bailout on adversarial `((...` input.
 */
function parseMarkdownDestination(
  text: string,
  openParenIdx: number,
  lastCloseParen: number,
): { url: string, title?: string, closeIdx: number } | null {
  if (openParenIdx >= lastCloseParen || text.charCodeAt(openParenIdx) !== 40) return null
  const len = text.length
  let i = openParenIdx + 1
  let depth = 1
  const urlStart = i

  while (i < len && i <= lastCloseParen) {
    const ch = text.charCodeAt(i)
    // Newline or control char aborts destination
    if (ch === 10 || ch === 13) return null
    // Whitespace at depth 1 terminates URL and may precede an optional "title"
    if ((ch === 32 || ch === 9) && depth === 1) break

    if (ch === 40) { // '('
      depth++
      if (depth > MAX_URL_PAREN_DEPTH) return null
    }
    else if (ch === 41) { // ')'
      depth--

      if (depth === 0) {
        const url = text.slice(urlStart, i)
        if (!url) return null

        return { url, closeIdx: i }
      }
    }

    i++
  }

  if (depth !== 1 || i <= urlStart) return null
  const url = text.slice(urlStart, i)

  // Skip whitespace between URL and optional "title"
  while (i < len && (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9)) i++

  if (i < len && text.charCodeAt(i) === 41) {
    return { url, closeIdx: i }
  }

  if (i < len && text.charCodeAt(i) === 34) { // '"'
    const titleStart = i + 1
    const titleEnd = text.indexOf('"', titleStart)
    if (titleEnd === -1) return null

    const title = text.slice(titleStart, titleEnd)
    if (title.includes('\n') || title.includes('\r')) return null

    let afterTitle = titleEnd + 1
    while (afterTitle < len && (text.charCodeAt(afterTitle) === 32 || text.charCodeAt(afterTitle) === 9)) afterTitle++

    if (afterTitle < len && text.charCodeAt(afterTitle) === 41) {
      return { url, title, closeIdx: afterTitle }
    }
  }

  return null
}

function replaceMarkdownConstructs(
  text: string,
  isImage: boolean,
  onMatch: (label: string, url: string, title?: string) => string,
): string {
  const lastCloseParen = text.lastIndexOf(')')
  if (lastCloseParen === -1) return text

  let out = ''
  let cursor = 0
  const len = text.length

  while (cursor < len) {
    const startIdx = isImage ? text.indexOf('![', cursor) : text.indexOf('[', cursor)

    if (startIdx === -1 || startIdx >= lastCloseParen) {
      out += text.slice(cursor)
      break
    }

    const labelStart = isImage ? startIdx + 2 : startIdx + 1
    const closeBracket = text.indexOf(']', labelStart)

    if (closeBracket === -1 || closeBracket >= lastCloseParen) {
      out += text.slice(cursor)
      break
    }

    // If another unclosed '[' appears before ']', skip forward to it so nested brackets don't mispair
    const nestedOpen = text.indexOf('[', labelStart)

    if (nestedOpen !== -1 && nestedOpen < closeBracket) {
      const nextPos = isImage && nestedOpen > 0 && text.charCodeAt(nestedOpen - 1) === 33
        ? nestedOpen - 1
        : nestedOpen
      out += text.slice(cursor, nextPos)
      cursor = nextPos
      continue
    }

    const label = text.slice(labelStart, closeBracket)
    const openParenIdx = closeBracket + 1

    if ((!isImage && label.length === 0) || openParenIdx >= len || text.charCodeAt(openParenIdx) !== 40) {
      out += text.slice(cursor, labelStart)
      cursor = labelStart
      continue
    }

    const dest = parseMarkdownDestination(text, openParenIdx, lastCloseParen)

    if (!dest) {
      out += text.slice(cursor, labelStart)
      cursor = labelStart
      continue
    }

    out += text.slice(cursor, startIdx)
    out += onMatch(label, dest.url, dest.title)
    cursor = dest.closeIdx + 1
  }

  return out
}

function renderInline(text: string, options: MarkdownOptions): string {
  const htmlInput = options.htmlInput ?? 'escape'
  const allowUnsafeLinks = options.allowUnsafeLinks ?? false
  const sentinel = makeRenderSentinel(text)

  // Extract inline code spans first so their contents are protected from formatting
  const codePlaceholders: string[] = []
  // eslint-disable-next-line pickier/no-unused-vars
  let processed = text.replace(/`([^`]+)`/g, (match, code: string) => {
    const idx = codePlaceholders.length
    codePlaceholders.push(`<code>${escapeHtml(code)}</code>`)
    return `${sentinel}CODE${idx}\u0000`
  })

  // Extract images first (linear scan, no ReDoS) so linked images `[![badge](img)](url)` resolve cleanly
  const imagePlaceholders: string[] = []
  processed = replaceMarkdownConstructs(processed, true, (alt, url, title) => {
    const safeUrl = sanitizeUrl(url, allowUnsafeLinks)
    const idx = imagePlaceholders.length
    const titleAttr = title ? ` title="${escapeHtml(title)}"` : ''
    imagePlaceholders.push(`<img src="${escapeHtml(safeUrl)}" alt="${escapeHtml(alt)}"${titleAttr} />`)
    return `${sentinel}IMG${idx}\u0000`
  })

  // Extract links second (linear scan, no ReDoS)
  const linkPlaceholders: string[] = []
  processed = replaceMarkdownConstructs(processed, false, (label, url, title) => {
    const safeUrl = sanitizeUrl(url, allowUnsafeLinks)
    const idx = linkPlaceholders.length
    const titleAttr = title ? ` title="${escapeHtml(title)}"` : ''
    const safeLabel = renderInlineFormatting(
      htmlInput === 'escape' ? escapeHtml(label) : (htmlInput === 'strip' ? stripHtmlTags(label) : label),
    )
    linkPlaceholders.push(`<a href="${escapeHtml(safeUrl)}"${titleAttr}>${safeLabel}</a>`)
    return `${sentinel}LINK${idx}\u0000`
  })

  if (htmlInput === 'escape') {
    processed = escapeHtml(processed)
  }
  else if (htmlInput === 'strip') {
    processed = stripHtmlTags(processed)
  }

  processed = renderInlineFormatting(processed)

  // Restore links first, then images (including images nested inside link labels), then inline code
  const escapedSentinel = sentinel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // eslint-disable-next-line pickier/no-unused-vars
  processed = processed.replace(new RegExp(`${escapedSentinel}LINK(\\d+)\\u0000`, 'g'), (match, idx: string) => linkPlaceholders[Number(idx)] ?? '')
  // eslint-disable-next-line pickier/no-unused-vars
  processed = processed.replace(new RegExp(`${escapedSentinel}IMG(\\d+)\\u0000`, 'g'), (match, idx: string) => imagePlaceholders[Number(idx)] ?? '')
  // eslint-disable-next-line pickier/no-unused-vars
  processed = processed.replace(new RegExp(`${escapedSentinel}CODE(\\d+)\\u0000`, 'g'), (match, idx: string) => codePlaceholders[Number(idx)] ?? '')

  return processed
}

/**
 * Apply inline delimiter formatting in O(N) time without regex catastrophic
 * backtracking on repeated unmatched markers (e.g. `***a***a...`).
 */
function replaceInlineDelimiter(
  text: string,
  delim: string,
  openTag: string,
  closeTag: string,
  options?: { requireWordBoundary?: boolean, rejectAdjacentSpace?: boolean },
): string {
  const dLen = delim.length
  if (!text.includes(delim)) return text

  const out: string[] = []
  let i = 0
  const len = text.length

  while (i < len) {
    const start = text.indexOf(delim, i)

    if (start === -1) {
      out.push(text.slice(i))
      break
    }

    const prevCh = start > 0 ? text[start - 1]! : ''
    const afterStart = start + dLen
    const nextCh = afterStart < len ? text[afterStart]! : ''

    const validOpen = (
      (!options?.requireWordBoundary || !/[\w_]/.test(prevCh))
      && (!options?.rejectAdjacentSpace || (nextCh !== '' && !/\s/.test(nextCh)))
      && !(dLen === 1 && (prevCh === delim || nextCh === delim))
    )

    if (!validOpen) {
      out.push(text.slice(i, afterStart))
      i = afterStart
      continue
    }

    let searchFrom = afterStart
    let end = -1

    while (searchFrom < len) {
      const candidate = text.indexOf(delim, searchFrom)
      if (candidate === -1) break

      const beforeEnd = text[candidate - 1]!
      const afterEndIdx = candidate + dLen
      const afterEnd = afterEndIdx < len ? text[afterEndIdx]! : ''
      const validClose = (
        candidate > afterStart
        && (!options?.rejectAdjacentSpace || !/\s/.test(beforeEnd))
        && (!options?.requireWordBoundary || !/[\w_]/.test(afterEnd))
        && !(dLen === 1 && (beforeEnd === delim || afterEnd === delim))
      )

      if (validClose) {
        end = candidate
        break
      }

      searchFrom = candidate + 1
    }

    if (end === -1) {
      // No valid closing delimiter anywhere in the rest of the string
      out.push(text.slice(i))
      break
    }

    out.push(text.slice(i, start), openTag, text.slice(afterStart, end), closeTag)
    i = end + dLen
  }

  return out.join('')
}

function renderInlineFormatting(text: string): string {
  let out = replaceInlineDelimiter(text, '***', '<strong><em>', '</em></strong>')
  out = replaceInlineDelimiter(out, '___', '<strong><em>', '</em></strong>')
  out = replaceInlineDelimiter(out, '**', '<strong>', '</strong>')
  out = replaceInlineDelimiter(out, '__', '<strong>', '</strong>')
  out = replaceInlineDelimiter(out, '~~', '<del>', '</del>')
  out = replaceInlineDelimiter(out, '*', '<em>', '</em>', { rejectAdjacentSpace: true })
  out = replaceInlineDelimiter(out, '_', '<em>', '</em>', { requireWordBoundary: true, rejectAdjacentSpace: true })
  return out
}

/**
 * Convert inline Markdown into safe HTML (without surrounding `<p>` tags).
 */
export function inlineMarkdown(str: string, options: MarkdownOptions = {}): string {
  if (!str) return ''

  return renderInline(str.trim(), options)
}

/**
 * Convert GitHub-flavored Markdown into safe HTML.
 * Escapes raw HTML and strips unsafe link protocols (`javascript:`, `vbscript:`) by default.
 */
export function markdown(str: string, options: MarkdownOptions = {}): string {
  if (!str.trim()) return ''

  const lines = str.replace(/\r\n?/g, '\n').split('\n')
  const html: string[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]!

    // Blank line
    if (/^\s*$/.test(line)) {
      i++
      continue
    }

    // Fenced code block (accepts arbitrary info strings like ```c++, ```ts title="x", ```.env)
    const fenceMatch = /^```([^\n]*)$/.exec(line.trim())

    if (fenceMatch) {
      const firstWord = (fenceMatch[1] ?? '').trim().split(/\s+/)[0] ?? ''
      const lang = firstWord.replace(/^[^a-zA-Z0-9]+/, '').replace(/[^a-zA-Z0-9_+-]/g, '')
      const codeLines: string[] = []
      i++

      while (i < lines.length && !/^```\s*$/.test(lines[i]!.trim())) {
        codeLines.push(lines[i]!)
        i++
      }

      if (i < lines.length) i++ // consume closing fence
      const classAttr = lang ? ` class="language-${escapeHtml(lang)}"` : ''
      html.push(`<pre><code${classAttr}>${escapeHtml(codeLines.join('\n'))}</code></pre>`)
      continue
    }

    // Horizontal rule
    if (/^(?:[-*_]\s*){3,}$/.test(line.trim())) {
      html.push('<hr />')
      i++
      continue
    }

    // Heading (# through ######)
    const headingMatch = /^(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/.exec(line.trim())

    if (headingMatch) {
      const level = headingMatch[1]!.length
      html.push(`<h${level}>${renderInline(headingMatch[2]!, options)}</h${level}>`)
      i++
      continue
    }

    // Blockquote
    if (/^>\s?/.test(line)) {
      const quoteLines: string[] = []

      while (i < lines.length && /^>\s?/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^>\s?/, ''))
        i++
      }

      html.push(`<blockquote>${markdown(quoteLines.join('\n'), options)}</blockquote>`)
      continue
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = []

      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i]!)) {
        items.push(`<li>${renderInline(lines[i]!.replace(/^\s*[-*+]\s+/, ''), options)}</li>`)
        i++
      }

      html.push(`<ul>${items.join('')}</ul>`)
      continue
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = []

      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        items.push(`<li>${renderInline(lines[i]!.replace(/^\s*\d+\.\s+/, ''), options)}</li>`)
        i++
      }

      html.push(`<ol>${items.join('')}</ol>`)
      continue
    }

    // Paragraph (collect consecutive plain lines, guaranteed to advance by >= 1 line)
    const paraLines: string[] = []
    const startI = i

    while (
      i < lines.length
      && !/^\s*$/.test(lines[i]!)
      && !/^```/.test(lines[i]!.trim())
      && !/^#{1,6}\s+/.test(lines[i]!.trim())
      && !/^>\s?/.test(lines[i]!)
      && !/^\s*[-*+]\s+/.test(lines[i]!)
      && !/^\s*\d+\.\s+/.test(lines[i]!)
      && !/^(?:[-*_]\s*){3,}$/.test(lines[i]!.trim())
    ) {
      paraLines.push(lines[i]!)
      i++
    }

    if (i === startI) {
      paraLines.push(lines[i]!)
      i++
    }

    html.push(`<p>${renderInline(paraLines.join('\n'), options)}</p>`)
  }

  return html.join('\n')
}

// ── Secure Password Generator ─────────────────────────────────────────────────

const LOWER_CHARS = 'abcdefghijklmnopqrstuvwxyz'
const UPPER_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
const NUMBER_CHARS = '0123456789'
const SYMBOL_CHARS = '~!#$%^&*()-_.,<>/?[]{}=+|;:'

/**
 * Generate a cryptographically secure random password using `crypto.getRandomValues`
 * with rejection sampling and guaranteed inclusion of each enabled character class.
 */
export function password(
  length = 32,
  letters = true,
  numbersFlag = true,
  symbols = true,
  spaces = false,
): string {
  if (!Number.isFinite(length)) return ''

  const len = Math.floor(length)
  if (len <= 0) return ''

  const pools: string[] = []

  if (letters) {
    pools.push(LOWER_CHARS, UPPER_CHARS)
  }

  if (numbersFlag) {
    pools.push(NUMBER_CHARS)
  }

  if (symbols) {
    pools.push(SYMBOL_CHARS)
  }

  if (spaces) {
    pools.push(' ')
  }

  if (pools.length === 0) {
    throw new RangeError('password() requires at least one character group to be enabled')
  }

  const allChars = pools.join('')
  const result: string[] = []

  // Guarantee at least one character from each enabled pool (up to requested length)
  const guaranteedCount = Math.min(len, pools.length)

  for (let i = 0; i < guaranteedCount; i++) {
    const pool = pools[i]!
    result.push(pool[secureRandomInt(pool.length)]!)
  }

  // Fill remaining characters uniformly from combined pool
  while (result.length < len) {
    result.push(allChars[secureRandomInt(allChars.length)]!)
  }

  // Cryptographically secure Fisher-Yates shuffle
  for (let i = result.length - 1; i > 0; i--) {
    const j = secureRandomInt(i + 1)
    const tmp = result[i]!
    result[i] = result[j]!
    result[j] = tmp
  }

  return result.join('')
}
