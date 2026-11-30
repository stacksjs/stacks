/**
 * Verified last-mile delivery pins.
 *
 * A verified address anchors pricing, delivery radius, and routing, while
 * optional buyer pins guide the courier to the exact dropoff door, entrance,
 * or parking spot. Every pin is bounded to a maximum radius from the verified
 * anchor so a pin cannot move a delivery outside its priced zone.
 *
 * Pure and runtime-agnostic: safe on server, web storefront, and native Craft.
 */

import type { Coordinates } from './geo'
import { distanceInMeters } from './geo'

export type DeliveryPinPoint = Coordinates

export interface DeliveryPins {
  dropoff: DeliveryPinPoint | null
  entrance: DeliveryPinPoint | null
  parking: DeliveryPinPoint | null
}

/** Default maximum distance from the verified address anchor for a courier pin. */
export const PIN_RANGE_METERS = 250

function readBoundedPin(
  value: unknown,
  anchor: DeliveryPinPoint,
  maxRangeMeters: number,
): DeliveryPinPoint | null {
  if (!value || typeof value !== 'object')
    return null

  const candidate = value as { latitude?: unknown, longitude?: unknown }
  const latitude = Number(candidate.latitude)
  const longitude = Number(candidate.longitude)
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)
    || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
    return null
  }

  // Six decimal places is ~10cm precision, avoiding noisy floating-point tails.
  const placed: DeliveryPinPoint = {
    latitude: Number(latitude.toFixed(6)),
    longitude: Number(longitude.toFixed(6)),
  }
  return distanceInMeters(anchor, placed) <= maxRangeMeters ? placed : null
}

/**
 * Extract dropoff, entrance, and parking pins from untrusted input, keeping
 * only valid coordinates within `maxRangeMeters` of `anchor`.
 */
export function readDeliveryPins(
  body: Record<string, unknown> | null | undefined,
  anchor: DeliveryPinPoint | null,
  maxRangeMeters: number = PIN_RANGE_METERS,
): DeliveryPins {
  if (!anchor)
    return { dropoff: null, entrance: null, parking: null }

  return {
    dropoff: readBoundedPin(body?.dropoff, anchor, maxRangeMeters),
    entrance: readBoundedPin(body?.entrance, anchor, maxRangeMeters),
    parking: readBoundedPin(body?.parking, anchor, maxRangeMeters),
  }
}

/** Serialize entrance and parking pins into a compact JSON string for order storage. */
export function encodeStoredPins(pins: DeliveryPins): string {
  return JSON.stringify({
    ...(pins.entrance ? { entrance: [pins.entrance.latitude, pins.entrance.longitude] } : {}),
    ...(pins.parking ? { parking: [pins.parking.latitude, pins.parking.longitude] } : {}),
  })
}

/** Parse serialized entrance and parking pins, tolerating empty or legacy payloads. */
export function parseStoredPins(value: unknown): {
  entrance: DeliveryPinPoint | null
  parking: DeliveryPinPoint | null
} {
  let stored: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(String(value || '{}'))
    if (parsed && typeof parsed === 'object')
      stored = parsed as Record<string, unknown>
  }
  catch {}

  const readPair = (pair: unknown): DeliveryPinPoint | null =>
    Array.isArray(pair) && pair.length === 2 && pair.every(Number.isFinite)
      ? { latitude: Number(pair[0]), longitude: Number(pair[1]) }
      : null

  return {
    entrance: readPair(stored.entrance),
    parking: readPair(stored.parking),
  }
}
