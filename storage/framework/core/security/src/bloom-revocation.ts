import { createHash } from 'node:crypto'

export interface BloomRevocationFilter {
  readonly bitCount: number
  readonly hashCount: number
  add: (item: string) => void
  mightContain: (item: string) => boolean
  serializeBase64: () => string
  estimatedItemCount: () => number
}

function hashIndices(item: string, bitCount: number, hashCount: number): number[] {
  const digest = createHash('sha256').update(item, 'utf8').digest()
  const h1 = digest.readUInt32BE(0)
  const h2 = digest.readUInt32BE(4) || 0x9e3779b9
  const indices: number[] = []
  for (let i = 0; i < hashCount; i++) {
    const combined = (h1 + Math.imul(i, h2)) >>> 0
    indices.push(combined % bitCount)
  }
  return indices
}

export function createBloomRevocationFilter(options: {
  bitCount?: number
  hashCount?: number
  initialBase64?: string
} = {}): BloomRevocationFilter {
  const rawBits = Number.isFinite(options.bitCount) ? Number(options.bitCount) : 2048
  const rawHashes = Number.isFinite(options.hashCount) ? Number(options.hashCount) : 4
  const bitCount = Math.min(1_048_576, Math.max(64, Math.ceil(rawBits / 8) * 8))
  const hashCount = Math.max(2, Math.min(8, Math.floor(rawHashes)))
  const byteLen = bitCount / 8
  const bits = new Uint8Array(byteLen)
  let added = 0

  if (options.initialBase64) {
    const raw = Buffer.from(options.initialBase64, 'base64')
    bits.set(raw.subarray(0, byteLen))
  }

  function add(item: string): void {
    for (const idx of hashIndices(item.trim(), bitCount, hashCount)) {
      bits[idx >> 3]! |= 1 << (idx & 7)
    }
    added += 1
  }

  function mightContain(item: string): boolean {
    for (const idx of hashIndices(item.trim(), bitCount, hashCount)) {
      if ((bits[idx >> 3]! & (1 << (idx & 7))) === 0) return false
    }
    return true
  }

  return {
    bitCount,
    hashCount,
    add,
    mightContain,
    serializeBase64: () => Buffer.from(bits).toString('base64'),
    estimatedItemCount: () => added,
  }
}
