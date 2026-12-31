import type Stripe from 'stripe'
import { stripe } from '../drivers/stripe'
import { freshIdempotencyKey } from '../idempotency'
import { parseSqlTimestamp } from '../sql-timestamp'

/**
 * Any user-like object carrying a generic user-level trial expiration timestamp
 * (without requiring an active Stripe subscription).
 */
export interface TrialableUser {
  trial_ends_at?: Date | string | number | null
  trialEndsAt?: Date | string | number | null
}

export interface TrialUpdateOptions {
  idempotencyKey?: string
}

function parseTrialTimestamp(raw: Date | string | number | null | undefined): Date | null {
  if (raw === null || raw === undefined) return null

  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? null : raw
  }

  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null
    // Treat values below 1e11 as Unix seconds, larger as milliseconds
    const ms = Math.abs(raw) < 1e11 ? raw * 1000 : raw
    const d = new Date(ms)
    return Number.isNaN(d.getTime()) ? null : d
  }

  const d = parseSqlTimestamp(raw)
  return Number.isNaN(d.getTime()) ? null : d
}

/**
 * Return the `Date` at which a user's generic trial ends, or `null` if none is set.
 */
export function trialEndsAt(user: TrialableUser | null | undefined): Date | null {
  if (!user) return null

  const raw = user.trial_ends_at !== undefined ? user.trial_ends_at : user.trialEndsAt
  return parseTrialTimestamp(raw)
}

/**
 * Determine whether `user` is currently on a generic (user-level) trial
 * whose `trial_ends_at` is in the future.
 */
export function onGenericTrial(user: TrialableUser | null | undefined, now: Date = new Date()): boolean {
  const ends = trialEndsAt(user)
  if (!ends) return false

  return ends.getTime() > now.getTime()
}

/**
 * Determine whether `user` previously had a generic trial that has now expired.
 */
export function hasExpiredGenericTrial(user: TrialableUser | null | undefined, now: Date = new Date()): boolean {
  const ends = trialEndsAt(user)
  if (!ends) return false

  return ends.getTime() <= now.getTime()
}

/**
 * Extend an active or trialing Stripe subscription's trial end date.
 * `date` may be a `Date` or Unix timestamp (seconds or milliseconds).
 */
export async function extendTrial(
  subId: string,
  date: Date | number,
  options: TrialUpdateOptions = {},
): Promise<Stripe.Subscription> {
  const targetDate = parseTrialTimestamp(date)
  if (!targetDate) {
    throw new TypeError('[payments] extendTrial requires a valid Date or timestamp')
  }

  const trialEndSeconds = Math.floor(targetDate.getTime() / 1000)
  const nowSeconds = Math.floor(Date.now() / 1000)
  if (trialEndSeconds <= nowSeconds) {
    throw new RangeError('[payments] extendTrial date must be in the future')
  }

  return stripe.subscriptions.update(
    subId,
    {
      trial_end: trialEndSeconds,
      proration_behavior: 'none',
    },
    {
      idempotencyKey: options.idempotencyKey ?? freshIdempotencyKey('subscription.extend_trial', subId, trialEndSeconds),
    },
  )
}

/**
 * End an active Stripe subscription's trial immediately (`trial_end: 'now'`).
 */
export async function endTrial(
  subId: string,
  options: TrialUpdateOptions = {},
): Promise<Stripe.Subscription> {
  return stripe.subscriptions.update(
    subId,
    { trial_end: 'now' },
    {
      idempotencyKey: options.idempotencyKey ?? freshIdempotencyKey('subscription.end_trial', subId),
    },
  )
}
