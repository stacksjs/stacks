/**
 * Email send idempotency (stacksjs/stacks#1871 M-8).
 *
 * Background: `mail.send(...)` had no dedup. A queued send retries
 * three times by default; a webhook handler that re-fires on
 * transient failures duplicates every message; a user double-
 * clicking the "send invoice" button gets two invoices. Pre-fix
 * the only defense was caller-side bookkeeping, which every
 * application had to reinvent.
 *
 * Fix: callers pass an `idempotencyKey` on `EmailMessage`. Before
 * dispatching to the driver, `mail.send()` consults a model-backed
 * dedup table — hit means we return the cached `EmailResult` from the
 * first send; miss means we dispatch as normal and then record the
 * result under the key.
 *
 * Mirrors the order-side dedup shipped in #1879 Co-3
 * (`order_idempotency` table) — same insert-or-skip semantics,
 * same warn-once-and-degrade behavior for applications that have not
 * run the model-generated migration yet.
 *
 * Schema (declared by the built-in `EmailIdempotency` model and
 * provisioned by its generated migration):
 *
 *   - `idempotency_key` TEXT NOT NULL UNIQUE
 *   - `message_id`      TEXT
 *   - `recipient`       TEXT
 *   - `subject`         TEXT
 *   - `provider`        TEXT
 *   - `success`         INTEGER NOT NULL  (0 | 1)
 *   - `created_at`      TEXT NOT NULL
 *
 * While a send runs, its row is a claim (`provider` is `__pending__`). A
 * process that dies mid-send leaves that row behind, so a claim older than
 * {@link CLAIM_LEASE_MS} can be taken over by the next attempt.
 *
 * Failed sends are NOT recorded — a transient SMTP failure should
 * be retryable, and storing the failure under the key would lock
 * out the retry. Only successful drivers' results get cached.
 */

import type { EmailMessage, EmailResult } from '@stacksjs/types'
import { db, mutationCount } from '@stacksjs/database/runtime'
import { isDuplicateSuppressionError, isSuppressionStoreUnavailable } from './suppression-errors'

let warnedAboutMissingEmailIdempotencyTable = false

function warnOnceAboutMissingTable(): void {
  if (warnedAboutMissingEmailIdempotencyTable) return

  warnedAboutMissingEmailIdempotencyTable = true
  // eslint-disable-next-line no-console
  console.warn(
    '[email/idempotency] email_idempotency table missing - idempotency keys are accepted but NOT enforced. '
    + 'Run migrations to enable dedup.',
  )
}

function isMissingTableError(err: unknown): boolean {
  return isSuppressionStoreUnavailable(err)
}

/**
 * Look up a cached EmailResult by idempotency key. Returns the
 * reconstructed result when this key has been seen before, `null`
 * when it hasn't. Degrades to "always null" with a startup warn
 * when the `email_idempotency` dedup table isn't migrated yet.
 */
const PENDING_PROVIDER = '__pending__'

/**
 * How long a claim holds. Longer than any driver takes to send one message
 * (SMTP gives up after ten minutes), so only the claim of a process that is
 * gone is ever taken over.
 */
export const CLAIM_LEASE_MS: number = 15 * 60_000

const storedTime = (at: number): string => new Date(at).toISOString().slice(0, 19).replace('T', ' ')

function formatRecipientList(to: EmailMessage['to']): string {
  return Array.isArray(to)
    ? to.map(t => typeof t === 'string' ? t : (t as { address: string }).address).join(', ')
    : typeof to === 'string'
      ? to
      : (to as { address: string }).address
}

export async function findEmailByIdempotencyKey(key: string): Promise<EmailResult | null> {
  try {
    const row = await db
      .selectFrom('email_idempotency')
      .where('idempotency_key', '=', key)
      .selectAll()
      .executeTakeFirst()
    if (!row) return null

    const provider = String(row.provider ?? 'cache')
    if (provider === PENDING_PROVIDER) return null

    const message = `Idempotent replay - original send recorded ${row.created_at}`
    // Only accepted sends are recorded, but the column is read back rather than
    // assumed, and a result is either sent or failed, never a bare boolean.
    if (!row.success)
      return { success: false, message, provider } satisfies EmailResult

    return {
      success: true,
      message,
      provider,
      // Coerced like the fields beside it: this table is not in the generated
      // `database/types.d.ts`, so every column comes back `unknown`, and
      // `?? undefined` left it that way rather than making it a string.
      messageId: row.message_id == null ? undefined : String(row.message_id),
    } satisfies EmailResult
  }
  catch (err) {
    if (isMissingTableError(err)) {
      warnOnceAboutMissingTable()
      return null
    }

    throw err
  }
}

