import type { SqliteKvStore } from './sqlite-store'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'

/**
 * Durable tenant-scoped API key store with SHA-256 secret hashing,
 * fine-grained scopes, expiry, and zero-downtime dual-key rotation.
 */

export interface StoredScopedApiKey {
  id: string
  tenantId: string
  name: string
  prefix: string
  secretHash: string
  previousSecretHash?: string | null
  previousSecretGraceUntil?: string | null
  scopes: string[]
  createdAt: string
  expiresAt: string | null
  revokedAt: string | null
  lastUsedAt: string | null
}

export interface IssuedScopedApiKey {
  record: StoredScopedApiKey
  plaintextKey: string
}

export type ScopedApiKeyFailureReason =
  | 'malformed'
  | 'not_found'
  | 'revoked'
  | 'expired'
  | 'invalid_secret'
  | 'missing_scope'

export type VerifiedScopedApiKey =
  | { valid: true, record: StoredScopedApiKey, usedPreviousKey: boolean, reason?: undefined }
  | { valid: false, reason: 'missing_scope', record: StoredScopedApiKey, usedPreviousKey?: undefined }
  | { valid: false, reason: Exclude<ScopedApiKeyFailureReason, 'missing_scope'>, record?: undefined, usedPreviousKey?: undefined }

export interface IssueScopedApiKeyInput {
  tenantId: string | number
  name: string
  scopes: readonly string[]
  expiresInDays?: number | null
  nowMs?: number
}

export interface ScopedApiKeyStore {
  issue: (input: IssueScopedApiKeyInput) => IssuedScopedApiKey
  rotate: (tenantId: string | number, keyId: string, options?: { graceSeconds?: number, nowMs?: number }) => IssuedScopedApiKey | null
  revoke: (tenantId: string | number, keyId: string, nowMs?: number) => boolean
  list: (tenantId: string | number) => StoredScopedApiKey[]
  verify: (rawKey: string, options?: { requiredScope?: string, nowMs?: number }) => VerifiedScopedApiKey
}

function hashSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex')
}

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0)
    return false

  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
}

