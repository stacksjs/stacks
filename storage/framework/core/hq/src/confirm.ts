import { randomBytes } from 'node:crypto'
import process from 'node:process'

/**
 * The short code a person reads off their terminal and types into the approve
 * page before a connect is approved.
 *
 * Keyed with HMAC-SHA256 under a server secret (`secret` argument,
 * `HQ_CONNECT_SECRET` / `APP_KEY`, or a per-process 256-bit random fallback)
 * so an attacker who only sees `connectCode` inside an approve link CANNOT
 * derive `confirmCode` offline.
 */

// No 0/O and no 1/I/L: the code is read off one screen and typed into another.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const LENGTH = 6

const encoder = new TextEncoder()
const PROCESS_FALLBACK_SECRET = randomBytes(32).toString('hex')
let warnedEphemeralSecret = false

function resolveConfirmSecret(explicit?: string): string {
  if (explicit && explicit.length > 0)
    return explicit

  const envSecret = process.env.HQ_CONNECT_SECRET?.trim() || process.env.APP_KEY?.trim()
  if (envSecret)
    return envSecret

  const appEnv = (process.env.APP_ENV ?? process.env.NODE_ENV ?? '').toLowerCase()

  if (!warnedEphemeralSecret && (appEnv === 'production' || appEnv === 'prod')) {
    warnedEphemeralSecret = true
    console.warn('[hq] Neither HQ_CONNECT_SECRET nor APP_KEY is set in production; confirmation codes use an ephemeral per-process secret and will not verify across workers.')
  }

  return PROCESS_FALLBACK_SECRET
}

/** The confirmation code of a connect code, as `ABC-DEF`, keyed by HMAC-SHA256. */
export async function confirmationCode(connectCode: string, secret?: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(resolveConfirmSecret(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const digest = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, encoder.encode(`hq-connect-confirm:${connectCode}`)),
  )
  let text = ''
  for (let i = 0; i < LENGTH; i++)
    text += ALPHABET[digest[i]! % ALPHABET.length]
  return `${text.slice(0, 3)}-${text.slice(3)}`
}

/** What a person typed, reduced to what is compared: case, spaces and the dash do not matter. */
function normalized(value: unknown): string {
  return typeof value === 'string' ? value.toUpperCase().replace(/[^A-Z0-9]/g, '') : ''
}

/**
 * Whether what a person typed is the confirmation code of this connect code.
 * Compared in constant time.
 */
export async function confirmationMatches(connectCode: string, typed: unknown, secret?: string): Promise<boolean> {
  const expected = normalized(await confirmationCode(connectCode, secret))
  const given = normalized(typed)
  if (given.length !== expected.length)
    return false

  let diff = 0
  for (let i = 0; i < expected.length; i++)
    diff |= expected.charCodeAt(i) ^ given.charCodeAt(i)
  return diff === 0
}
