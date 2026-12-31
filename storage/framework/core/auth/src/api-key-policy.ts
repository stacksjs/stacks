/**
 * The longest an API key may live (stacksjs/stacks#3607), read from config
 * alone.
 *
 * `auth.apiKeys.maxLifetime` in config/auth.ts, in milliseconds. Left unset,
 * it follows the compliance profile: 90 days under `soc2` and `hipaa`, no
 * maximum without one. Every reader goes through {@link apiKeyMaxLifetimeMs};
 * `config.auth.apiKeys.maxLifetime` itself says nothing under a profile. This
 * module imports nothing but config, as `./session-policy` and
 * `./password-policy` do, so `buddy compliance:check` can read the maximum
 * without loading the database. `./api-keys` applies it.
 */
import type { ComplianceProfile } from '@stacksjs/types'
import { complianceDefault, complianceProfile, config } from '@stacksjs/config'

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** The longest maximum that can be set: 100 years. Past that, an expiry stops being a date. */
export const API_KEY_MAX_LIFETIME_LIMIT_MS: number = 100 * 366 * DAY

/** The part of `config.auth` the maximum is read from. */
export interface ApiKeyLifetimeSettings {
  apiKeys?: unknown
}

function shown(value: unknown): string {
  return typeof value === 'number' ? String(value) : JSON.stringify(value) ?? String(value)
}

/**
 * The most milliseconds an API key may live from when it is made, or 0 for
 * no maximum: what config/auth.ts says, else the compliance profile.
 *
 * A setting it cannot read throws, so no key is made under a maximum nobody
 * meant. `false` and `0` say there is none, under a profile too.
 */
export function apiKeyMaxLifetimeMs(
  auth: ApiKeyLifetimeSettings | undefined = config.auth as ApiKeyLifetimeSettings | undefined,
  profile: ComplianceProfile = complianceProfile(),
): number {
  const apiKeys = auth?.apiKeys
  const value = typeof apiKeys === 'object' && apiKeys !== null ? (apiKeys as { maxLifetime?: unknown }).maxLifetime : undefined
  if (value === undefined || value === null)
    return complianceDefault('apiKeyMaxLifetime', undefined, 0, profile)
  if (value === false || value === 0)
    return 0
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= API_KEY_MAX_LIFETIME_LIMIT_MS)
    return value

  throw new Error(`[auth] auth.apiKeys.maxLifetime must be a whole number of milliseconds, up to 100 years (90 * 24 * 60 * 60_000 is 90 days), or false for no maximum, got ${shown(value)}.`)
}

/** The latest a key made at `madeAt` may expire, or null when there is no maximum. */
export function apiKeyExpiryLimit(madeAt: Date, maxLifetimeMs: number = apiKeyMaxLifetimeMs()): Date | null {
  return maxLifetimeMs > 0 ? new Date(madeAt.getTime() + maxLifetimeMs) : null
}

/** A lifetime the way a person says it: `90 days`, `12 hours`, `2 seconds`. */
export function describeLifetime(ms: number): string {
  for (const [size, unit] of [[DAY, 'day'], [HOUR, 'hour'], [MINUTE, 'minute'], [SECOND, 'second']] as const) {
    if (ms >= size && ms % size === 0) {
      const count = ms / size
      return `${count} ${unit}${count === 1 ? '' : 's'}`
    }
  }

  return `${ms} milliseconds`
}
