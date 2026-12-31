import { Buffer } from 'node:buffer'
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto'
import { canonicalSecurityJson } from './hash-chain'

/**
 * Detached Ed25519 signed envelopes with expiry, audience binding, and nonce
 * replay protection.
 *
 * Suitable for high-integrity cyber-physical payloads: autonomous drone/rover
 * missions, ISOXML/agronomic prescription bundles, OTA firmware manifests,
 * offline edge-hub snapshots, and signed compliance exports.
 */

export interface SignedEnvelope<TPayload = unknown> {
  version: 1
  algorithm: 'ed25519'
  keyId: string
  audience: string
  subject: string
  issuedAt: string
  expiresAt: string
  nonce: string
  payload: TPayload
  signatureBase64Url: string
}

export interface Ed25519KeyPairPem {
  publicKeyPem: string
  privateKeyPem: string
}

export interface NonceReplayStore {
  /** Return true if nonce is fresh and was recorded; false if already seen (replay). */
  consume: (nonce: string, expiresAtMs: number, nowMs?: number) => boolean | Promise<boolean>
}

export class MemoryNonceReplayStore implements NonceReplayStore {
  private readonly seen = new Map<string, number>()

  constructor(private readonly maxEntries = 10_000) {}

  consume(nonce: string, expiresAtMs: number, nowMs: number = Date.now()): boolean {
    for (const [key, exp] of this.seen.entries()) {
      if (exp <= nowMs)
        this.seen.delete(key)
    }
    if (this.seen.has(nonce))
      return false
    if (this.seen.size >= this.maxEntries) {
      const oldest = this.seen.keys().next().value
      if (oldest !== undefined)
        this.seen.delete(oldest)
    }
    this.seen.set(nonce, expiresAtMs)
    return true
  }
}

export interface SignEnvelopeOptions {
  keyId: string
  audience: string
  subject: string
  ttlSeconds?: number
  now?: Date
  nonce?: string
}

export interface VerifyEnvelopeOptions {
  expectedAudience?: string
  expectedSubject?: string
  expectedKeyId?: string
  now?: Date
  clockSkewSeconds?: number
  nonceStore?: NonceReplayStore
}

export type VerifyEnvelopeResult<TPayload = unknown> =
  | { valid: true, payload: TPayload, reason?: undefined }
  | { valid: false, reason: string, payload?: undefined }

export function generateEd25519KeyPair(): Ed25519KeyPairPem {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  }
}

function envelopeSigningBytes(envelope: Omit<SignedEnvelope<unknown>, 'signatureBase64Url'>): Buffer {
  return Buffer.from(canonicalSecurityJson({
    version: envelope.version,
    algorithm: envelope.algorithm,
    keyId: envelope.keyId,
    audience: envelope.audience,
    subject: envelope.subject,
    issuedAt: envelope.issuedAt,
    expiresAt: envelope.expiresAt,
    nonce: envelope.nonce,
    payload: envelope.payload,
  }), 'utf8')
}

export function signEnvelope<TPayload>(
  payload: TPayload,
  privateKeyPem: string,
  options: SignEnvelopeOptions,
): SignedEnvelope<TPayload> {
  const now = options.now ?? new Date()
  const ttlSeconds = Math.max(1, Math.floor(options.ttlSeconds ?? 900))
  const body: Omit<SignedEnvelope<TPayload>, 'signatureBase64Url'> = {
    version: 1,
    algorithm: 'ed25519',
    keyId: options.keyId,
    audience: options.audience,
    subject: options.subject,
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttlSeconds * 1000).toISOString(),
    nonce: options.nonce ?? randomBytes(16).toString('hex'),
    payload,
  }
  const key = createPrivateKey(privateKeyPem)
  const sig = sign(null, envelopeSigningBytes(body), key)
  return {
    ...body,
    signatureBase64Url: sig.toString('base64url'),
  }
}

export async function verifyEnvelope<TPayload>(
  envelope: SignedEnvelope<TPayload>,
  publicKeyPem: string,
  options: VerifyEnvelopeOptions = {},
): Promise<VerifyEnvelopeResult<TPayload>> {
  if (!envelope || envelope.version !== 1 || envelope.algorithm !== 'ed25519')
    return { valid: false, reason: 'Unsupported envelope format or algorithm.' }

  if (!envelope.nonce || envelope.nonce.length < 16)
    return { valid: false, reason: 'Envelope nonce is missing or too short.' }

  if (options.expectedAudience && envelope.audience !== options.expectedAudience)
    return { valid: false, reason: 'Envelope audience mismatch.' }

  if (options.expectedSubject && envelope.subject !== options.expectedSubject)
    return { valid: false, reason: 'Envelope subject mismatch.' }

  if (options.expectedKeyId && envelope.keyId !== options.expectedKeyId)
    return { valid: false, reason: 'Envelope keyId mismatch.' }

  const nowMs = (options.now ?? new Date()).getTime()
  const skewMs = Math.max(0, (options.clockSkewSeconds ?? 30) * 1000)
  const issuedMs = new Date(envelope.issuedAt).getTime()
  const expiresMs = new Date(envelope.expiresAt).getTime()

  if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs) || expiresMs <= issuedMs)
    return { valid: false, reason: 'Invalid envelope timestamps.' }

  if (issuedMs > nowMs + skewMs)
    return { valid: false, reason: 'Envelope issuedAt is in the future.' }

  if (nowMs > expiresMs + skewMs)
    return { valid: false, reason: 'Envelope has expired.' }

  let sigBytes: Buffer

  try {
    sigBytes = Buffer.from(envelope.signatureBase64Url, 'base64url')
  }
  catch {
    return { valid: false, reason: 'Malformed signature encoding.' }
  }

  let ok = false

  try {
    const key = createPublicKey(publicKeyPem)
    ok = verify(null, envelopeSigningBytes(envelope), key, sigBytes)
  }
  catch {
    return { valid: false, reason: 'Invalid public key or signature.' }
  }

  if (!ok)
    return { valid: false, reason: 'Cryptographic signature verification failed.' }

  if (options.nonceStore) {
    const fresh = await options.nonceStore.consume(envelope.nonce, expiresMs, nowMs)
    if (!fresh)
      return { valid: false, reason: 'Envelope nonce replay detected.' }
  }

  return { valid: true, payload: envelope.payload }
}
