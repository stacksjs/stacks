/**
 * Dual-window rolling capacity limiter (1-hour + rolling 24-hour) with exact
 * time-bounded 24-hour capacity boost overlays and auto-boost evaluation.
 *
 * Unlike monthly credit meters, hitting a cap refuses sends with a structured
 * throttle verdict (`429 throttled` / SMTP `451 4.7.0`) instead of billing
 * unexpected per-email overages.
 */

export interface CapacityBoostWindow {
  emailsPerHour: number
  emailsPerDay: number
  startsAt: string | Date
  endsAt: string | Date
  status: 'scheduled' | 'active' | 'completed' | 'cancelled'
}

export interface AutoBoostPolicy {
  sku: string | null
  targetEmailsPerHour: number
  targetEmailsPerDay: number
  monthlyLimit: number
  usedThisMonth: number
}

export interface ClusterCapacityConfig {
  baseEmailsPerHour: number
  baseEmailsPerDay: number
  activeBoost?: CapacityBoostWindow | null
  autoBoost?: AutoBoostPolicy | null
}

export interface EffectiveClusterLimits {
  emailsPerHour: number
  emailsPerDay: number
  baseEmailsPerHour: number
  baseEmailsPerDay: number
  boostActive: boolean
  boostEndsAt: string | null
}

export interface CapacityDecision {
  allowed: boolean
  reason?: 'hourly_cap' | 'daily_cap'
  shouldAutoBoost: boolean
  limits: EffectiveClusterLimits
  remainingHour: number
  remainingDay: number
}

function toMs(value: string | Date): number {
  return value instanceof Date ? value.getTime() : Date.parse(value)
}

/**
 * Compute live cluster limits at `now`. Boost expiry is determined purely by
 * timestamp comparison so it never depends on a background cron running on time.
 */
export function resolveEffectiveClusterLimits(
  config: ClusterCapacityConfig,
  now: Date = new Date(),
): EffectiveClusterLimits {
  const nowMs = now.getTime()
  const boost = config.activeBoost
  const isBoostLive = Boolean(
    boost
    && (boost.status === 'active' || boost.status === 'scheduled')
    && nowMs >= toMs(boost.startsAt)
    && nowMs < toMs(boost.endsAt),
  )

  return {
    emailsPerHour: isBoostLive ? Math.max(config.baseEmailsPerHour, boost!.emailsPerHour) : config.baseEmailsPerHour,
    emailsPerDay: isBoostLive ? Math.max(config.baseEmailsPerDay, boost!.emailsPerDay) : config.baseEmailsPerDay,
    baseEmailsPerHour: config.baseEmailsPerHour,
    baseEmailsPerDay: config.baseEmailsPerDay,
    boostActive: isBoostLive,
    boostEndsAt: isBoostLive ? new Date(toMs(boost!.endsAt)).toISOString() : null,
  }
}

/**
 * Evaluate whether `requested` messages fit inside the cluster's hourly and
 * rolling 24-hour capacity windows, and whether `autoBoost` should activate.
 */
export function evaluateRollingCapacity(
  config: ClusterCapacityConfig,
  usage: { sentLastHour: number, sentLast24Hours: number },
  requested = 1,
  now: Date = new Date(),
): CapacityDecision {
  const limits = resolveEffectiveClusterLimits(config, now)
  const remainingHour = Math.max(0, limits.emailsPerHour - usage.sentLastHour)
  const remainingDay = Math.max(0, limits.emailsPerDay - usage.sentLast24Hours)

  const fitsHour = usage.sentLastHour + requested <= limits.emailsPerHour
  const fitsDay = usage.sentLast24Hours + requested <= limits.emailsPerDay

  if (fitsHour && fitsDay) {
    return {
      allowed: true,
      shouldAutoBoost: false,
      limits,
      remainingHour: Math.max(0, remainingHour - requested),
      remainingDay: Math.max(0, remainingDay - requested),
    }
  }

  const auto = config.autoBoost
  const canAutoBoost = Boolean(
    !limits.boostActive
    && auto?.sku
    && auto.usedThisMonth < auto.monthlyLimit
    && usage.sentLastHour + requested <= auto.targetEmailsPerHour
    && usage.sentLast24Hours + requested <= auto.targetEmailsPerDay,
  )

  return {
    allowed: false,
    reason: !fitsHour ? 'hourly_cap' : 'daily_cap',
    shouldAutoBoost: canAutoBoost,
    limits,
    remainingHour,
    remainingDay,
  }
}
