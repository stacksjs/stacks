import { Buffer } from 'node:buffer'
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import process from 'node:process'

/**
 * Centralized fail-closed application key-material derivation and private-key
 * sealing at rest (`APP_KEY` -> HKDF-SHA256).
 *
 * Production (`APP_ENV=production|prod` or `NODE_ENV=production|prod`) fails
 * closed if `APP_KEY` is missing or shorter than 32 characters. Development
 * and test runtimes fall back to an ephemeral per-process CSPRNG root secret
 * so no hardcoded literal key ever exists in source code.
 */

const PEM_WRAP_PREFIX = 'enc:pem:v1:'
const GCM_IV_LEN = 12
const GCM_TAG_LEN = 16

let ephemeralDevRoot: Buffer | null = null

export function isProductionEnv(env: Record<string, string | undefined> = process.env): boolean {
  const appEnv = String(env.APP_ENV ?? '').trim().toLowerCase()
  const nodeEnv = String(env.NODE_ENV ?? '').trim().toLowerCase()
  return appEnv === 'production' || appEnv === 'prod' || nodeEnv === 'production' || nodeEnv === 'prod'
}

export function requireAppKeyMaterial(
  purpose: string,
  options: { salt?: string, keyLength?: number, appKey?: string, env?: Record<string, string | undefined> } = {},
): Buffer {
  const cleanPurpose = String(purpose ?? '').trim()
  if (!cleanPurpose) {
    throw new RangeError('requireAppKeyMaterial requires a non-empty purpose string')
  }

  const requestedLen = options.keyLength === undefined ? 32 : options.keyLength
  if (!Number.isFinite(requestedLen)) {
    throw new RangeError('requireAppKeyMaterial requires a finite keyLength')
  }

  const keyLength = Math.max(16, Math.min(64, Math.floor(requestedLen)))
  const env = options.env ?? process.env
  const raw = String(options.appKey ?? env.APP_KEY ?? '').trim()
  let root: Buffer
  let shouldZeroRoot = false

  if (raw.length >= 32) {
    root = Buffer.from(raw, 'utf8')
    shouldZeroRoot = true
  }
  else if (isProductionEnv(env)) {
    throw new Error(`APP_KEY (>= 32 chars) is required in production for ${cleanPurpose}`)
  }
  else {
    if (!ephemeralDevRoot) {
      ephemeralDevRoot = randomBytes(32)
    }

    root = ephemeralDevRoot
  }

  const salt = Buffer.from(options.salt ?? 'stacks:key-material:v1', 'utf8')

  try {
    return Buffer.from(hkdfSync('sha256', root, salt, Buffer.from(cleanPurpose, 'utf8'), keyLength))
  }
  finally {
    if (shouldZeroRoot)
      root.fill(0)
  }
}

export function sealPrivateKeyPem(
  pem: string,
  aadContext: string,
  options: { purpose?: string, appKey?: string, env?: Record<string, string | undefined> } = {},
): string {
  if (!aadContext) {
    throw new RangeError('sealPrivateKeyPem requires a non-empty aadContext')
  }

  const key = requireAppKeyMaterial(options.purpose ?? 'stacks:private-key-at-rest:v1', options)
  const iv = randomBytes(GCM_IV_LEN)

  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: GCM_TAG_LEN })
    cipher.setAAD(Buffer.from(aadContext, 'utf8'))
    const ct = Buffer.concat([cipher.update(pem, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return `${PEM_WRAP_PREFIX}${iv.toString('hex')}:${tag.toString('hex')}:${ct.toString('base64')}`
  }
  finally {
    key.fill(0)
  }
}

export function openPrivateKeyPem(
  stored: string,
  aadContext: string,
  options: { purpose?: string, appKey?: string, env?: Record<string, string | undefined>, allowPlaintextFallback?: boolean } = {},
): string {
  if (!stored.startsWith(PEM_WRAP_PREFIX)) {
    if (options.allowPlaintextFallback === true && /^-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(stored.trim())) {
      return stored
    }

    throw new Error('Encrypted private key envelope required (unwrapped plaintext key rejected)')
  }

  if (!aadContext) {
    throw new RangeError('openPrivateKeyPem requires a non-empty aadContext')
  }

  const parts = stored.slice(PEM_WRAP_PREFIX.length).split(':')
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted private key envelope')
  }

  const [ivHex, tagHex, ctB64] = parts
  if (!/^[0-9a-f]{24}$/i.test(ivHex!) || !/^[0-9a-f]{32}$/i.test(tagHex!)) {
    throw new Error('Invalid encrypted private key IV or auth tag')
  }

  const key = requireAppKeyMaterial(options.purpose ?? 'stacks:private-key-at-rest:v1', options)

  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex!, 'hex'), { authTagLength: GCM_TAG_LEN })
    decipher.setAAD(Buffer.from(aadContext, 'utf8'))
    decipher.setAuthTag(Buffer.from(tagHex!, 'hex'))
    return Buffer.concat([
      decipher.update(Buffer.from(ctB64!, 'base64')),
      decipher.final(),
    ]).toString('utf8')
  }
  finally {
    key.fill(0)
  }
}
