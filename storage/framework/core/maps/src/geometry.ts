/**
 * Pure-TypeScript WGS84 polygon geometry, GeoJSON parsing, and GPX/KML export utilities.
 */

export type LonLat = readonly [lon: number, lat: number]

export type RingRelation = 'inside' | 'intersects' | 'disjoint'

const EARTH_RADIUS_M = 6_371_008.8

function toRad(deg: number): number {
  return (deg * Math.PI) / 180
}

/**
 * Strip XML 1.0 illegal C0 control bytes and escape XML entities.
 */
export function escapeXmlText(raw: string): string {
  return String(raw)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/**
 * Spherical excess geodesic polygon area in square meters (Chamberlain & Duquette).
 */
export function computeGeodesicAreaM2(ring: readonly LonLat[]): number {
  if (ring.length < 3)
    return 0

  const closed = ring[0]![0] === ring[ring.length - 1]![0] && ring[0]![1] === ring[ring.length - 1]![1]
    ? ring
    : [...ring, ring[0]!]
  let total = 0

  for (let i = 0; i < closed.length - 1; i++) {
    const p1 = closed[i]!
    const p2 = closed[i + 1]!
    // The short way round: an edge from 179.5 to -179.5 is 1 degree, not
    // -359, which made a ring across the antimeridian ~360 times too large.
    let dLon = p2[0] - p1[0]
    if (dLon > 180)
      dLon -= 360
    else if (dLon < -180)
      dLon += 360
    total += toRad(dLon) * (2 + Math.sin(toRad(p1[1])) + Math.sin(toRad(p2[1])))
  }

  return Math.abs((total * EARTH_RADIUS_M * EARTH_RADIUS_M) / 2)
}

function orientation(a: LonLat, b: LonLat, c: LonLat): number {
  const val = (b[1] - a[1]) * (c[0] - b[0]) - (b[0] - a[0]) * (c[1] - b[1])
  if (Math.abs(val) < 1e-12)
    return 0

  return val > 0 ? 1 : 2
}

function onSegment(a: LonLat, b: LonLat, c: LonLat): boolean {
  return (
    b[0] <= Math.max(a[0], c[0]) + 1e-12
    && b[0] >= Math.min(a[0], c[0]) - 1e-12
    && b[1] <= Math.max(a[1], c[1]) + 1e-12
    && b[1] >= Math.min(a[1], c[1]) - 1e-12
  )
}

function segmentsIntersect(p1: LonLat, q1: LonLat, p2: LonLat, q2: LonLat): boolean {
  const o1 = orientation(p1, q1, p2)
  const o2 = orientation(p1, q1, q2)
  const o3 = orientation(p2, q2, p1)
  const o4 = orientation(p2, q2, q1)
  if (o1 !== o2 && o3 !== o4)
    return true
  if (o1 === 0 && onSegment(p1, p2, q1))
    return true
  if (o2 === 0 && onSegment(p1, q2, q1))
    return true
  if (o3 === 0 && onSegment(p2, p1, q2))
    return true
  if (o4 === 0 && onSegment(p2, q1, q2))
    return true

  return false
}

/**
 * Returns true if any non-adjacent edges of a polygon ring intersect.
 */
export function hasSelfIntersection(ring: readonly LonLat[]): boolean {
  if (ring.length < 4)
    return false

  const closed = ring[0]![0] === ring[ring.length - 1]![0] && ring[0]![1] === ring[ring.length - 1]![1]
    ? ring
    : [...ring, ring[0]!]
  const edgeCount = closed.length - 1

  for (let i = 0; i < edgeCount; i++) {
    for (let j = i + 2; j < edgeCount; j++) {
      if (i === 0 && j === edgeCount - 1)
        continue
      if (segmentsIntersect(closed[i]!, closed[i + 1]!, closed[j]!, closed[j + 1]!))
        return true
    }
  }

  return false
}

/**
 * Ray-casting point-in-polygon check on a WGS84 ring.
 */
export function pointInRing(point: LonLat, ring: readonly LonLat[]): boolean {
  let inside = false

  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i]![0]
    const yi = ring[i]![1]
    const xj = ring[j]![0]
    const yj = ring[j]![1]
    const intersect = (yi > point[1]) !== (yj > point[1])
      && point[0] < ((xj - xi) * (point[1] - yi)) / ((yj - yi) || 1e-15) + xi
    if (intersect)
      inside = !inside
  }

  return inside
}

