export type DeliveryChannel = 'email' | 'sms' | 'push'
export type DeliveryStatus = 'queued' | 'deferred' | 'sending' | 'sent' | 'delivered' | 'failed' | 'undelivered' | 'bounced' | 'complained' | 'suppressed' | 'cancelled'
export type DeliveryFailureClass = 'permanent' | 'transient' | 'rate_limited' | 'suppressed'

export interface DeliveryVariant {
  id: string | number
  allocation: number
}

export interface UsageLimit {
  meter: string
  used: number
  limit: number | null
  requested?: number
}

function stableHash(value: string): number {
  let hash = 2166136261

  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }

  return hash >>> 0
}

export interface DeliveryIdempotencyKeyInput {
  teamId: string | number
  campaignId: string | number
  channel: DeliveryChannel
  recipient: string
  occurrence?: string
}

export type DeliveryIdempotencyKey = `delivery:${string}`

export function allocateDeliveryVariant<T extends DeliveryVariant>(recipientKey: string, variants: readonly T[]): T {
  if (variants.length === 0)
    throw new Error('At least one delivery variant is required')

  let total = 0

  for (const variant of variants) {
    if (!Number.isFinite(variant.allocation) || variant.allocation < 0)
      throw new Error('Delivery variant allocation must be a non-negative number')

    total += variant.allocation
  }

  if (total <= 0)
    throw new Error('Delivery variant allocation must be greater than zero')

  // Scale uniformly into [0, total) so fractional weights (e.g. 0.5 + 0.5)
  // split accurately rather than collapsing under integer `% total`.
  // Skip 0-allocation variants and fall back to the last positive variant so
  // floating-point rounding can never select a 0-allocation variant.
  const bucket = (stableHash(recipientKey) / 0x100000000) * total
  let cursor = 0
  let lastPositive: T | undefined

  for (const variant of variants) {
    if (variant.allocation <= 0)
      continue

    lastPositive = variant
    cursor += variant.allocation
    if (bucket < cursor)
      return variant
  }

  return lastPositive!
}

export function deliveryIdempotencyKey(input: DeliveryIdempotencyKeyInput): DeliveryIdempotencyKey {
  return [
    'delivery', input.teamId, input.campaignId, input.channel,
    input.recipient.trim().toLowerCase(), input.occurrence || 'once',
  ].join(':') as DeliveryIdempotencyKey
}

export function assertUsageAvailable(limits: readonly UsageLimit[]): void {
  const exceeded = limits.find((entry) => {
    const requested = entry.requested ?? 1
    if (!Number.isFinite(entry.used) || !Number.isFinite(requested) || requested < 0)
      return true
    if (entry.limit === null)
      return false
    if (!Number.isFinite(entry.limit) || entry.limit < 0)
      return true

    return entry.used + requested > entry.limit
  })
  if (exceeded)
    throw new Error(`Usage limit exceeded for ${exceeded.meter}`)
}

export function classifyDeliveryFailure(status: string | number, code = ''): DeliveryFailureClass {
  const normalizedCode = code.toLowerCase()
  if (['suppressed', 'unsubscribe', 'complaint', 'stop'].some(value => normalizedCode.includes(value)))
    return 'suppressed'
  if (Number(status) === 429 || normalizedCode.includes('rate'))
    return 'rate_limited'
  if (Number(status) >= 500 || ['timeout', 'temporary', 'unavailable'].some(value => normalizedCode.includes(value)))
    return 'transient'

  return 'permanent'
}