export function createScopedApiKeyStore(
  kv: SqliteKvStore,
  options: { namespace?: string, keyPrefix?: string, maxKeysPerTenant?: number } = {},
): ScopedApiKeyStore {
  const namespace = options.namespace ?? 'scoped_api_keys'
  const indexNs = `${namespace}__prefix_index`
  const keyPrefix = (options.keyPrefix ?? 'stk').replace(/[^a-z0-9_]/gi, '').toLowerCase() || 'stk'
  const maxKeysPerTenant = Math.max(1, Math.floor(options.maxKeysPerTenant ?? 50))

  function tenantKey(tenantId: string | number): string {
    return String(tenantId)
  }

  function mintMaterial(): { prefix: string, plaintextKey: string, secretHash: string } {
    const idToken = randomBytes(6).toString('hex')
    const secret = randomBytes(24).toString('base64url')
    const prefix = `${keyPrefix}_${idToken}`
    const plaintextKey = `${prefix}.${secret}`
    return { prefix, plaintextKey, secretHash: hashSecret(plaintextKey) }
  }

  return {
    issue(input): IssuedScopedApiKey {
      const nowMs = input.nowMs ?? Date.now()
      const tKey = tenantKey(input.tenantId)
      const scopes = [...new Set(input.scopes.map(s => s.trim()).filter(Boolean))]
      if (scopes.length === 0) {
        throw new RangeError('Scoped API key requires at least one scope')
      }

      const expiresAt = input.expiresInDays && Number.isFinite(input.expiresInDays) && input.expiresInDays > 0
        ? new Date(nowMs + input.expiresInDays * 86_400_000).toISOString()
        : null
      const material = mintMaterial()
      const record: StoredScopedApiKey = {
        id: randomUUID(),
        tenantId: tKey,
        name: input.name.trim() || 'API Key',
        prefix: material.prefix,
        secretHash: material.secretHash,
        previousSecretHash: null,
        previousSecretGraceUntil: null,
        scopes,
        createdAt: new Date(nowMs).toISOString(),
        expiresAt,
        revokedAt: null,
        lastUsedAt: null,
      }

      kv.transaction(() => {
        const list = kv.get<StoredScopedApiKey[]>(namespace, tKey, nowMs) ?? []
        const activeCount = list.filter(k => !k.revokedAt && (!k.expiresAt || Date.parse(k.expiresAt) > nowMs)).length
        if (activeCount >= maxKeysPerTenant) {
          throw new RangeError(`Tenant ${tKey} reached max active scoped API keys (${maxKeysPerTenant})`)
        }

        kv.set(namespace, tKey, [...list, record], null, nowMs)
        kv.set(indexNs, record.prefix, { tenantId: tKey, keyId: record.id }, null, nowMs)
      })

      return { record, plaintextKey: material.plaintextKey }
    },

    rotate(tenantId, keyId, rotateOpts = {}): IssuedScopedApiKey | null {
      const nowMs = rotateOpts.nowMs ?? Date.now()
      const graceSeconds = Math.max(0, Math.min(7 * 86_400, Math.floor(rotateOpts.graceSeconds ?? 3600)))
      const tKey = tenantKey(tenantId)
      return kv.transaction(() => {
        const list = kv.get<StoredScopedApiKey[]>(namespace, tKey, nowMs) ?? []
        const idx = list.findIndex(k => k.id === keyId && !k.revokedAt)
        if (idx === -1)
          return null

        const existing = list[idx]!
        const secret = randomBytes(24).toString('base64url')
        const plaintextKey = `${existing.prefix}.${secret}`
        const updated: StoredScopedApiKey = {
          ...existing,
          previousSecretHash: graceSeconds > 0 ? existing.secretHash : null,
          previousSecretGraceUntil: graceSeconds > 0 ? new Date(nowMs + graceSeconds * 1000).toISOString() : null,
          secretHash: hashSecret(plaintextKey),
        }
        const next = [...list]
        next[idx] = updated
        kv.set(namespace, tKey, next, null, nowMs)
        return { record: updated, plaintextKey }
      })
    },

    revoke(tenantId, keyId, nowMs: number = Date.now()): boolean {
      const tKey = tenantKey(tenantId)
      return kv.transaction(() => {
        const list = kv.get<StoredScopedApiKey[]>(namespace, tKey, nowMs) ?? []
        const idx = list.findIndex(k => k.id === keyId)
        if (idx === -1)
          return false

        const target = list[idx]!
        if (target.revokedAt)
          return false

        const next = [...list]
        next[idx] = {
          ...target,
          revokedAt: new Date(nowMs).toISOString(),
          previousSecretHash: null,
          previousSecretGraceUntil: null,
        }
        kv.set(namespace, tKey, next, null, nowMs)
        return true
      })
    },

    list(tenantId): StoredScopedApiKey[] {
      return kv.get<StoredScopedApiKey[]>(namespace, tenantKey(tenantId)) ?? []
    },

    verify(rawKey, verifyOpts = {}): VerifiedScopedApiKey {
      const nowMs = verifyOpts.nowMs ?? Date.now()
      const trimmed = typeof rawKey === 'string' ? rawKey.trim() : ''
      const dot = trimmed.indexOf('.')
      if (dot <= 0 || dot === trimmed.length - 1) {
        return { valid: false, reason: 'malformed' }
      }

      const prefix = trimmed.slice(0, dot)
      const indexEntry = kv.get<{ tenantId: string, keyId: string }>(indexNs, prefix, nowMs)
      if (!indexEntry) {
        return { valid: false, reason: 'not_found' }
      }

      const list = kv.get<StoredScopedApiKey[]>(namespace, indexEntry.tenantId, nowMs) ?? []
      const record = list.find(k => k.id === indexEntry.keyId)
      if (!record) {
        return { valid: false, reason: 'not_found' }
      }

      if (record.revokedAt) {
        return { valid: false, reason: 'revoked' }
      }

      if (record.expiresAt) {
        const expMs = Date.parse(record.expiresAt)
        if (!Number.isFinite(expMs) || expMs <= nowMs) {
          return { valid: false, reason: 'expired' }
        }
      }

      const presentedHash = hashSecret(trimmed)
      const matchedPrimary = safeEqualHex(presentedHash, record.secretHash)
      let matchedPrevious = false

      if (!matchedPrimary && record.previousSecretHash && record.previousSecretGraceUntil) {
        const graceMs = Date.parse(record.previousSecretGraceUntil)

        if (Number.isFinite(graceMs) && graceMs > nowMs && safeEqualHex(presentedHash, record.previousSecretHash)) {
          matchedPrevious = true
        }
      }

      if (!matchedPrimary && !matchedPrevious) {
        return { valid: false, reason: 'invalid_secret' }
      }

      if (verifyOpts.requiredScope && !record.scopes.includes('*') && !record.scopes.includes(verifyOpts.requiredScope)) {
        return { valid: false, reason: 'missing_scope', record }
      }

      return { valid: true, record, usedPreviousKey: matchedPrevious }
    },
  }
}
