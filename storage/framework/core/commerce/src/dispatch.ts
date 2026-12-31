/**
 * Predictive courier dispatch, route-aware order batching, pre-completion
 * chaining, upfront offer pay summaries, and transparent peak incentives.
 */

import { distanceInMeters } from './geo'
import type { Coordinates } from './geo'

export interface PredictiveDispatchInput {
  /** Kitchen prep time remaining in minutes. */
  prepMinutes: number
  /** Estimated courier travel time to the pickup in seconds. */
  courierTravelSeconds: number
  /** Target buffer before food is ready so the courier arrives right on time (default 120s). */
  arrivalBufferSeconds?: number
}

/**
 * Seconds to wait after kitchen acceptance before sending a courier offer.
 * Returns 0 when the courier should be dispatched immediately.
 */
export function predictiveDispatchDelaySeconds(input: PredictiveDispatchInput): number {
  const prepSeconds = Math.max(0, Math.round(input.prepMinutes * 60))
  const travelSeconds = Math.max(0, Math.round(input.courierTravelSeconds))
  const bufferSeconds = Math.max(0, Math.round(input.arrivalBufferSeconds ?? 120))
  return Math.max(0, prepSeconds - travelSeconds - bufferSeconds)
}

export interface ActiveDeliveryStop {
  orderId: number
  type: 'pickup' | 'dropoff'
  priority: boolean
  coordinates: Coordinates
  readyAtUnix?: number | null
}

export interface BatchCandidate {
  orderId: number
  priority: boolean
  pickup: Coordinates
  dropoff: Coordinates
}

export interface BatchEligibilityOptions {
  /** Maximum active orders a single courier may carry simultaneously (default 2). */
  maxActiveOrders?: number
  /** Maximum straight-line distance between pickups to stack (default 1200m). */
  maxPickupSeparationMeters?: number
  /** Maximum extra detour distance allowed on dropoffs (default 2200m). */
  maxDropoffDetourMeters?: number
}

export interface BatchEligibilityResult {
  eligible: boolean
  reason?: 'priority_exclusive' | 'batch_full' | 'pickup_too_far' | 'dropoff_detour_too_large'
  addedDetourMeters: number
}

/**
 * Evaluate whether a candidate delivery order can be stacked onto a courier's
 * active route without violating priority exclusivity or food freshness limits.
 */
export function evaluateBatchEligibility(
  activeStops: ActiveDeliveryStop[],
  candidate: BatchCandidate,
  opts: BatchEligibilityOptions = {},
): BatchEligibilityResult {
  const maxActiveOrders = opts.maxActiveOrders ?? 2
  const maxPickupSeparation = opts.maxPickupSeparationMeters ?? 1200
  const maxDropoffDetour = opts.maxDropoffDetourMeters ?? 2200

  if (candidate.priority || activeStops.some(stop => stop.priority))
    return { eligible: false, reason: 'priority_exclusive', addedDetourMeters: 0 }

  const activeOrderIds = new Set(activeStops.map(stop => stop.orderId))
  if (activeOrderIds.size >= maxActiveOrders)
    return { eligible: false, reason: 'batch_full', addedDetourMeters: 0 }

  if (activeStops.length === 0)
    return { eligible: true, addedDetourMeters: 0 }

  const activePickup = activeStops.find(stop => stop.type === 'pickup')

  if (activePickup) {
    const pickupGap = distanceInMeters(activePickup.coordinates, candidate.pickup)
    if (pickupGap > maxPickupSeparation)
      return { eligible: false, reason: 'pickup_too_far', addedDetourMeters: Math.round(pickupGap) }
  }

  const dropoffs = activeStops.filter(stop => stop.type === 'dropoff')
  const anchorDropoff = dropoffs.at(-1)

  if (anchorDropoff) {
    const direct = distanceInMeters(candidate.pickup, anchorDropoff.coordinates)
    const chained = distanceInMeters(candidate.pickup, candidate.dropoff)
      + distanceInMeters(candidate.dropoff, anchorDropoff.coordinates)
    const detour = Math.max(0, Math.round(chained - direct))
    if (detour > maxDropoffDetour)
      return { eligible: false, reason: 'dropoff_detour_too_large', addedDetourMeters: detour }

    return { eligible: true, addedDetourMeters: detour }
  }

  return { eligible: true, addedDetourMeters: 0 }
}

