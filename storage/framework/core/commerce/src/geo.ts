/**
 * Local-commerce geospatial helpers: haversine distance, SQL bounding boxes,
 * radius checks, and locale-aware distance formatting.
 */

const EARTH_RADIUS_METERS = 6_371_000

export interface Coordinates {
  latitude: number
  longitude: number
}

export interface BoundingBox {
  minLatitude: number
  maxLatitude: number
  minLongitude: number
  maxLongitude: number
  /** True when the box spans the +/-180 degree antimeridian (minLongitude > maxLongitude). */
  crossesAntimeridian: boolean
}

export function parseCoordinates(latitude: unknown, longitude: unknown): Coordinates | null {
  const parse = (value: unknown): number => typeof value === 'number' || (typeof value === 'string' && /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(value.trim()))
    ? Number(value)
    : Number.NaN
  const lat = parse(latitude)
  const lon = parse(longitude)
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { latitude: lat, longitude: lon } : null
}

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180
}

/** Great-circle haversine distance between two coordinates in metres. */
export function distanceInMeters(from: Coordinates, to: Coordinates): number {
  const lat1 = toRadians(from.latitude)
  const lat2 = toRadians(to.latitude)
  const deltaLat = toRadians(to.latitude - from.latitude)
  const deltaLon = toRadians(to.longitude - from.longitude)

  const a = Math.sin(deltaLat / 2) ** 2
    + Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLon / 2) ** 2

  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(a)))
}

/**
 * Indexable latitude/longitude bounding box containing a circle of `radiusMeters`
 * around `center`, accounting for longitude compression away from the equator,
 * pole clamping to [-90, 90], and antimeridian wrapping across +/-180 degrees.
 */
export function boundingBox(center: Coordinates, radiusMeters: number): BoundingBox {
  // Use the same sphere as distanceInMeters so an index scan cannot discard
  // a point before the exact radius check sees it.
  const angularRadius = Math.max(0, radiusMeters) / EARTH_RADIUS_METERS
  const latitudeDelta = angularRadius * 180 / Math.PI
  const minLatitude = Math.max(-90, center.latitude - latitudeDelta)
  const maxLatitude = Math.min(90, center.latitude + latitudeDelta)

  if (minLatitude <= -90 || maxLatitude >= 90) {
    return {
      minLatitude,
      maxLatitude,
      minLongitude: -180,
      maxLongitude: 180,
      crossesAntimeridian: false,
    }
  }

  // The outermost meridians are tangent to the circle. Their points of
  // tangency can be well north or south of the center at high latitudes.
  const sinDelta = Math.sin(angularRadius) / Math.cos(toRadians(center.latitude))
  const longitudeDelta = Math.asin(Math.min(1, sinDelta)) * 180 / Math.PI
  const rawMinLon = center.longitude - longitudeDelta
  const rawMaxLon = center.longitude + longitudeDelta

  if (rawMinLon < -180) {
    return {
      minLatitude,
      maxLatitude,
      minLongitude: rawMinLon + 360,
      maxLongitude: rawMaxLon,
      crossesAntimeridian: true,
    }
  }

  if (rawMaxLon > 180) {
    return {
      minLatitude,
      maxLatitude,
      minLongitude: rawMinLon,
      maxLongitude: rawMaxLon - 360,
      crossesAntimeridian: true,
    }
  }

  return {
    minLatitude,
    maxLatitude,
    minLongitude: rawMinLon,
    maxLongitude: rawMaxLon,
    crossesAntimeridian: false,
  }
}

/** Whether `point` lies inside the exact circle of `radiusMeters` around `center`. */
export function isWithinRadius(center: Coordinates, point: Coordinates, radiusMeters: number): boolean {
  return distanceInMeters(center, point) <= radiusMeters
}

/** Human-friendly distance label (`450 m`, `1.2 km`, or `1,2 km` for non-English locales). */
export function formatDistance(meters: number, locale = 'en'): string {
  if (meters < 1000)
    return `${Math.round(meters / 10) * 10} m`

  const km = meters / 1000
  const rounded = km < 10 ? km.toFixed(1) : String(Math.round(km))

  return `${locale === 'en' ? rounded : rounded.replace('.', ',')} km`
}
