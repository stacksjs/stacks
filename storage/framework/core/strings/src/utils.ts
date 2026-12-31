import { slugify } from './slug'

interface SlugOptions {
  replacement?: string
  remove?: RegExp
  lower?: boolean
  strict?: boolean
  locale?: string
  trim?: boolean
}

// port from nanoid
// https://github.com/ai/nanoid
export const urlAlphabet = 'useandom-26T198340PX75pxJACKVERYMINDBUSHWOLF_GQZbfghjklqvwyzrict'

/**
 * Replace backslash to slash
 *
 * @category String
 * @example
 * ```
 * slash('C:\\Users\\Chris') => 'C:/Users/Chris'
 * ```
 */
export function slash(str: string): string {
  return str.replace(/\\/g, '/')
}

/**
 * Ensure prefix of a string
 *
 * @category String
 * @example
 * ```
 * ensurePrefix('https://', 'google.com') => 'https://google.com'
 * ensurePrefix('https://', 'https://google.com') => 'https://google.com'
 * ```
 */
export function ensurePrefix<P extends string, S extends string>(
  prefix: P,
  str: S,
): S extends `${P}${string}` ? S : `${P}${S}`
export function ensurePrefix(prefix: string, str: string): string

export function ensurePrefix(prefix: string, str: string): string {
  if (!str.startsWith(prefix))
    return prefix + str

  return str
}

/**
 * Ensure suffix of a string
 *
 * @category String
 * @example
 * ```
 * ensureSuffix('.js', 'index') => 'index.js'
 * ensureSuffix('.js', 'index.js') => 'index.js'
 * ```
 */
export function ensureSuffix<Sfx extends string, S extends string>(
  suffix: Sfx,
  str: S,
): S extends `${string}${Sfx}` ? S : `${S}${Sfx}`
export function ensureSuffix(suffix: string, str: string): string

export function ensureSuffix(suffix: string, str: string): string {
  return str.endsWith(suffix) ? str : str + suffix
}

/**
 * Dead simple template engine, just like Python's `.format()`
 *
 * @category String
 * @example
 * ```
 * const result = template('Hello {0}! My name is {1}.',
 *   'Buddy',
 *   'Chris'
 * ) // Hello Buddy! My name is Chris.
 * ```
 */
export function template(str: string, ...args: unknown[]): string {
  return str.replace(/\{(\d+)\}/g, (match, key) => {
    const index = Number(key)

    // `String(...)` rather than handing the value back raw: `replace` coerces
    // whatever it is given, so this is the same result, written down. As
    // `any[]` the substitution was unchecked and `template('{0}', {})`
    // silently produced "[object Object]".
    return Number.isNaN(index) || args[index] === undefined ? match : String(args[index])
  })
}

/**
 * Shorten a string to at most `length` characters, `end` included.
 *
 * Characters are code points, so an emoji is never cut in half. When `length`
 * is shorter than `end`, as much of `end` as fits: `slice` with a negative
 * end used to count back from the far end, so `truncate('hello world', 2)`
 * gave the 13 characters `hello worl...`.
 *
 * @category String
 * @example
 * ```
 * truncate('hello world', 8) => 'hello...'
 * truncate('hello world', 2) => '..'
 * ```
 */
export function truncate(str: string, length: number, end = '...'): string {
  const chars = Array.from(str)
  const limit = Math.max(0, Math.floor(length))
  if (chars.length <= limit)
    return str

  const marker = Array.from(end).slice(0, limit)
  return chars.slice(0, limit - marker.length).join('') + marker.join('')
}

/**
 * Generate a random string.
 *
 * Uses `crypto.getRandomValues()` so the result is suitable for tokens,
 * password reset codes, API keys, and any other security-sensitive use —
 * `Math.random()` is predictable and would let an attacker reproduce
 * "random" tokens given enough sample output.
 *
 * @category String
 */
export function random(size = 16, dict: string = urlAlphabet): string {
  const chars = Array.from(dict)
  const len = chars.length
  if (!Number.isFinite(size) || size <= 0 || len === 0) return ''

  const targetSize = Math.floor(size)
  if (targetSize <= 0) return ''
  // crypto.getRandomValues is available in Bun, Node ≥19, and all browsers.
  // Falling back to Math.random would silently downgrade security; better
  // to throw if the platform lacks it so the bug surfaces immediately.
  const g = (globalThis as { crypto?: { getRandomValues?: <T extends ArrayBufferView>(a: T) => T } })
  if (!g.crypto?.getRandomValues)
    throw new Error('[strings.random] crypto.getRandomValues is not available; cannot generate secure random string.')

  // Rejection sampling eliminates modulo bias (e.g. 256 % 62 != 0) and
  // chunks calls below WebCrypto's 65536-byte getRandomValues limit.
  // Use Uint32Array when dict has more than 256 characters so `maxVal` is never 0.
  let id = ''
  let count = 0

  if (len <= 256) {
    const maxByte = Math.floor(256 / len) * len
    const chunkSize = Math.min(65536, Math.max(64, targetSize * 2))
    const buf = new Uint8Array(chunkSize)

    while (count < targetSize) {
      g.crypto.getRandomValues(buf)

      for (let i = 0; i < buf.length && count < targetSize; i++) {
        const byte = buf[i]!

        if (byte < maxByte) {
          id += chars[byte % len]!
          count++
        }
      }
    }
  }
  else {
    const maxVal = Math.floor(0x1_0000_0000 / len) * len
    const chunkSize = Math.min(16384, Math.max(32, targetSize * 2))
    const buf = new Uint32Array(chunkSize)

    while (count < targetSize) {
      g.crypto.getRandomValues(buf)

      for (let i = 0; i < buf.length && count < targetSize; i++) {
        const val = buf[i]!

        if (val < maxVal) {
          id += chars[val % len]!
          count++
        }
      }
    }
  }

  return id
}

/**
 * Slugify a string
 * @category string
 * @example
 * ```
 * slug('Hello World') => 'hello-world'
 * ```
 */
export function slug(str: string, options?: SlugOptions): string {
  return slugify(str, {
    ...options,
    lower: options?.lower ?? true,
    strict: options?.strict ?? true,
  })
}

export * from './detect-indent'
export * from './detect-newline'
