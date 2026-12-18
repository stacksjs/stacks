import { createHash } from 'node:crypto'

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
}

export function buildFimBaseline(files: Record<string, string | Uint8Array>, nowMs: number = Date.now()): FimBaseline {
  const hashed: Record<string, string> = {}
  for (const key of Object.keys(files).sort()) {
    hashed[key] = createHash('sha256').update(files[key]!).digest('hex')
  }
  const baselineDigestSha256 = createHash('sha256').update(JSON.stringify(hashed)).digest('hex')
  return {
    createdAt: new Date(nowMs).toISOString(),
    fileCount: Object.keys(hashed).length,
    files: hashed,
    baselineDigestSha256,
  }
}

export function verifyFimBaseline(baseline: FimBaseline, currentFiles: Record<string, string | Uint8Array>): FimVerificationResult {
  const added: string[] = []
  const modified: string[] = []
  const deleted: string[] = []

  for (const key of Object.keys(currentFiles).sort()) {
    const hash = createHash('sha256').update(currentFiles[key]!).digest('hex')
    if (!(key in baseline.files)) {
      added.push(key)
    }
    else if (baseline.files[key] !== hash) {
      modified.push(key)
    }
  }
  for (const key of Object.keys(baseline.files).sort()) {
    if (!(key in currentFiles)) {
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
