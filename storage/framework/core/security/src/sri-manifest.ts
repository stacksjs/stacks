import { createHash, timingSafeEqual } from 'node:crypto'

export type SriAlgorithm = 'sha256' | 'sha384' | 'sha512'

export interface SriManifestEntry {
  path: string
  integrity: string
  bytes: number
}

export function computeSriIntegrity(content: string | Uint8Array, algorithm: SriAlgorithm = 'sha384'): string {
  const digest = createHash(algorithm).update(content).digest('base64')
  return `${algorithm}-${digest}`
}

export function verifySriIntegrity(content: string | Uint8Array, expectedIntegrity: string): boolean {
  const match = /^(sha256|sha384|sha512)-([A-Za-z0-9+/=]+)$/.exec(expectedIntegrity.trim())
  if (!match) return false

  const computed = computeSriIntegrity(content, match[1] as SriAlgorithm)
  const a = Buffer.from(computed, 'utf8')
  const b = Buffer.from(expectedIntegrity.trim(), 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

export function buildSriManifest(
  assets: Record<string, string | Uint8Array>,
  algorithm: SriAlgorithm = 'sha384',
): SriManifestEntry[] {
  return Object.keys(assets)
    .sort()
    .map((path) => {
      const data = assets[path]!
      return {
        path,
        integrity: computeSriIntegrity(data, algorithm),
        bytes: Buffer.byteLength(data),
      }
    })
}