/**
 * Whether a courier finishing their current dropoff is close enough to receive
 * their next chained offer (eliminating idle gaps between deliveries).
 */
export function isEligibleForChaining(input: {
  remainingMeters: number | null
  remainingEtaSeconds: number | null
  maxDistanceMeters?: number
  maxEtaSeconds?: number
}): boolean {

  const maxDist = input.maxDistanceMeters ?? 650
  const maxEta = input.maxEtaSeconds ?? 180
  if (input.remainingEtaSeconds !== null && input.remainingEtaSeconds <= maxEta)
    return true
  if (input.remainingMeters !== null && input.remainingMeters <= maxDist)
    return true

  return false
}

export interface CourierOfferSummaryInput {
  deliveryFeeCents: number
  tipCents: number
  peakIncentiveCents?: number
  currency: string
  pickupToDropoffMeters: number
  courierToPickupMeters?: number | null
  vehicleType?: 'bicycle' | 'motor_vehicle' | null
  priority?: boolean
  isBatched?: boolean
}

export interface CourierOfferSummary {
  guaranteedPayCents: number
  basePayCents: number
  tipCents: number
  peakIncentiveCents: number
  currency: string
  totalDistanceMeters: number
  estimatedMinutes: number
  priority: boolean
  isBatched: boolean
}

/**
 * Compute transparent upfront pay, distance, and time for a courier delivery
 * offer so couriers never accept blind runs.
 */
export function buildCourierOfferSummary(input: CourierOfferSummaryInput): CourierOfferSummary {
  const basePayCents = Math.max(0, Math.round(input.deliveryFeeCents))
  const tipCents = Math.max(0, Math.round(input.tipCents))
  const peakIncentiveCents = Math.max(0, Math.round(input.peakIncentiveCents ?? 0))
  const toPickup = Math.max(0, Math.round(input.courierToPickupMeters ?? 0))
  const leg = Math.max(0, Math.round(input.pickupToDropoffMeters))
  const totalDistanceMeters = toPickup + leg
  // Conservative urban speeds: ~14 km/h bicycle, ~24 km/h motor vehicle, plus 5 min pickup/dropoff handling.
  const metersPerMinute = input.vehicleType === 'bicycle' ? 233 : 400
  const estimatedMinutes = Math.max(6, Math.round(totalDistanceMeters / metersPerMinute) + 5)

  return {
    guaranteedPayCents: basePayCents + tipCents + peakIncentiveCents,
    basePayCents,
    tipCents,
    peakIncentiveCents,
    currency: input.currency.toLowerCase(),
    totalDistanceMeters,
    estimatedMinutes,
    priority: Boolean(input.priority),
    isBatched: Boolean(input.isBatched),
  }
}

/**
 * Transparent supply/demand courier peak bonus in minor units (100% goes to
 * the courier when market demand outstrips online couriers).
 */
export function calculatePeakIncentiveCents(input: {
  waitingDeliveries: number
  availableCouriers: number
  stepCents?: number
  maxCents?: number
}): number {

  const waiting = Math.max(0, Math.trunc(input.waitingDeliveries))
  const available = Math.max(0, Math.trunc(input.availableCouriers))
  if (waiting === 0 || available >= waiting * 2)
    return 0

  const step = Math.max(0, Math.round(input.stepCents ?? 150))
  const cap = Math.max(0, Math.round(input.maxCents ?? 500))
  if (available === 0)
    return cap

  const pressure = waiting / available
  if (pressure < 1)
    return 0

  const tiers = Math.min(3, Math.floor(pressure))
  return Math.min(cap, tiers * step)
}
