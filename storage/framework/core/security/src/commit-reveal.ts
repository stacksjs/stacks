import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

export interface CommitmentEnvelope {
  commitmentHex: string
  saltHex: string
  committedAt: string
}

export function createCommitment(payload: string | Record<string, unknown>, customSaltHex?: string, nowMs = Date.now()): CommitmentEnvelope {
  const canonical = typeof payload === 'string' ? payload : JSON.stringify(payload)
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
  const canonical = typeof revealedPayload === 'string' ? revealedPayload : JSON.stringify(revealedPayload)
  const recomputed = createHash('sha256')
    .update(`${saltHex}:${canonical}`, 'utf8')
    .digest('hex')

  const a = Buffer.from(expectedCommitmentHex.trim().toLowerCase(), 'utf8')
  const b = Buffer.from(recomputed, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}
