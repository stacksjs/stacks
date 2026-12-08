import { timingSafeEqual } from 'node:crypto'
import { base64Encode, hashPassword, verifyPassword } from 'ts-security-crypto'

/**
 * Lazy-load hashing config to avoid circular dependency issues.
 * Cached after first successful load.
 */
let _hashingConfigCache: { driver?: string, bcrypt?: { rounds?: number }, argon2?: { memory?: number, time?: number } } | null = null

function getHashingConfig(): {
  driver?: string
  bcrypt?: { rounds?: number }
  argon2?: { memory?: number, time?: number }
} {
  if (_hashingConfigCache)
    return _hashingConfigCache

  try {
    // Dynamic import to avoid circular dependency
    // eslint-disable-next-line ts/no-require-imports
    const { hashing } = require('@stacksjs/config')
    _hashingConfigCache = hashing || {}
    return _hashingConfigCache!
  }
  catch {
    console.warn('[Security] Failed to load hashing config, using defaults')
    _hashingConfigCache = {
      driver: 'bcrypt',
      bcrypt: { rounds: 12 },
      argon2: { memory: 65536, time: 2 },
    }
    return _hashingConfigCache
  }
}

/**
 * Supported hashing algorithms
 */
export type HashAlgorithm = 'bcrypt' | 'argon2' | 'argon2id' | 'argon2i' | 'argon2d'

/**
 * Options for creating a hash
 */
export interface HashMakeOptions {
  /** The hashing algorithm to use */
  algorithm?: HashAlgorithm
  /** Bcrypt cost factor (4-31) */
  rounds?: number
  /** Argon2 memory cost in kibibytes */
  memory?: number
  /** Argon2 time cost (iterations) */
  time?: number
}

/**
 * Information about a hashed value
 */
export interface HashInfo {
  /** The algorithm used */
  algorithm: HashAlgorithm | 'unknown'
  /** Algorithm-specific options extracted from the hash */
  options: {
    /** Bcrypt cost or Argon2 time cost */
    rounds?: number
    /** Argon2 memory cost */
    memory?: number
    /** Argon2 parallelism */
    parallelism?: number
    /** Argon2 version */
    version?: number
  }
}

/**
 * Detect the hashing algorithm from a hash string
 * Laravel-compatible hash detection
 */
export function detectAlgorithm(hash: string): HashAlgorithm | 'unknown' {
  if (!hash || typeof hash !== 'string') {
    return 'unknown'
  }

  // Bcrypt hashes start with $2a$, $2b$, or $2y$
  if (hash.startsWith('$2a$') || hash.startsWith('$2b$') || hash.startsWith('$2y$')) {
    return 'bcrypt'
  }

  // Argon2 hashes start with $argon2id$, $argon2i$, or $argon2d$
  if (hash.startsWith('$argon2id$')) {
    return 'argon2id'
  }
  if (hash.startsWith('$argon2i$')) {
    return 'argon2i'
  }
  if (hash.startsWith('$argon2d$')) {
    return 'argon2d'
  }

  return 'unknown'
}

/**
 * Extract information from a hash string
 * Similar to Laravel's Hash::info()
 */
export function info(hash: string): HashInfo {
  const algorithm = detectAlgorithm(hash)
  const options: HashInfo['options'] = {}

  if (algorithm === 'bcrypt') {
    // Bcrypt format: $2a$XX$... where XX is the cost
    const match = hash.match(/^\$2[aby]\$(\d{2})\$/)
    if (match && match[1] !== undefined) {
      options.rounds = Number.parseInt(match[1], 10)
    }
  }
  else if (algorithm === 'argon2id' || algorithm === 'argon2i' || algorithm === 'argon2d') {
    // Argon2 format: $argon2id$v=XX$m=XXXX,t=XX,p=XX$...
    const versionMatch = hash.match(/v=(\d+)/)
    const memoryMatch = hash.match(/m=(\d+)/)
    const timeMatch = hash.match(/t=(\d+)/)
    const parallelismMatch = hash.match(/p=(\d+)/)

    if (versionMatch && versionMatch[1] !== undefined) options.version = Number.parseInt(versionMatch[1], 10)
    if (memoryMatch && memoryMatch[1] !== undefined) options.memory = Number.parseInt(memoryMatch[1], 10)
    if (timeMatch && timeMatch[1] !== undefined) options.rounds = Number.parseInt(timeMatch[1], 10)
    if (parallelismMatch && parallelismMatch[1] !== undefined) options.parallelism = Number.parseInt(parallelismMatch[1], 10)
  }

  return { algorithm, options }
}

