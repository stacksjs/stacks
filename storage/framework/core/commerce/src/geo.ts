/**
 * Local-commerce geospatial helpers: haversine distance, SQL bounding boxes,
 * radius checks, and locale-aware distance formatting.
 */

const EARTH_RADIUS_METERS = 6_371_000
const METERS_PER_DEGREE_LATITUDE = 111_320

export interface Coordinates {
  latitude: number
  longitude: number
}

export interface BoundingBox {
  minLatitude: number
  maxLatitude: number
  minLongitude: number
  maxLongitude: number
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
 * around `center`, accounting for longitude compression away from the equator.
 */
export function boundingBox(center: Coordinates, radiusMeters: number): BoundingBox {
  const latitudeDelta = radiusMeters / METERS_PER_DEGREE_LATITUDE
  const cosLatitude = Math.max(Math.cos(toRadians(center.latitude)), 0.000_001)
  const longitudeDelta = radiusMeters / (METERS_PER_DEGREE_LATITUDE * cosLatitude)

  return {
    minLatitude: center.latitude - latitudeDelta,
    maxLatitude: center.latitude + latitudeDelta,
    minLongitude: center.longitude - longitudeDelta,
    maxLongitude: center.longitude + longitudeDelta,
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
