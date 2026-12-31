/**
 * Encrypted session store wrapper (stacksjs/stacks#1878 Se-4).
 *
 * Background: bun-router ships four session stores (memory, file,
 * redis, database). Every one of them serializes the session payload
 * via `JSON.stringify` and writes the raw string. A filesystem read,
 * Redis snapshot, or database dump leaks every active session's
 * contents verbatim — credentials, auth tokens, user state. The
 * fingerprinting added in #1860 H-6 is an integrity check (proves
 * the session ID matches the IP/UA pair it was issued for), not
 * encryption-at-rest.
 *
 * Fix: opt-in decorator that wraps any `SessionStore<SessionData>`
 * with AES-GCM via the framework's existing `@stacksjs/security`
 * helpers (600k PBKDF2 iterations per #1866 M-9). On `set`/`touch`:
 * serialize → encrypt → store as a single-key envelope. On `get`:
 * decrypt → deserialize. Other methods (destroy / length / clear)
 * pass through unchanged.
 *
 * @example
 * ```ts
 * import { Session } from '@stacksjs/router'
 * import { EncryptedSessionStore } from '@stacksjs/router'
 * import { RedisSessionStore } from '@stacksjs/router/session'
 *
 * // Wrap any underlying store. The session middleware sees a
 * // standard SessionStore<SessionData> interface; encryption is
 * // transparent to consumers.
 * const session = new Session({
 *   store: new EncryptedSessionStore(
 *     new RedisSessionStore(client),
 *     { appKey: process.env.APP_KEY! },
 *   ),
 * })
 * ```
 */

import type { SessionData, SessionStore } from '@stacksjs/bun-router'

type SecurityModule = typeof import('@stacksjs/security')

let securityModuleLoad: Promise<SecurityModule> | undefined

/**
 * Encryption is optional session-store work, not router boot work.
 *
 * Keeping this import behind the first encrypted read/write prevents the
 * normal `@stacksjs/router` barrel from evaluating the security package and
 * its transitive cryptography/config graph in apps that do not use encrypted
 * sessions. The promise is cached so an active store resolves the module once.
 */
function loadSecurityModule(): Promise<SecurityModule> {
  securityModuleLoad ??= import('@stacksjs/security')
  return securityModuleLoad
}

/**
 * Envelope shape persisted to the underlying store. The `_enc`
 * marker means "this entry holds ciphertext, not a plaintext
 * payload" — useful for forward-compat (a future version might
 * add other envelope shapes alongside `_enc`).
 *
 * The `id` field stays plaintext because callers (and the session
 * middleware itself) need to read it to verify the session
 * matches the cookie's SID without paying the decrypt cost.
 */
interface EncryptedEnvelope {
  /** Marker byte indicating this is an encrypted envelope. */
  _enc: true
  /** The session ID (plaintext, used by middleware for SID-match). */
  id?: string
  /** AES-GCM ciphertext of the JSON-stringified payload. */
  data: string
}

export interface EncryptedSessionStoreOptions {
  /**
   * Override the encryption passphrase. Defaults to the global
   * APP_KEY via `@stacksjs/security`. Passed through to the
   * security package's encrypt/decrypt helpers as `customPassphrase`.
   */
  appKey?: string
  /**
   * Explicitly allow reading legacy unencrypted session records that lack
   * the `_enc: true` envelope marker (useful during one-time migration).
   * Defaults to `false`, rejecting unencrypted payloads as `null` to prevent
   * silent confidentiality downgrades.
   */
  allowPlaintextFallback?: boolean
}

/**
 * Wrap a bun-router `SessionStore<SessionData>` so all writes are
 * encrypted on the way in and decrypted on the way out. Drop-in
 * replacement for any of the built-in stores.
 */
export class EncryptedSessionStore implements SessionStore<SessionData> {
  private warnedDecryptFailure = false

  constructor(
    private readonly inner: SessionStore<SessionData>,
    private readonly opts: EncryptedSessionStoreOptions = {},
  ) {}

  /**
   * Encrypt the payload and forward to the underlying store. We
   * persist the envelope under the same SID so the wrapper is
   * symmetric — no separate ciphertext store or index needed.
   */
  async set(sid: string, session: SessionData, ttl?: number): Promise<void> {
    const envelope = await this.wrap(sid, session)
    await this.inner.set(sid, envelope as unknown as SessionData, ttl)
  }

  async touch(sid: string, session: SessionData, ttl?: number): Promise<void> {
    const envelope = await this.wrap(sid, session)
    if (this.inner.touch)
      await this.inner.touch(sid, envelope as unknown as SessionData, ttl)
    else
      await this.inner.set(sid, envelope as unknown as SessionData, ttl)
  }

