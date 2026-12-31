/**
 * Which Stripe webhook events already ran their handlers.
 *
 * Stripe delivers at least once: a slow answer, a dropped connection or a 5xx
 * buys another delivery of the same event (same `evt_...` id), for up to three
 * days. Without a record, `processWebhook` ran every registered handler again
 * on each one, so a retried `invoice.paid` granted a second month or sent a
 * second receipt.
 *
 * The record is written only after every handler succeeded. A handler that
 * throws leaves the event unrecorded, so the provider's retry runs it again
 * instead of being acknowledged and dropped.
 *
 * Rows live in the model-backed `payment_webhook_events` table, the one
 * commerce dedupes its order updates in, under their own provider name so the
 * two paths never skip each other's events: an app can point two Stripe
 * endpoints at the same events, and each must still apply them once.
 */

import { log } from '@stacksjs/logging'
import { db, isMysqlWire, isPostgresWire, mutationCount, resolvedDatabaseDriver, sqlDateTime } from '@stacksjs/database/runtime'

/** Where handled event ids are remembered. */
export interface WebhookEventStore {
  /**
   * Whether this event id already ran its handlers. An event that is only
   * claimed has not: its worker may still fail, so the provider has to retry.
   */
  has: (eventId: string) => Promise<boolean>
  /** Remember the event id as handled. Called once every handler succeeded. */
  add: (eventId: string) => Promise<void>
  /**
   * Atomically claim an event id BEFORE running handlers across processes
   * (`INSERT ... ON CONFLICT DO NOTHING` / `INSERT IGNORE`). Returns `true` if
   * this caller won the claim and should run handlers, or `false` if another
   * process/delivery already claimed or processed it; `has()` says which.
   */
  claim?: (eventId: string) => Promise<boolean>
  /**
   * Release a previously claimed event id when a handler fails/throws so a
   * subsequent provider retry can re-claim and process it.
   */
  release?: (eventId: string) => Promise<void>
  /**
   * Finalize a claimed event id after all handlers succeed, replacing the
   * short-lived in-flight lease with a permanent processed record.
   */
  complete?: (eventId: string) => Promise<void>
}

/** The `provider` value the registry path writes; commerce writes the driver name (`stripe`). */
export const WEBHOOK_HANDLERS_PROVIDER = 'stripe:handlers'

/** Stripe retries for up to three days; remember a little longer than that. */
const DEFAULT_TTL_SECONDS = 4 * 24 * 60 * 60
/** Default processing lease duration before a crashed worker's claim can be reclaimed. */
const DEFAULT_CLAIM_LEASE_MS = 5 * 60 * 1000

/**
 * An in-process store with a time to live. What the database store falls back
 * to before `payment_webhook_events` is migrated, and what a test can pass.
 * It forgets on restart and is not shared between processes.
 */
export function memoryWebhookEventStore(options: { ttlSeconds?: number, maxEntries?: number, leaseMs?: number, now?: () => number } = {}): WebhookEventStore {
  const ttl = (options.ttlSeconds ?? DEFAULT_TTL_SECONDS) * 1000
  const leaseMs = options.leaseMs ?? DEFAULT_CLAIM_LEASE_MS
  const maxEntries = options.maxEntries ?? 10_000
  const now = options.now ?? Date.now
  const seen = new Map<string, { until: number, done: boolean }>()
  const live = (eventId: string) => {
    const entry = seen.get(eventId)
    if (entry && entry.until <= now())
      seen.delete(eventId)
    return entry && entry.until > now() ? entry : undefined
  }
  const remember = (eventId: string, entry: { until: number, done: boolean }): void => {
    seen.delete(eventId)
    seen.set(eventId, entry)
    // Insertion order is age order, so the first keys are the oldest.
    while (seen.size > maxEntries) {
      const oldest = seen.keys().next().value
      if (oldest === undefined)
        break

      seen.delete(oldest)
    }
  }

  return {
    async has(eventId) {
      return live(eventId)?.done === true
    },
    async add(eventId) {
      remember(eventId, { until: now() + ttl, done: true })
    },
    async claim(eventId) {
      if (live(eventId))
        return false

      remember(eventId, { until: now() + leaseMs, done: false })
      return true
    },
    async complete(eventId) {
      remember(eventId, { until: now() + ttl, done: true })
    },
    async release(eventId) {
      seen.delete(eventId)
    },
  }
}

let warnedAboutMissingTable = false

function warnOnceAboutMissingTable(): void {
  if (warnedAboutMissingTable)
    return

  warnedAboutMissingTable = true
  log.warn('[payments/webhook] payment_webhook_events table missing - replayed webhook events are only deduplicated in this process. Run `buddy migrate` to remember them across restarts.')
}

/**
 * True when the error is "table not migrated yet", in each dialect's words.
 * Scoped to an undefined table so a real column bug still throws.
 */
function isMissingTableError(error: unknown): boolean {
  const e = error as { message?: string, code?: string } | null
  const message = e?.message ?? ''
  return e?.code === '42P01'
    || message.includes('no such table')
    || message.includes('doesn\'t exist')
    || /relation "[^"]*" does not exist/i.test(message)
}

/**
 * The default store: `payment_webhook_events`, falling back to memory (with a
 * warning, once) when the table is not there. Any other database error throws,
 * so `processWebhook` answers non-2xx and the provider retries later rather
 * than an event being applied twice or dropped.
 */
