import type { SqliteKvStore } from './sqlite-store'

/**
 * Crash-safe anti-replay nonce store backed by `SqliteKvStore`.
 *
 * Ensures single-use cryptographic nonces (Ed25519 mission bundles, signed
 * webhooks, capability tokens) cannot be replayed across process restarts
 * or rolling deploys while expiring automatically after `expiresAtMs`.
 */

export interface PersistentNonceStore {
  consume: (nonce: string, expiresAtMs: number, nowMs?: number) => boolean
  has: (nonce: string, nowMs?: number) => boolean
  purge: (nowMs?: number) => number
}

export function createPersistentNonceStore(
  kv: SqliteKvStore,
  namespace = 'replay_nonces',
): PersistentNonceStore {
  return {
    consume(nonce: string, expiresAtMs: number, nowMs = Date.now()): boolean {
      const clean = nonce.trim()
      if (!clean || expiresAtMs <= nowMs)
        return false

      const existing = kv.get<{ exp: number }>(namespace, clean, nowMs)
      if (existing && existing.exp > nowMs)
        return false

      const ttlSeconds = Math.max(1, Math.ceil((expiresAtMs - nowMs) / 1000))
      kv.set(namespace, clean, { exp: expiresAtMs }, ttlSeconds, nowMs)
      return true
    },

    has(nonce: string, nowMs = Date.now()): boolean {
      const clean = nonce.trim()
      if (!clean)
        return false
      const existing = kv.get<{ exp: number }>(namespace, clean, nowMs)
      return Boolean(existing && existing.exp > nowMs)
    },

    purge(nowMs = Date.now()): number {
      return kv.purgeExpired(nowMs)
    },
  }
}