/**
 * Check if a hash needs to be rehashed
 * Similar to Laravel's Hash::needsRehash()
 *
 * Returns true if:
 * - The algorithm doesn't match the configured default
 * - The cost/rounds don't match the configured values
 */
export function needsRehash(hash: string, options?: HashMakeOptions): boolean {
  const hashInfo = info(hash)
  const config = getHashingConfig()
  const configuredDriver = options?.algorithm || config.driver || 'bcrypt'

  // Normalize algorithm names for comparison
  const normalizeAlgorithm = (alg: string): string => {
    if (alg === 'argon2') return 'argon2id'
    return alg
  }

  const currentAlgorithm = normalizeAlgorithm(hashInfo.algorithm)
  const targetAlgorithm = normalizeAlgorithm(configuredDriver)

  // Different algorithm means rehash needed
  if (currentAlgorithm !== targetAlgorithm) {
    return true
  }

  // Check cost/rounds for bcrypt
  if (currentAlgorithm === 'bcrypt') {
    // Default must match hash creation (`bcryptEncode` uses 12). With 10
    // here, any config that omits `bcrypt.rounds` created hashes at cost 12
    // but compared against 10, so needsRehash returned true forever and
    // every successful login re-hashed the password endlessly. #1985.
    const configuredRounds = options?.rounds || config.bcrypt?.rounds || 12
    if (hashInfo.options.rounds !== configuredRounds) {
      return true
    }
  }

  // Check parameters for argon2
  if (currentAlgorithm.startsWith('argon2')) {
    const configuredMemory = options?.memory || config.argon2?.memory || 65536
    const configuredTime = options?.time || config.argon2?.time || 2

    if (hashInfo.options.memory !== configuredMemory || hashInfo.options.rounds !== configuredTime) {
      return true
    }
  }

  return false
}

/**
 * Hash a value using the configured or specified algorithm
 * Similar to Laravel's Hash::make()
 */
const MAX_PASSWORD_BYTES = 4096
const MAX_BCRYPT_BYTES = 72

function assertValidPasswordLength(value: string, algorithm: string): void {
  const byteLen = Buffer.byteLength(value, 'utf8')
  if (byteLen > MAX_PASSWORD_BYTES)
    throw new RangeError(`Password exceeds maximum allowed length of ${MAX_PASSWORD_BYTES} bytes.`)
  if (algorithm === 'bcrypt' && byteLen > MAX_BCRYPT_BYTES)
    throw new RangeError(`Password exceeds bcrypt's ${MAX_BCRYPT_BYTES}-byte limit; use argon2id or a shorter password.`)
}

export async function make(value: string, options?: HashMakeOptions): Promise<string> {
  const config = getHashingConfig()
  const algorithm = options?.algorithm || config.driver || 'bcrypt'
  assertValidPasswordLength(value, algorithm)

  if (algorithm === 'bcrypt') {
    return await bcryptEncode(value, options?.rounds)
  }

  if (algorithm === 'argon2' || algorithm === 'argon2id' || algorithm === 'argon2i' || algorithm === 'argon2d') {
    const type = algorithm === 'argon2' ? 'argon2id' : algorithm
    return await argon2Encode(value, {
      type,
      memory: options?.memory,
      time: options?.time,
    })
  }

  throw new Error(`Unsupported hashing algorithm: ${algorithm}`)
}

/**
 * `make`, answering in place.
 *
 * A model write returns its row where it is written, and a `set:` hook that
 * hashes a password is part of that write: if the hook is asynchronous the
 * write has to wait for it and becomes a promise. This is the same hash,
 * computed on the calling thread. That costs what the hash costs (about a
 * quarter of a second for bcrypt at 12 rounds) and nothing else runs on the
 * thread meanwhile, so use it where the row is wanted in place and `make`
 * where the wait is the better trade.
 */