export function databaseWebhookEventStore(
  provider: string = WEBHOOK_HANDLERS_PROVIDER,
  options: { leaseMs?: number, now?: () => number } = {},
): WebhookEventStore {
  const leaseMs = options.leaseMs ?? DEFAULT_CLAIM_LEASE_MS
  const nowFn = options.now ?? Date.now
  const fallback = memoryWebhookEventStore({ leaseMs, now: nowFn })
  const claimProvider = `${provider.slice(0, 54)}:claiming`

  const deleteLease = async (eventId: string): Promise<void> => {
    const driver = resolvedDatabaseDriver()

    if (isPostgresWire(driver)) {
      await db.primary.unsafe(
        `DELETE FROM payment_webhook_events WHERE provider = $1 AND event_id = $2`,
        [claimProvider, eventId],
      )
    }
    else {
      await db.primary.unsafe(
        `DELETE FROM payment_webhook_events WHERE provider = ? AND event_id = ?`,
        [claimProvider, eventId],
      )
    }
  }

  return {
    async has(eventId) {
      try {
        const row = await db.primary
          .selectFrom('payment_webhook_events')
          .where('provider', '=', provider)
          .where('event_id', '=', eventId)
          .select(['id'])
          .executeTakeFirst()
        return !!row || await fallback.has(eventId)
      }
      catch (error) {
        if (!isMissingTableError(error))
          throw error

        warnOnceAboutMissingTable()
        return await fallback.has(eventId)
      }
    },
    async add(eventId) {
      // The memory copy first, so a database that fails here still stops an
      // in-process replay.
      await fallback.add(eventId)
      const now = sqlDateTime(new Date(nowFn()))

      try {
        // Unique on (provider, event_id): a concurrent delivery that also
        // finished leaves one row, not an error.
        await db.insertOrIgnore('payment_webhook_events', {
          provider,
          event_id: eventId,
          processed_at: now,
          created_at: now,
          updated_at: now,
        } as never)
      }
      catch (error) {
        if (!isMissingTableError(error))
          throw error

        warnOnceAboutMissingTable()
      }
    },
    async claim(eventId) {
      const claimedLocal = await fallback.claim!(eventId)
      if (!claimedLocal)
        return false

      const nowMs = nowFn()
      const nowSql = sqlDateTime(new Date(nowMs))
      const leaseUntilSql = sqlDateTime(new Date(nowMs + leaseMs))
      const driver = resolvedDatabaseDriver()

      try {
        // Already finalized? Never re-run.
        const finalized = await db.primary
          .selectFrom('payment_webhook_events')
          .where('provider', '=', provider)
          .where('event_id', '=', eventId)
          .select(['id'])
          .executeTakeFirst()

        if (finalized) {
          await fallback.add(eventId)
          return false
        }

        // Acquire a time-bounded processing lease row so a mid-handler crash
        // expires and allows a provider retry to reclaim and finish the event.
        let result: unknown

        if (isPostgresWire(driver)) {
          result = await db.primary.unsafe(
            `INSERT INTO payment_webhook_events (provider, event_id, processed_at, created_at, updated_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (provider, event_id) DO NOTHING`,
            [claimProvider, eventId, leaseUntilSql, nowSql, nowSql],
          )
        }
        else if (isMysqlWire(driver)) {
          result = await db.primary.unsafe(
            `INSERT IGNORE INTO payment_webhook_events (provider, event_id, processed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
            [claimProvider, eventId, leaseUntilSql, nowSql, nowSql],
          )
        }
        else {
          result = await db.primary.unsafe(
            `INSERT INTO payment_webhook_events (provider, event_id, processed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (provider, event_id) DO NOTHING`,
            [claimProvider, eventId, leaseUntilSql, nowSql, nowSql],
          )
        }

        if (mutationCount(result) > 0)
          return true

        // Lease row exists: atomically reclaim it ONLY if its lease expired (crashed worker).
        let reclaimed: unknown

        if (isPostgresWire(driver)) {
          reclaimed = await db.primary.unsafe(
            `UPDATE payment_webhook_events SET processed_at = $1, updated_at = $2 WHERE provider = $3 AND event_id = $4 AND processed_at <= $5`,
            [leaseUntilSql, nowSql, claimProvider, eventId, nowSql],
          )
        }
        else {
          reclaimed = await db.primary.unsafe(
            `UPDATE payment_webhook_events SET processed_at = ?, updated_at = ? WHERE provider = ? AND event_id = ? AND processed_at <= ?`,
            [leaseUntilSql, nowSql, claimProvider, eventId, nowSql],
          )
        }

        if (mutationCount(reclaimed) > 0)
          return true

        await fallback.release!(eventId)
        return false
      }
      catch (error) {
        if (isMissingTableError(error)) {
          warnOnceAboutMissingTable()
          return true
        }

        await fallback.release!(eventId)
        throw error
      }
    },
    async complete(eventId) {
      await fallback.complete!(eventId)
      const now = sqlDateTime(new Date(nowFn()))

      try {
        await db.insertOrIgnore('payment_webhook_events', {
          provider,
          event_id: eventId,
          processed_at: now,
          created_at: now,
          updated_at: now,
        } as never)
        await deleteLease(eventId)
      }
      catch (error) {
        if (!isMissingTableError(error))
          throw error

        warnOnceAboutMissingTable()
      }
    },
    async release(eventId) {
      await fallback.release!(eventId)

      try {
        await deleteLease(eventId)
      }
      catch (error) {
        if (!isMissingTableError(error))
          throw error

        warnOnceAboutMissingTable()
      }
    },
  }
}

let defaultStore: WebhookEventStore | null = null

/** The store `handleWebhookEvent` uses when none is passed. */
export function webhookEventStore(): WebhookEventStore {
  defaultStore ??= databaseWebhookEventStore()
  return defaultStore
}

/** Replace the default store (a Redis-backed one, say), or pass null to restore the database store. */
export function setWebhookEventStore(store: WebhookEventStore | null): void {
  defaultStore = store
}