/**
 * Atomically claim an email idempotency key BEFORE calling the transport driver
 * so two concurrent senders cannot both pass a SELECT check and double-send.
 */
export async function claimEmailIdempotency(
  key: string,
  message: EmailMessage,
): Promise<'claimed' | 'duplicate' | 'unenforced'> {
  try {
    await db
      .insertInto('email_idempotency')
      .values({
        idempotency_key: key,
        message_id: null,
        recipient: formatRecipientList(message.to),
        subject: message.subject,
        provider: PENDING_PROVIDER,
        success: 0,
        created_at: storedTime(Date.now()),
      })
      .execute()
    return 'claimed'
  }
  catch (err) {
    if (isMissingTableError(err)) {
      warnOnceAboutMissingTable()
      return 'unenforced'
    }

    if (isDuplicateSuppressionError(err))
      return await takeOverStaleClaim(key) ? 'claimed' : 'duplicate'

    throw err
  }
}

/**
 * Take the claim of a sender that never came back. One statement, so of several
 * attempts at once only the first still finds the old time.
 */
async function takeOverStaleClaim(key: string): Promise<boolean> {
  const now = Date.now()
  const taken = await db
    .updateTable('email_idempotency')
    .set({ created_at: storedTime(now) })
    .where('idempotency_key', '=', key)
    .where('provider', '=', PENDING_PROVIDER)
    .where('created_at', '<', storedTime(now - CLAIM_LEASE_MS))
    .execute()
  return mutationCount(taken) === 1
}

/**
 * Finalize a claimed idempotency row with the delivered message metadata.
 */
export async function completeEmailIdempotency(key: string, result: EmailResult): Promise<void> {
  if (!result.success) return

  try {
    await db
      .updateTable('email_idempotency')
      .set({
        message_id: result.messageId ?? null,
        provider: result.provider,
        success: 1,
      })
      .where('idempotency_key', '=', key)
      .execute()
  }
  catch (err) {
    if (isMissingTableError(err)) {
      warnOnceAboutMissingTable()
      return
    }

    throw err
  }
}

/**
 * Release an uncommitted/failed idempotency claim so a legitimate retry can re-claim.
 */
export async function releaseEmailIdempotency(key: string): Promise<void> {
  try {
    await db
      .deleteFrom('email_idempotency')
      .where('idempotency_key', '=', key)
      .where('provider', '=', PENDING_PROVIDER)
      .execute()
  }
  catch (err) {
    if (isMissingTableError(err))
      return

    throw err
  }
}

/**
 * Record a successful send under its idempotency key. No-op when
 * the table doesn't exist (warn-once already fired from the lookup
 * path) and when the result reports failure (failed sends shouldn't
 * lock out retries).
 *
 * Collision (same key inserted concurrently) is intentionally
 * swallowed: the row already exists, which is exactly what the
 * lookup will return next time. Throwing here would mask an
 * otherwise successful send.
 */
export async function recordEmailIdempotency(
  key: string,
  message: EmailMessage,
  result: EmailResult,
): Promise<void> {
  if (!result.success) return

  const recipient = Array.isArray(message.to)
    ? message.to.map(t => typeof t === 'string' ? t : (t as { address: string }).address).join(', ')
    : typeof message.to === 'string'
      ? message.to
      : (message.to as { address: string }).address

  try {
    await db
      .insertInto('email_idempotency')
      .values({
        idempotency_key: key,
        message_id: result.messageId ?? null,
        recipient,
        subject: message.subject,
        provider: result.provider,
        success: 1,
        created_at: storedTime(Date.now()),
      })
      .execute()
  }
  catch (err) {
    if (isMissingTableError(err)) {
      warnOnceAboutMissingTable()
      return
    }
    // Concurrent retry won the race — the cached row from the other
    // attempt is already correct, so this is a no-op success.
    if (isDuplicateSuppressionError(err)) return

    throw err
  }
}
