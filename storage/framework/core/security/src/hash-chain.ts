import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

export interface EvidenceArtifact {
  path: string
  sha256: string
  byteLength: number
  contentType?: string
}

export interface ChainedRecord<T = Record<string, unknown>> {
  prevHash: string
  hash: string
  createdAt: string
  payload: T
}

export interface EvidenceManifest<T = Record<string, unknown>> {
  version: 1
  createdAt: string
  prevHash: string
  metadata: T
  artifacts: EvidenceArtifact[]
  manifestSha256: string
  signatureHmacSha256?: string
}

export const GENESIS_CHAIN_HASH: string = '0'.repeat(64)

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value))
    return value.map(sortKeysDeep)

  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort())
      out[key] = sortKeysDeep((value as Record<string, unknown>)[key])
    return out
  }

  return value
}

/** Deterministic JSON serialization with recursively sorted object keys. */
export function canonicalSecurityJson(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value))
}

/** Compute SHA-256 hex digest of a string or byte buffer. */
export function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

/** Compute the next SHA-256 link in an append-only tamper-evident hash chain. */
export function computeChainHash(prevHash: string, payload: unknown, createdAt: string): string {
  const normalizedPrev = prevHash || GENESIS_CHAIN_HASH
  return sha256Hex(`${normalizedPrev}\n${createdAt}\n${canonicalSecurityJson(payload)}`)
}

/** Build a tamper-evident chained record linked to `prevHash`. */
export function createChainedRecord<T>(payload: T, prevHash: string = GENESIS_CHAIN_HASH, now: Date = new Date()): ChainedRecord<T> {
  const createdAt = now.toISOString()
  const normalizedPrev = prevHash || GENESIS_CHAIN_HASH
  return {
    prevHash: normalizedPrev,
    hash: computeChainHash(normalizedPrev, payload, createdAt),
    createdAt,
    payload,
  }
}

/**
 * Verify an ordered list of chained records from oldest to newest.
 * Detects payload tampering, reordering, or missing intermediate links.
 */
export function verifyChainedRecords<T>(
  records: readonly ChainedRecord<T>[],
  expectedInitialPrevHash?: string,
): { valid: boolean, brokenAtIndex?: number } {
  for (let i = 0; i < records.length; i++) {
    const entry = records[i]!
    const expectedPrev = i === 0
      ? (expectedInitialPrevHash ?? entry.prevHash)
      : records[i - 1]!.hash
    if (entry.prevHash !== expectedPrev)
      return { valid: false, brokenAtIndex: i }

    const expectedHash = computeChainHash(entry.prevHash, entry.payload, entry.createdAt)
    if (entry.hash !== expectedHash)
      return { valid: false, brokenAtIndex: i }
  }
  return { valid: true }
}

/**
 * Build a tamper-evident evidence manifest bundling artifact digests and
 * structured metadata, with an optional HMAC-SHA256 signature.
 */
export function buildEvidenceManifest<T>(
  artifacts: readonly EvidenceArtifact[],
  metadata: T,
  options: { prevHash?: string, signingSecret?: string, now?: Date } = {},
): EvidenceManifest<T> {
  const createdAt = (options.now ?? new Date()).toISOString()
  const prevHash = options.prevHash || GENESIS_CHAIN_HASH
  const sortedArtifacts = [...artifacts]
    .map(item => ({
      path: String(item.path),
      sha256: String(item.sha256).toLowerCase(),
      byteLength: Number(item.byteLength),
      ...(item.contentType ? { contentType: String(item.contentType) } : {}),
    }))
    .sort((a, b) => a.path.localeCompare(b.path))

  const body = {
    version: 1 as const,
    createdAt,
    prevHash,
    metadata,
    artifacts: sortedArtifacts,
  }
  const manifestSha256 = sha256Hex(canonicalSecurityJson(body))
  const signatureHmacSha256 = options.signingSecret
    ? createHmac('sha256', options.signingSecret).update(manifestSha256, 'utf8').digest('hex')
    : undefined

  return {
    ...body,
    manifestSha256,
    ...(signatureHmacSha256 ? { signatureHmacSha256 } : {}),
  }
}

/** Verify an evidence manifest's digest and optional HMAC-SHA256 signature. */
export function verifyEvidenceManifest<T>(
  manifest: EvidenceManifest<T>,
  signingSecret?: string,
): boolean {
  const body = {
    version: manifest.version,
    createdAt: manifest.createdAt,
    prevHash: manifest.prevHash,
    metadata: manifest.metadata,
    artifacts: manifest.artifacts,
  }
  const expectedDigest = sha256Hex(canonicalSecurityJson(body))
  if (manifest.manifestSha256 !== expectedDigest)
    return false

  if (signingSecret !== undefined) {
    if (!manifest.signatureHmacSha256)
      return false

    const expectedSig = createHmac('sha256', signingSecret).update(manifest.manifestSha256, 'utf8').digest('hex')
    const a = Buffer.from(manifest.signatureHmacSha256, 'utf8')
    const b = Buffer.from(expectedSig, 'utf8')
    if (a.length !== b.length || !timingSafeEqual(a, b))
      return false
  }

  return true
}
