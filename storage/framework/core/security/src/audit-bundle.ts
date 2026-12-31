import { createHash, sign, verify } from 'node:crypto'
import { canonicalSecurityJson } from './hash-chain'

/**
 * Signed Multi-Artifact Audit Bundle Packer & Verifier.
 *
 * Bundles heterogeneous compliance artifacts (JSON, CSV, XML) with per-file
 * SHA-256 checksums, a deterministic manifest root hash, and optional
 * detached Ed25519 signatures for regulator, insurer, and police handoff.
 */

export interface AuditBundleArtifact {
  filename: string
  contentType: string
  content: string
}

export interface SignedAuditBundle {
  version: 1
  bundleId: string
  subject: string
  createdAt: string
  manifest: Array<{
    filename: string
    contentType: string
    bytes: number
    sha256: string
  }>
  rootSha256: string
  signatureBase64: string | null
  artifacts: AuditBundleArtifact[]
}

export function createSignedAuditBundle(input: {
  bundleId: string
  subject: string
  artifacts: readonly AuditBundleArtifact[]
  privateKeyPem?: string | null
  now?: Date
}): SignedAuditBundle {

  const now = input.now ?? new Date()
  const manifest = input.artifacts.map((art) => {
    const buf = Buffer.from(art.content, 'utf8')
    return {
      filename: art.filename,
      contentType: art.contentType,
      bytes: buf.byteLength,
      sha256: createHash('sha256').update(buf).digest('hex'),
    }
  })

  const rootPayload = canonicalSecurityJson({
    version: 1,
    bundleId: input.bundleId,
    subject: input.subject,
    createdAt: now.toISOString(),
    manifest,
  })
  const rootSha256 = createHash('sha256').update(rootPayload, 'utf8').digest('hex')

  let signatureBase64: string | null = null

  if (input.privateKeyPem) {
    signatureBase64 = sign(null, Buffer.from(rootSha256, 'utf8'), input.privateKeyPem).toString('base64')
  }

  return {
    version: 1,
    bundleId: input.bundleId,
    subject: input.subject,
    createdAt: now.toISOString(),
    manifest,
    rootSha256,
    signatureBase64,
    artifacts: [...input.artifacts],
  }
}

export function verifySignedAuditBundle(
  bundle: SignedAuditBundle,
  publicKeyPem?: string | null,
): { valid: boolean, reason?: string } {
  if (bundle.manifest.length !== bundle.artifacts.length)
    return { valid: false, reason: 'Artifact count does not match manifest.' }

  for (let i = 0; i < bundle.manifest.length; i++) {
    const entry = bundle.manifest[i]!
    const art = bundle.artifacts[i]!
    if (entry.filename !== art.filename)
      return { valid: false, reason: `Filename mismatch at index ${i}.` }

    const actualSha = createHash('sha256').update(Buffer.from(art.content, 'utf8')).digest('hex')
    if (actualSha !== entry.sha256)
      return { valid: false, reason: `Artifact "${art.filename}" SHA-256 mismatch (tampered).` }
  }

  const expectedRoot = createHash('sha256').update(canonicalSecurityJson({
    version: bundle.version,
    bundleId: bundle.bundleId,
    subject: bundle.subject,
    createdAt: bundle.createdAt,
    manifest: bundle.manifest,
  }), 'utf8').digest('hex')

  if (expectedRoot !== bundle.rootSha256)
    return { valid: false, reason: 'Bundle root SHA-256 mismatch.' }

  if (publicKeyPem) {
    if (!bundle.signatureBase64)
      return { valid: false, reason: 'Missing Ed25519 signature.' }

    const ok = verify(
      null,
      Buffer.from(bundle.rootSha256, 'utf8'),
      publicKeyPem,
      Buffer.from(bundle.signatureBase64, 'base64'),
    )
    if (!ok)
      return { valid: false, reason: 'Invalid Ed25519 bundle signature.' }
  }

  return { valid: true }
}
