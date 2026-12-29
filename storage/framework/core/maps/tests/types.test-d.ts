import type {
  BoundingBox,
  FakeGeocodingCall,
  FakeGeocodingDriverOptions,
  GeocodeOptions,
  GeocodingDriverName,
  GeocodingPrecision,
  LatLng,
  LonLat,
  NominatimPrecision,
  ReadonlyBoundingBox,
  RingRelation,
  StructuredAddress,
} from '../src/index'
import { fakeGeocodingDriver, ringRelation } from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

const _bbox: BoundingBox = [-122.5, 37.7, -122.3, 37.8]
const _readonlyBbox: ReadonlyBoundingBox = [-122.5, 37.7, -122.3, 37.8] as const
const _countries = ['US', 'PH'] as const
const _opts: GeocodeOptions = { countries: _countries, bbox: _readonlyBbox }
const _precision: GeocodingPrecision = 'rooftop'
const _driverName: GeocodingDriverName = 'mapshq'
const _fakeOpts: FakeGeocodingDriverOptions = { name: 'test-fake' }
const _driver = fakeGeocodingDriver([], _fakeOpts)

type _PrecisionMatches = Expect<Equal<GeocodingPrecision, NominatimPrecision>>
type _CallsType = Expect<Equal<typeof _driver.calls, readonly FakeGeocodingCall[]>>

const _ring: readonly LonLat[] = [[0, 0], [1, 0], [1, 1]] as const
const _rel = ringRelation(_ring, _ring)
type _RelReturn = Expect<Equal<typeof _rel, RingRelation>>

export function checkFakeCallDiscrimination(call: FakeGeocodingCall): void {
  if (call.operation === 'reverse') {
    type _RevInput = Expect<Equal<typeof call.input, LatLng>>
    const _ok: _RevInput = true
    void _ok
  }
  else if (call.operation === 'verify') {
    type _VerInput = Expect<Equal<typeof call.input, StructuredAddress>>
    const _ok: _VerInput = true
    void _ok
  }
  else {
    type _StrInput = Expect<Equal<typeof call.input, string>>
    const _ok: _StrInput = true
    void _ok
  }
}

export function checkMapsRejections(): void {
  // @ts-expect-error bbox must have 4 coordinates
  const _badBbox: ReadonlyBoundingBox = [-122.5, 37.7, -122.3]
  // @ts-expect-error invalid GeocodingPrecision literal
  const _badPrecision: GeocodingPrecision = 'building'
  // @ts-expect-error invalid GeocodingDriverName literal
  const _badDriver: GeocodingDriverName = 'google'
  // @ts-expect-error invalid RingRelation literal
  const _badRel: RingRelation = 'outside'
  // @ts-expect-error reverse call requires LatLng input, not string
  const _badCall: FakeGeocodingCall = { operation: 'reverse', input: 'Manila', options: {} }
  void [_badBbox, _badPrecision, _badDriver, _badRel, _badCall]
}

void [_bbox, _opts, _precision, _driverName]

type _Checks = [_PrecisionMatches, _CallsType, _RelReturn]
export type { _Checks }