/**
 * Classifies whether `inner` lies strictly inside `outer`, intersects it, or is disjoint.
 */
export function ringRelation(inner: readonly LonLat[], outer: readonly LonLat[]): RingRelation {
  if (inner.length < 3 || outer.length < 3)
    return 'disjoint'

  const insideCount = inner.filter(pt => pointInRing(pt, outer)).length

  if (insideCount === inner.length) {
    // Also verify no edge crosses outer boundary.
    const cIn = [...inner, inner[0]!]
    const cOut = [...outer, outer[0]!]

    for (let i = 0; i < cIn.length - 1; i++) {
      for (let j = 0; j < cOut.length - 1; j++) {
        if (segmentsIntersect(cIn[i]!, cIn[i + 1]!, cOut[j]!, cOut[j + 1]!))
          return 'intersects'
      }
    }

    return 'inside'
  }

  if (insideCount > 0)
    return 'intersects'
  if (outer.some(pt => pointInRing(pt, inner)))
    return 'intersects'

  const cIn = [...inner, inner[0]!]
  const cOut = [...outer, outer[0]!]

  for (let i = 0; i < cIn.length - 1; i++) {
    for (let j = 0; j < cOut.length - 1; j++) {
      if (segmentsIntersect(cIn[i]!, cIn[i + 1]!, cOut[j]!, cOut[j + 1]!))
        return 'intersects'
    }
  }

  return 'disjoint'
}

export interface ExportWaypoint {
  name: string
  lat: number
  lon: number
  elevationM?: number
  description?: string
}

export function exportGpx(name: string, waypoints: readonly ExportWaypoint[]): string {
  const safeName = escapeXmlText(name)
  const wptXml = waypoints
    .filter(w => Number.isFinite(w.lat) && Number.isFinite(w.lon))
    .map((w) => {
      const ele = w.elevationM !== undefined && Number.isFinite(w.elevationM) ? `<ele>${w.elevationM}</ele>` : ''
      const desc = w.description ? `<desc>${escapeXmlText(w.description)}</desc>` : ''
      return `  <wpt lat="${w.lat}" lon="${w.lon}"><name>${escapeXmlText(w.name)}</name>${ele}${desc}</wpt>`
    })
    .join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Stacks Maps" xmlns="http://www.topografix.com/GPX/1/1">\n  <metadata><name>${safeName}</name></metadata>\n${wptXml}\n</gpx>\n`
}

export interface ExportKmlPolygon {
  name: string
  description?: string
  outerRing: readonly LonLat[]
  holes?: readonly (readonly LonLat[])[]
}

export function exportKml(documentName: string, polygons: readonly ExportKmlPolygon[]): string {
  const safeDoc = escapeXmlText(documentName)
  const formatRing = (ring: readonly LonLat[]): string => {
    const closed = ring.length > 0 && (ring[0]![0] !== ring[ring.length - 1]![0] || ring[0]![1] !== ring[ring.length - 1]![1])
      ? [...ring, ring[0]!]
      : ring
    return closed.map(([lon, lat]) => `${lon},${lat},0`).join(' ')
  }
  const placemarks = polygons
    .filter(p => p.outerRing.length >= 3)
    .map((p) => {
      const desc = p.description ? `<description>${escapeXmlText(p.description)}</description>` : ''
      const holesXml = (p.holes ?? [])
        .filter(h => h.length >= 3)
        .map(h => `<innerBoundaryIs><LinearRing><coordinates>${formatRing(h)}</coordinates></LinearRing></innerBoundaryIs>`)
        .join('')
      return `    <Placemark><name>${escapeXmlText(p.name)}</name>${desc}<Polygon><outerBoundaryIs><LinearRing><coordinates>${formatRing(p.outerRing)}</coordinates></LinearRing></outerBoundaryIs>${holesXml}</Polygon></Placemark>`
    })
    .join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2">\n  <Document>\n    <name>${safeDoc}</name>\n${placemarks}\n  </Document>\n</kml>\n`
}
