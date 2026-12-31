import { createHash, timingSafeEqual } from 'node:crypto'

export interface FimBaseline {
  createdAt: string
  fileCount: number
  files: Record<string, string>
  baselineDigestSha256: string
}

export interface FimVerificationResult {
  intact: boolean
  added: string[]
  modified: string[]
  deleted: string[]
  baselineTampered?: boolean
}

function hashBaselineFiles(files: Record<string, string>): string {
  const sorted: Record<string, string> = {}

  for (const key of Object.keys(files).sort()) {
    sorted[key] = String(files[key] ?? '')
  }

  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex')
}

export function buildFimBaseline(files: Record<string, string | Uint8Array>, nowMs: number = Date.now()): FimBaseline {
  const hashed: Record<string, string> = {}

  for (const key of Object.keys(files).sort()) {
    hashed[key] = createHash('sha256').update(files[key]!).digest('hex')
  }

  const baselineDigestSha256 = hashBaselineFiles(hashed)
  return {
    createdAt: new Date(nowMs).toISOString(),
    fileCount: Object.keys(hashed).length,
    files: hashed,
    baselineDigestSha256,
  }
}

export function verifyFimBaseline(baseline: FimBaseline, currentFiles: Record<string, string | Uint8Array>): FimVerificationResult {
  if (!baseline || typeof baseline !== 'object' || !baseline.files || typeof baseline.files !== 'object' || Array.isArray(baseline.files)) {
    return { intact: false, added: [], modified: [], deleted: [], baselineTampered: true }
  }

  const expectedDigest = hashBaselineFiles(baseline.files)
  const storedDigest = String(baseline.baselineDigestSha256 ?? '')
  const digestValid = /^[0-9a-f]{64}$/i.test(storedDigest)
    && timingSafeEqual(Buffer.from(expectedDigest, 'hex'), Buffer.from(storedDigest.toLowerCase(), 'hex'))

  if (!digestValid) {
    return { intact: false, added: [], modified: [], deleted: [], baselineTampered: true }
  }

  const added: string[] = []
  const modified: string[] = []
  const deleted: string[] = []

  for (const key of Object.keys(currentFiles).sort()) {
    const hash = createHash('sha256').update(currentFiles[key]!).digest('hex')

    if (!Object.prototype.hasOwnProperty.call(baseline.files, key)) {
      added.push(key)
    }
    else if (baseline.files[key] !== hash) {
      modified.push(key)
    }
  }

  for (const key of Object.keys(baseline.files).sort()) {
    if (!Object.prototype.hasOwnProperty.call(currentFiles, key)) {
      deleted.push(key)
    }
  }

  return {
    intact: added.length === 0 && modified.length === 0 && deleted.length === 0,
    added,
    modified,
    deleted,
  }
}
