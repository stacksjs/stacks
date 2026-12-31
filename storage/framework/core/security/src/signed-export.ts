import { Buffer } from 'node:buffer'
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'

/**
 * Tamper-Evident Ed25519 + SHA-256 Export Envelope for CSV / JSON Regulatory Archives.
 *
 * Wraps any string/JSON/CSV report with a content SHA-256 digest and Ed25519
 * signature so regulators, food-recall auditors, and insurers can verify authenticity offline.
 */

export interface SignedExportEnvelope {
  version: 1
  exportKind: string
  filename: string
  contentType: string
  generatedAt: string
  keyId: string
  contentSha256: string
  content: string
  signatureBase64Url: string
}

function envelopeMessage(env: Omit<SignedExportEnvelope, 'signatureBase64Url' | 'content'>): Buffer {
  return Buffer.from(JSON.stringify({
    version: env.version,
    exportKind: env.exportKind,
    filename: env.filename,
    contentType: env.contentType,
    generatedAt: env.generatedAt,
    keyId: env.keyId,
    contentSha256: env.contentSha256,
  }), 'utf8')
}

export function createSignedExportEnvelope(input: {
  exportKind: string
  filename: string
  contentType: string
  content: string
  keyId: string
  privateKeyPem: string
  generatedAt?: string
}): SignedExportEnvelope {

  const contentSha256 = createHash('sha256').update(input.content, 'utf8').digest('hex')
  const meta = {
    version: 1 as const,
    exportKind: input.exportKind.trim().slice(0, 64),
    filename: input.filename.trim().slice(0, 120),
    contentType: input.contentType.trim().slice(0, 80),
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    keyId: input.keyId.trim().slice(0, 64),
    contentSha256,
  }
  const signatureBase64Url = sign(null, envelopeMessage(meta), createPrivateKey(input.privateKeyPem)).toString('base64url')
  return { ...meta, content: input.content, signatureBase64Url }
}

export function verifySignedExportEnvelope(
  envelope: SignedExportEnvelope,
  publicKeyPem: string,
): { valid: boolean, reason?: string } {
  const actualHash = createHash('sha256').update(envelope.content, 'utf8').digest('hex')
  if (actualHash !== envelope.contentSha256)
    return { valid: false, reason: 'content_sha256_mismatch' }

  try {
    const ok = verify(
      null,
      envelopeMessage(envelope),
      createPublicKey(publicKeyPem),
      Buffer.from(envelope.signatureBase64Url, 'base64url'),
    )
    return ok ? { valid: true } : { valid: false, reason: 'signature_mismatch' }
  }
  catch {
    return { valid: false, reason: 'verification_error' }
  }
}