  /**
   * Read + decrypt. Returns null for missing sessions (matches the
   * inner store's contract) and ALSO returns null for entries that
   * fail to decrypt — corrupted ciphertext is treated as "session
   * doesn't exist" so a broken row from a partial APP_KEY rotation
   * doesn't crash every request. Errors are logged once per call
   * via the underlying security package's decrypt-side handling.
   */
  async get(sid: string): Promise<SessionData | null> {
    const stored = await this.inner.get(sid)
    if (!stored) return null

    return this.unwrap(stored, sid)
  }

  destroy(sid: string): Promise<void> {
    return this.inner.destroy(sid)
  }

  async all(): Promise<Record<string, SessionData>> {
    const wrapped = await this.inner.all?.() ?? {}
    const out: Record<string, SessionData> = {}

    for (const [sid, envelope] of Object.entries(wrapped)) {
      const decrypted = await this.unwrap(envelope, sid)
      if (decrypted) out[sid] = decrypted
    }

    return out
  }

  async length(): Promise<number> {
    if (this.inner.length) return this.inner.length()

    return Object.keys(await this.all()).length
  }

  async clear(): Promise<void> {
    if (this.inner.clear) return this.inner.clear()

    const sessions = await this.inner.all?.() ?? {}
    await Promise.all(Object.keys(sessions).map(sid => this.inner.destroy(sid)))
  }

  // ---- Internal helpers ----

  /**
   * Convert a `SessionData` to the ciphertext envelope.
   */
  private async wrap(sid: string, session: SessionData): Promise<EncryptedEnvelope> {
    // Don't encrypt the `id` field — middleware reads it back without
    // decrypting (for SID-match) and the value is already in the URL/cookie.
    // Bind the ciphertext to `sid` inside the authenticated payload so an
    // envelope cannot be transplanted into another session's key slot.
    const { id, ...rest } = session
    const { encrypt } = await loadSecurityModule()
    const ciphertext = await encrypt(JSON.stringify({ ...rest, __stacks_sid: sid }), this.opts.appKey)
    return {
      _enc: true,
      id: id ?? sid,
      data: ciphertext,
    }
  }

  /**
   * Inverse of `wrap`. Rejects non-encrypted entries (lacking `_enc: true`)
   * as `null` by default to prevent silent downgrade attacks, unless
   * `allowPlaintextFallback: true` is explicitly configured for migration.
   * Also returns `null` if decrypt fails (corrupted ciphertext, rotated key,
   * or SID mismatch from a cross-session ciphertext swap).
   */
  private async unwrap(stored: unknown, expectedSid?: string): Promise<SessionData | null> {
    if (!stored || typeof stored !== 'object') return null

    const candidate = stored as Partial<EncryptedEnvelope> & SessionData

    if (candidate._enc === true && typeof candidate.data === 'string') {
      try {
        const { decrypt } = await loadSecurityModule()
        const decrypted = await decrypt(candidate.data, this.opts.appKey)
        const parsed = JSON.parse(decrypted) as SessionData & { __stacks_sid?: string }
        if (!parsed || typeof parsed !== 'object') return null

        if (expectedSid !== undefined) {
          if (typeof parsed.__stacks_sid !== 'string' || parsed.__stacks_sid !== expectedSid)
            return null
        }

        if (parsed.__stacks_sid !== undefined) {
          delete parsed.__stacks_sid
        }
        // Derive session id strictly from authenticated ciphertext or expectedSid,
        // never from unauthenticated outer plaintext envelope fields.
        if (expectedSid !== undefined) {
          parsed.id = expectedSid
        }

        return parsed
      }
      catch (err) {
        // Decrypt or parse failed — treat as missing session, but warn once per
        // store instance so a misconfigured or rotated APP_KEY is surfaced to operators.
        if (!this.warnedDecryptFailure) {
          this.warnedDecryptFailure = true
          const detail = err instanceof Error ? err.message : String(err)
          void import('@stacksjs/logging/runtime')
            .then(({ log }) => log.warn(`[session] EncryptedSessionStore failed to decrypt a session envelope (corrupted payload or APP_KEY mismatch): ${detail}`))
            .catch(() => {})
        }

        return null
      }
    }

    // Only allow pre-wrapper plaintext payloads when explicitly opted in for migration.
    if (this.opts.allowPlaintextFallback === true)
      return candidate as SessionData

    return null
  }
}
