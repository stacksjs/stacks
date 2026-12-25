/**
 * How long a migration waits for a Postgres table lock before it gives up.
 *
 * `ALTER TABLE` needs its table to itself, so it waits for every transaction
 * open on it, and each later query on that table queues behind the waiting
 * `ALTER`. With no limit, one long transaction during a deploy stops the
 * release that is still serving traffic. Five seconds is longer than an
 * ordinary query and short enough that the queue behind it drains.
 */
export const DEFAULT_MIGRATION_LOCK_TIMEOUT_MS = 5000

/** Postgres keeps the setting in a 32-bit integer and refuses a connection that asks for more. */
const MAX_LOCK_TIMEOUT_MS = 2_147_483_647

function milliseconds(value: unknown): number | undefined {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof number !== 'number' || !Number.isFinite(number) || number < 0 || number > MAX_LOCK_TIMEOUT_MS)
    return undefined
  // 0 is "no limit" to Postgres, so a fraction must not round down to it.
  return number === 0 ? 0 : Math.max(1, Math.round(number))
}

/**
 * The timeout in milliseconds: `DB_MIGRATE_LOCK_TIMEOUT_MS`, then
 * `database.safety.lockTimeoutMs`, then five seconds. 0 waits without a limit.
 */
export function resolveMigrationLockTimeoutMs(configured: unknown, env: unknown): number {
  return milliseconds(env) ?? milliseconds(configured) ?? DEFAULT_MIGRATION_LOCK_TIMEOUT_MS
}
