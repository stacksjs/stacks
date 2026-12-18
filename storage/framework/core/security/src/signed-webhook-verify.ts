import type { PersistentNonceStore } from './replay-nonce-store'
import { Buffer } from 'node:buffer'
import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Inbound Dual-Secret HMAC-SHA256 Webhook Verifier with Timestamp Skew & Replay Guard.
 *
 * Mirrors Stacks outbound webhook signing: validates `v1=<hex>` signatures against
 * both current and previous rotation secrets using constant-time comparison, rejects
 * stale timestamps beyond `maxSkewSeconds`, and optionally consumes `(timestamp, sig)`
 * inside a `PersistentNonceStore` to block replay attacks across restarts.
 */

export interface InboundWebhookVerifyInput {
  rawBody: string
  signatureHeader: string
  timestampHeader: string
  secrets: string[]
  maxSkewSeconds?: number
  nonceStore?: PersistentNonceStore
  nowMs?: number
}

export interface InboundWebhookVerifyResult {
  valid: boolean
  matchedSecretIndex?: number
  reason?: string
}

function safeHexEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ab.length !== bb.length)
    return false
  return timingSafeEqual(ab, bb)
}

export function verifyInboundWebhookSignature(input: InboundWebhookVerifyInput): InboundWebhookVerifyResult {
  const nowMs = input.nowMs ?? Date.now()
  const maxSkewSeconds = Math.max(15, Math.min(900, Math.floor(input.maxSkewSeconds ?? 300)))
  const tsNum = Number(input.timestampHeader.trim())

  if (!Number.isFinite(tsNum) || tsNum <= 0)
    return { valid: false, reason: 'invalid_timestamp' }

  const tsMs = tsNum > 1e12 ? tsNum : tsNum * 1000
  if (Math.abs(nowMs - tsMs) > maxSkewSeconds * 1000)
    return { valid: false, reason: 'timestamp_out_of_window' }

  const candidates = input.signatureHeader
    .split(',')
    .map(part => part.trim())
    .map(part => part.startsWith('v1=') ? part.slice(3).trim() : part)
    .filter(hex => /^[a-f0-9]{64}$/i.test(hex))

  if (candidates.length === 0)
    return { valid: false, reason: 'missing_v1_signature' }

  const signedPayload = `${Math.floor(tsMs / 1000)}.${input.rawBody}`

  for (let i = 0; i < input.secrets.length; i++) {
    const secret = input.secrets[i]
    if (!secret)
      continue
    const expected = createHmac('sha256', secret).update(signedPayload).digest('hex')
    const matched = candidates.find(sig => safeHexEqual(sig.toLowerCase(), expected.toLowerCase()))
    if (matched) {
      if (input.nonceStore) {
        const nonceKey = `wh:${Math.floor(tsMs / 1000)}:${matched.toLowerCase().slice(0, 32)}`
        const fresh = input.nonceStore.consume(nonceKey, nowMs + maxSkewSeconds * 1000, nowMs)
        if (!fresh)
          return { valid: false, reason: 'replayed_webhook' }
      }
      return { valid: true, matchedSecretIndex: i }
    }
  }

  return { valid: false, reason: 'signature_mismatch' }
}
