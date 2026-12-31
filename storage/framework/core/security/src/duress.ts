import { Buffer } from 'node:buffer'
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'

/**
 * Constant-time primary-vs-duress access code verification.
 *
 * Allows security-critical applications (farm alarms, vaults, admin panels) to
 * configure a secondary "duress" code alongside a primary disarm code. Both
 * hashes are always evaluated with scrypt + timingSafeEqual so timing cannot
 * reveal whether a duress code is configured or matched.
 */

const SCRYPT_N = 16_384
const SCRYPT_R = 8
const SCRYPT_P = 1
const KEY_LEN = 32
const DUMMY_SALT = '00000000000000000000000000000000'
const DUMMY_DERIVED = Buffer.alloc(KEY_LEN)

export type DuressMatchOutcome = 'primary' | 'duress' | 'none'

export function hashAccessCode(code: string, saltHex?: string): string {
  const normalized = String(code ?? '').trim()
  if (!normalized)
    throw new Error('Access code cannot be empty.')

  const salt = saltHex ?? randomBytes(16).toString('hex')
  const derived = scryptSync(normalized, salt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P })
  return `scrypt$${salt}$${derived.toString('hex')}`
}

function constantTimeVerifyHash(code: string, encodedHash: string | null | undefined): boolean {
  let salt = DUMMY_SALT
  let expected = DUMMY_DERIVED
  let validFormat = false

  if (typeof encodedHash === 'string') {
    const parts = encodedHash.split('$')

    if (parts.length === 3 && parts[0] === 'scrypt' && parts[1] && parts[2]) {
      const candidate = Buffer.from(parts[2], 'hex')

      if (candidate.length === KEY_LEN) {
        salt = parts[1]
        expected = candidate
        validFormat = true
      }
    }
  }

  const actual = scryptSync(code, salt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P })
  const equal = timingSafeEqual(actual, expected)
  return validFormat && equal
}

export function verifyPrimaryOrDuressCode(
  inputCode: string,
  hashes: {
    primaryHash: string
    duressHash?: string | null
  },
): { matched: DuressMatchOutcome } {
  const normalized = String(inputCode ?? '').trim()
  if (!normalized)
    return { matched: 'none' }

  // Always compute both scrypt checks to prevent timing side-channels.
  const isPrimary = constantTimeVerifyHash(normalized, hashes.primaryHash)
  const isDuress = constantTimeVerifyHash(normalized, hashes.duressHash)

  if (isPrimary)
    return { matched: 'primary' }
  if (isDuress)
    return { matched: 'duress' }
  return { matched: 'none' }
}
