import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

export interface CommitmentEnvelope {
  commitmentHex: string
  saltHex: string
  committedAt: string
}

function canonicalize(value: unknown, depth = 0): unknown {
  if (depth > 32 || value === null || typeof value !== 'object')
    return value
  if (Array.isArray(value))
    return value.map(v => canonicalize(v, depth + 1))

  const sorted: Record<string, unknown> = {}
  for (const k of Object.keys(value as Record<string, unknown>).sort())
    sorted[k] = canonicalize((value as Record<string, unknown>)[k], depth + 1)
  return sorted
}

function serializePayload(payload: string | Record<string, unknown>): string {
  return typeof payload === 'string' ? payload : JSON.stringify(canonicalize(payload))
}

export function createCommitment(payload: string | Record<string, unknown>, customSaltHex?: string, nowMs: number = Date.now()): CommitmentEnvelope {
  const canonical = serializePayload(payload)
  const saltHex = customSaltHex ?? randomBytes(16).toString('hex')
  const commitmentHex = createHash('sha256')
    .update(`${saltHex}:${canonical}`, 'utf8')
    .digest('hex')

  return {
    commitmentHex,
    saltHex,
    committedAt: new Date(nowMs).toISOString(),
  }
}

export function verifyCommitmentReveal(
  expectedCommitmentHex: string,
  saltHex: string,
  revealedPayload: string | Record<string, unknown>,
): boolean {
  const canonical = serializePayload(revealedPayload)
  const recomputed = createHash('sha256')
    .update(`${saltHex}:${canonical}`, 'utf8')
    .digest('hex')

  const a = Buffer.from(expectedCommitmentHex.trim().toLowerCase(), 'utf8')
  const b = Buffer.from(recomputed, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}