export function makeSync(value: string, options?: HashMakeOptions): string {
  const config = getHashingConfig()
  const algorithm = options?.algorithm || config.driver || 'bcrypt'
  assertValidPasswordLength(value, algorithm)

  if (algorithm === 'bcrypt')
    return Bun.password.hashSync(value, { algorithm: 'bcrypt', cost: options?.rounds || config.bcrypt?.rounds || 12 })

  if (algorithm === 'argon2' || algorithm === 'argon2id' || algorithm === 'argon2i' || algorithm === 'argon2d') {
    return Bun.password.hashSync(value, {
      algorithm: algorithm === 'argon2' ? 'argon2id' : algorithm,
      memoryCost: options?.memory || config.argon2?.memory || 65536,
      timeCost: options?.time || config.argon2?.time || 2,
    })
  }

  throw new Error(`Unsupported hashing algorithm: ${algorithm}`)
}

/**
 * Verify a value against a hash
 * Similar to Laravel's Hash::check()
 *
 * Auto-detects the algorithm from the hash format
 */
export async function check(value: string, hash: string): Promise<boolean> {
  if (!value || !hash) {
    return false
  }
  const byteLen = Buffer.byteLength(value, 'utf8')
  if (byteLen > MAX_PASSWORD_BYTES)
    return false

  const algorithm = detectAlgorithm(hash)
  if (algorithm === 'bcrypt' && byteLen > MAX_BCRYPT_BYTES)
    return false

  if (algorithm === 'unknown') {
    // Try to verify anyway - the underlying library might handle it
    try {
      return await verifyPassword(value, hash)
    }
    catch {
      return false
    }
  }

  return await verifyPassword(value, hash)
}

/**
 * Encode a password using bcrypt
 * Laravel uses $2y$ prefix, rounds 10-12 by default
 */
export async function bcryptEncode(password: string, rounds?: number): Promise<string> {
  assertValidPasswordLength(password, 'bcrypt')
  const config = getHashingConfig()
  const cost = rounds || config.bcrypt?.rounds || 12

  return await hashPassword(password, {
    algorithm: 'bcrypt',
    cost,
  })
}

/**
 * Encode a password using Argon2
 */
export async function argon2Encode(
  password: string,
  options?: {
    type?: 'argon2id' | 'argon2i' | 'argon2d'
    memory?: number
    time?: number
  },
): Promise<string> {
  const config = getHashingConfig()
  const type = options?.type || 'argon2id'
  const memory = options?.memory || config.argon2?.memory || 65536
  const time = options?.time || config.argon2?.time || 2

  return await hashPassword(password, {
    algorithm: type,
    memoryCost: memory,
    timeCost: time,
  })
}

/**
 * Constant-time string comparison.
 *
 * Use this to compare opaque tokens (CSRF tokens, signed URL signatures,
 * webhook HMACs, API keys). A naive `a === b` compares character-by-
 * character and short-circuits on the first mismatch, so the time the
 * comparison takes leaks information about how many leading characters
 * matched — enough for a remote attacker to brute-force the rest.
 *
 * Strings of different lengths are reported as unequal in constant time
 * so length itself doesn't leak.
 */
export function timingSafeEqualString(a: string, b: string): boolean {
  // Equalize length first so the timingSafeEqual call below sees buffers
  // of identical length even when `a.length !== b.length`. We still
  // return false in that case — the equal-length comparison is just to
  // keep the work-shape constant.
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ab.length !== bb.length) {
    // Compare against itself to keep timing constant, then return false.
    timingSafeEqual(ab, ab)
    return false
  }
  return timingSafeEqual(ab, bb)
}

// Function-based exports (preferred API)
export {
  make as hashMake,
  makeSync as hashMakeSync,
  check as hashCheck,
  needsRehash as hashNeedsRehash,
  info as hashInfo,
  detectAlgorithm as hashDetectAlgorithm,
}

// Legacy exports for backwards compatibility
export { make as makeHash, makeSync as makeHashSync, check as verifyHash, base64Encode }
