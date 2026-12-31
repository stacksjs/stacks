import { Buffer } from 'node:buffer'
import { createHash, randomUUID, sign, timingSafeEqual, verify } from 'node:crypto'

/**
 * Ed25519 Non-Repudiation Action & Delivery Receipts.
 *
 * Binds `receiptId`, `actor`, `action`, `target`, `payloadSha256`, `issuedAt`,
 * and an optional `previousReceiptHash` under an Ed25519 signature so high-impact
 * approvals, contractor completions, and legal holds are independently verifiable.
 */

export interface SignedActionReceipt {
  version: '1.0'
  receiptId: string
  actor: string
  action: string
  target: string
  payloadSha256: string
  issuedAt: string
  previousReceiptHash: string
  signatureHex: string
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i
const ED25519_SIG_HEX_RE = /^[0-9a-f]{128}$/i

function canonicalReceiptBytes(r: Omit<SignedActionReceipt, 'signatureHex'>): Buffer {
  return Buffer.from(
    JSON.stringify([
      'stacks:receipt:v1',
      r.version,
      r.receiptId,
      r.actor,
      r.action,
      r.target,
      r.payloadSha256.toLowerCase(),
      r.issuedAt,
      r.previousReceiptHash,
    ]),
    'utf8',
  )
}

export function createSignedReceipt(input: {
  actor: string
  action: string
  target: string
  payload: string | Uint8Array | Buffer
  privateKeyPem: string
  previousReceiptHash?: string
  receiptId?: string
  issuedAt?: string
}): SignedActionReceipt {

  const payloadSha256 = createHash('sha256').update(input.payload).digest('hex')
  const base: Omit<SignedActionReceipt, 'signatureHex'> = {
    version: '1.0',
    receiptId: input.receiptId ?? `rcpt_${randomUUID().slice(0, 12)}`,
    actor: input.actor.trim(),
    action: input.action.trim(),
    target: input.target.trim(),
    payloadSha256,
    issuedAt: input.issuedAt ?? new Date().toISOString(),
    previousReceiptHash: input.previousReceiptHash ?? 'GENESIS',
  }
  const signatureHex = sign(null, canonicalReceiptBytes(base), input.privateKeyPem).toString('hex')
  return { ...base, signatureHex }
}

export function verifySignedReceipt(
  receipt: SignedActionReceipt,
  publicKeyPem: string,
  expectedPayload?: string | Uint8Array | Buffer,
): { valid: boolean, reason?: string } {
  if (!receipt || typeof receipt !== 'object') {
    return { valid: false, reason: 'Receipt must be an object' }
  }
  if (receipt.version !== '1.0') {
    return { valid: false, reason: 'Unsupported receipt version' }
  }
  if (typeof receipt.payloadSha256 !== 'string' || !SHA256_HEX_RE.test(receipt.payloadSha256)) {
    return { valid: false, reason: 'Malformed receipt payloadSha256' }
  }
  if (typeof receipt.signatureHex !== 'string' || !ED25519_SIG_HEX_RE.test(receipt.signatureHex)) {
    return { valid: false, reason: 'Malformed receipt Ed25519 signature hex' }
  }
  if (expectedPayload !== undefined) {
    const actualHash = createHash('sha256').update(expectedPayload).digest()
    const committedHash = Buffer.from(receipt.payloadSha256, 'hex')
    if (actualHash.length !== committedHash.length || !timingSafeEqual(actualHash, committedHash)) {
      return { valid: false, reason: 'Payload SHA-256 does not match receipt commitment' }
    }
  }
  try {
    const { signatureHex, ...base } = receipt
    const ok = verify(null, canonicalReceiptBytes(base), publicKeyPem, Buffer.from(signatureHex, 'hex'))
    return ok ? { valid: true } : { valid: false, reason: 'Ed25519 receipt signature invalid' }
  }
  catch {
    return { valid: false, reason: 'Malformed receipt signature or public key' }
  }
}
