import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

/**
 * Content-Addressable SHA-256 Chunked File Manifest & Integrity Verifier.
 *
 * Splits large uploads (drone orthomosaics, LiDAR clouds, compliance archives)
 * into deterministic fixed-size chunks with individual SHA-256 digests and a
 * root manifest digest for resumable, tamper-evident ingestion.
 */

export interface ChunkManifestEntry {
  index: number
  byteOffset: number
  byteLength: number
  sha256Hex: string
}

export interface ChunkedFileManifest {
  version: '1.0'
  filename: string
  totalBytes: number
  chunkSizeBytes: number
  chunkCount: number
  chunks: ChunkManifestEntry[]
  manifestDigestSha256: string
}

function sha256Hex(data: Uint8Array | Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function computeManifestDigest(
  filename: string,
  totalBytes: number,
  chunkSizeBytes: number,
  chunks: readonly ChunkManifestEntry[],
): string {
  const canonical = JSON.stringify([
    'stacks:chunked-manifest:v1',
    filename,
    totalBytes,
    chunkSizeBytes,
    chunks.map(c => [c.index, c.byteOffset, c.byteLength, c.sha256Hex]),
  ])
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

export function buildChunkedManifest(
  filename: string,
  data: Uint8Array | Buffer,
  chunkSizeBytes: number = 1024 * 1024,
): ChunkedFileManifest {
  const rawSize = typeof chunkSizeBytes === 'number' && Number.isFinite(chunkSizeBytes)
    ? chunkSizeBytes
    : 1024 * 1024
  const safeChunkSize = Math.max(1024, Math.floor(rawSize))
  const buf = Buffer.from(data)
  const chunks: ChunkManifestEntry[] = []

  for (let offset = 0, index = 0; offset < buf.length; offset += safeChunkSize, index += 1) {
    const slice = buf.subarray(offset, Math.min(buf.length, offset + safeChunkSize))
    chunks.push({
      index,
      byteOffset: offset,
      byteLength: slice.length,
      sha256Hex: sha256Hex(slice),
    })
  }

  const manifestDigestSha256 = computeManifestDigest(filename, buf.length, safeChunkSize, chunks)

  return {
    version: '1.0',
    filename,
    totalBytes: buf.length,
    chunkSizeBytes: safeChunkSize,
    chunkCount: chunks.length,
    chunks,
    manifestDigestSha256,
  }
}

export function verifyChunkDigest(chunkData: Uint8Array | Buffer, expectedEntry: ChunkManifestEntry): boolean {
  if (chunkData.byteLength !== expectedEntry.byteLength) return false

  return sha256Hex(chunkData) === expectedEntry.sha256Hex
}

export function verifyChunkedManifest(
  manifest: ChunkedFileManifest,
  chunks: ReadonlyArray<Uint8Array | Buffer>,
): { valid: boolean, failedChunkIndices: number[], reason?: string } {
  if (
    !manifest
    || typeof manifest !== 'object'
    || manifest.version !== '1.0'
    || !Array.isArray(manifest.chunks)
    || manifest.chunkCount !== manifest.chunks.length
    || !Number.isSafeInteger(manifest.chunkSizeBytes)
    || manifest.chunkSizeBytes < 1024
  ) {
    return { valid: false, failedChunkIndices: [], reason: 'Invalid chunked manifest header or version' }
  }
  if (chunks.length !== manifest.chunks.length) {
    return {
      valid: false,
      failedChunkIndices: [],
      reason: `Expected ${manifest.chunks.length} chunks but received ${chunks.length}`,
    }
  }

  const failedChunkIndices: number[] = []
  let totalBytes = 0

  for (let i = 0; i < manifest.chunks.length; i++) {
    const expected = manifest.chunks[i]!
    const actual = chunks[i]!

    if (expected.index !== i || expected.byteOffset !== totalBytes) {
      return {
        valid: false,
        failedChunkIndices: [i],
        reason: `Non-contiguous chunk metadata at index ${i}`,
      }
    }

    totalBytes += actual.byteLength

    if (!verifyChunkDigest(actual, expected)) {
      failedChunkIndices.push(expected.index)
    }
  }

  if (failedChunkIndices.length > 0) {
    return {
      valid: false,
      failedChunkIndices,
      reason: `Chunk digest mismatch at indices [${failedChunkIndices.join(', ')}]`,
    }
  }

  if (totalBytes !== manifest.totalBytes) {
    return {
      valid: false,
      failedChunkIndices: [],
      reason: `Total byte length ${totalBytes} does not match manifest totalBytes ${manifest.totalBytes}`,
    }
  }

  const expectedRoot = computeManifestDigest(manifest.filename, manifest.totalBytes, manifest.chunkSizeBytes, manifest.chunks)

  if (expectedRoot !== manifest.manifestDigestSha256) {
    return {
      valid: false,
      failedChunkIndices: [],
      reason: 'Manifest root SHA-256 digest mismatch',
    }
  }

  return { valid: true, failedChunkIndices: [] }
}
