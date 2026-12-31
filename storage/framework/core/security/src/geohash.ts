/**
 * Pure-TypeScript Geohash Encoder, Decoder & 8-Neighbor Calculator.
 *
 * Enables privacy-preserving spatial bucketing (e.g. precision-5 ~4.9 km cells)
 * so regional advisory feeds share neighborhood alerts without storing or
 * revealing exact home, barn, or parcel coordinates.
 */

const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz'

export function encodeGeohash(latitude: number, longitude: number, precision: number = 5): string {
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    throw new RangeError(`Geohash latitude must be finite and within [-90, 90] (got ${latitude})`)
  }

  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw new RangeError(`Geohash longitude must be finite and within [-180, 180] (got ${longitude})`)
  }

  if (!Number.isFinite(precision)) {
    throw new RangeError(`Geohash precision must be finite (got ${precision})`)
  }

  const safePrec = Math.max(1, Math.min(12, Math.floor(precision)))
  let minLat = -90
  let maxLat = 90
  let minLon = -180
  let maxLon = 180
  let isLon = true
  let bit = 0
  let ch = 0
  let hash = ''

  while (hash.length < safePrec) {
    if (isLon) {
      const mid = (minLon + maxLon) / 2

      if (longitude >= mid) {
        ch = (ch << 1) | 1
        minLon = mid
      }
      else {
        ch = ch << 1
        maxLon = mid
      }
    }
    else {
      const mid = (minLat + maxLat) / 2

      if (latitude >= mid) {
        ch = (ch << 1) | 1
        minLat = mid
      }
      else {
        ch = ch << 1
        maxLat = mid
      }
    }

    isLon = !isLon
    bit += 1

    if (bit === 5) {
      hash += BASE32[ch]!
      bit = 0
      ch = 0
    }
  }

  return hash
}

export function decodeGeohash(hash: string): {
  latitude: number
  longitude: number
  latError: number
  lonError: number
} {
  if (typeof hash !== 'string') {
    throw new RangeError('Geohash must be a non-empty string')
  }
  const clean = hash.trim().toLowerCase()
  if (clean.length === 0) {
    throw new RangeError('Geohash must be a non-empty string')
  }

  let minLat = -90
  let maxLat = 90
  let minLon = -180
  let maxLon = 180
  let isLon = true

  for (const char of clean) {
    const idx = BASE32.indexOf(char)
    if (idx === -1) {
      throw new RangeError(`Invalid geohash character "${char}"`)
    }

    for (let mask = 16; mask > 0; mask >>= 1) {
      if (isLon) {
        const mid = (minLon + maxLon) / 2
        if (idx & mask)
          minLon = mid
        else
          maxLon = mid
      }
      else {
        const mid = (minLat + maxLat) / 2
        if (idx & mask)
          minLat = mid
        else
          maxLat = mid
      }

      isLon = !isLon
    }
  }

  return {
    latitude: (minLat + maxLat) / 2,
    longitude: (minLon + maxLon) / 2,
    latError: (maxLat - minLat) / 2,
    lonError: (maxLon - minLon) / 2,
  }
}

export function geohashNeighbors(hash: string): string[] {
  const clean = hash.trim().toLowerCase()
  if (!clean)
    return []

  const { latitude, longitude, latError, lonError } = decodeGeohash(clean)
  const stepLat = latError * 2
  const stepLon = lonError * 2
  const cells = new Set<string>()

  for (const dLat of [-stepLat, 0, stepLat]) {
    for (const dLon of [-stepLon, 0, stepLon]) {
      const lat = Math.max(-89.9999, Math.min(89.9999, latitude + dLat))
      let lon = longitude + dLon
      if (lon > 180)
        lon -= 360
      if (lon < -180)
        lon += 360
      cells.add(encodeGeohash(lat, lon, clean.length))
    }
  }

  return [...cells]
}
