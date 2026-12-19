import { describe, expect, it } from 'bun:test'
import {
  computeGeodesicAreaM2,
  escapeXmlText,
  exportGpx,
  exportKml,
  hasSelfIntersection,
  pointInRing,
  ringRelation,
} from '../src/geometry'

describe('@stacksjs/maps pure WGS84 geometry & GPX/KML export', () => {
  it('computes geodesic area, self-intersection, ring containment, and XML-safe GPX/KML', () => {
    const outer = [
      [5.0, 52.0],
      [5.01, 52.0],
      [5.01, 52.01],
      [5.0, 52.01],
    ] as const
    const inner = [
      [5.002, 52.002],
      [5.008, 52.002],
      [5.008, 52.008],
      [5.002, 52.008],
    ] as const
    const bowtie = [
      [0, 0],
      [1, 1],
      [1, 0],
      [0, 1],
    ] as const

    expect(computeGeodesicAreaM2(outer)).toBeGreaterThan(700_000)
    expect(hasSelfIntersection(outer)).toBe(false)
    expect(hasSelfIntersection(bowtie)).toBe(true)
    expect(pointInRing([5.005, 52.005], outer)).toBe(true)
    expect(ringRelation(inner, outer)).toBe('inside')

    expect(escapeXmlText('Bad\x00\x0B<tag>&')).toBe('Bad&lt;tag&gt;&amp;')
    const gpx = exportGpx('Route\x00A', [{ name: 'Gate & 1', lat: 52.0, lon: 5.0 }])
    expect(gpx).toContain('<name>RouteA</name>')
    expect(gpx).toContain('Gate &amp; 1')

    const kml = exportKml('Parcels', [{ name: 'North', outerRing: outer, holes: [inner] }])
    expect(kml).toContain('<Placemark>')
    expect(kml).toContain('<innerBoundaryIs>')
  })
})
