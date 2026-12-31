/**
 * Pure-TypeScript WGS84 Geospatial & Polygon Toolkit.
 *
 * Validates parcel/geofence rings, detects self-intersections, computes
 * geodesic area in hectares and Haversine distances, checks point-in-polygon,
 * and projects WGS84 polygons into normalized `[0..1]` local coordinates.
 */

export type LonLat = [number, number]

const EARTH_RADIUS_M = 6_371_008.8

export function haversineDistanceMeters(a: LonLat, b: LonLat): number {
  const toRad = (deg: number): number => (deg * Math.PI) / 180
  const dLat = toRad(b[1] - a[1])
  const dLon = toRad(b[0] - a[0])
  const lat1 = toRad(a[1])
  const lat2 = toRad(b[1])
  const sinDLat = Math.sin(dLat / 2)
  const sinDLon = Math.sin(dLon / 2)
  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLon * sinDLon
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)))
}

export function isValidLonLat(pt: unknown): pt is LonLat {
  return Array.isArray(pt)
    && pt.length >= 2
    && typeof pt[0] === 'number'
    && typeof pt[1] === 'number'
    && Number.isFinite(pt[0])
    && Number.isFinite(pt[1])
    && pt[0] >= -180
    && pt[0] <= 180
    && pt[1] >= -90
    && pt[1] <= 90
}

function orientation(p: LonLat, q: LonLat, r: LonLat): number {
  const val = (q[1] - p[1]) * (r[0] - q[0]) - (q[0] - p[0]) * (r[1] - q[1])
  if (Math.abs(val) < 1e-12)
    return 0

  return val > 0 ? 1 : 2
}

function segmentsIntersect(a1: LonLat, a2: LonLat, b1: LonLat, b2: LonLat): boolean {
  const o1 = orientation(a1, a2, b1)
  const o2 = orientation(a1, a2, b2)
  const o3 = orientation(b1, b2, a1)
  const o4 = orientation(b1, b2, a2)
  return o1 !== o2 && o3 !== o4 && o1 !== 0 && o2 !== 0 && o3 !== 0 && o4 !== 0
}

export function hasRingSelfIntersection(ring: readonly LonLat[]): boolean {
  const pts = ring.length > 1 && ring[0]![0] === ring[ring.length - 1]![0] && ring[0]![1] === ring[ring.length - 1]![1]
    ? ring.slice(0, -1)
    : ring
  const n = pts.length
  if (n < 4)
    return false

  for (let i = 0; i < n; i++) {
    const a1 = pts[i]!
    const a2 = pts[(i + 1) % n]!

    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1)
        continue

      const b1 = pts[j]!
      const b2 = pts[(j + 1) % n]!
      if (segmentsIntersect(a1, a2, b1, b2))
        return true
    }
  }

  return false
}

export function computePolygonAreaHectares(ring: readonly LonLat[]): number {
  if (ring.length < 3)
    return 0

  const meanLatRad = (ring.reduce((acc, pt) => acc + pt[1], 0) / ring.length) * (Math.PI / 180)
  const mPerDegLat = 111_132.92 - 559.82 * Math.cos(2 * meanLatRad)
  const mPerDegLon = 111_412.84 * Math.cos(meanLatRad)

  let sum = 0

  for (let i = 0; i < ring.length; i++) {
    const cur = ring[i]!
    const next = ring[(i + 1) % ring.length]!
    const x1 = cur[0] * mPerDegLon
    const y1 = cur[1] * mPerDegLat
    const x2 = next[0] * mPerDegLon
    const y2 = next[1] * mPerDegLat
    sum += x1 * y2 - x2 * y1
  }

  const sqMeters = Math.abs(sum) / 2
  return Math.round((sqMeters / 10_000) * 100) / 100
}

export function pointInPolygon(point: LonLat, ring: readonly LonLat[]): boolean {
  let inside = false

  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i]![0]
    const yi = ring[i]![1]
    const xj = ring[j]![0]
    const yj = ring[j]![1]
    const intersects = ((yi > point[1]) !== (yj > point[1]))
      && (point[0] < ((xj - xi) * (point[1] - yi)) / ((yj - yi) || 1e-12) + xi)
    if (intersects)
      inside = !inside
  }

  return inside
}

export function normalizeRingToUnitSquare(ring: readonly LonLat[]): {
  normalized: Array<[number, number]>
  centroid: LonLat
  bbox: [number, number, number, number]
} {
  let minLon = Number.POSITIVE_INFINITY
  let maxLon = Number.NEGATIVE_INFINITY
  let minLat = Number.POSITIVE_INFINITY
  let maxLat = Number.NEGATIVE_INFINITY
  let sumLon = 0
  let sumLat = 0

  for (const [lon, lat] of ring) {
    if (lon < minLon) minLon = lon
    if (lon > maxLon) maxLon = lon
    if (lat < minLat) minLat = lat
    if (lat > maxLat) maxLat = lat
    sumLon += lon
    sumLat += lat
  }

  const spanLon = Math.max(1e-7, maxLon - minLon)
  const spanLat = Math.max(1e-7, maxLat - minLat)

  const normalized: Array<[number, number]> = ring.map(([lon, lat]) => [
    Math.round((((lon - minLon) / spanLon) * 0.92 + 0.04) * 10000) / 10000,
    Math.round(((1 - (lat - minLat) / spanLat) * 0.92 + 0.04) * 10000) / 10000,
  ])

  const centroid: LonLat = [
    Math.round((sumLon / Math.max(1, ring.length)) * 1_000_000) / 1_000_000,
    Math.round((sumLat / Math.max(1, ring.length)) * 1_000_000) / 1_000_000,
  ]

  return {
    normalized,
    centroid,
    bbox: [minLon, minLat, maxLon, maxLat],
  }
}
