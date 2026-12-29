export { fakeGeocodingDriver } from './drivers/fake'
export type { FakeGeocodingCall, FakeGeocodingDriver, FakeGeocodingDriverOptions, FakePlace } from './drivers/fake'
export { MAPSHQ_API_URL, mapshqDriver } from './drivers/mapshq'
export type { MapsHqDriverOptions } from './drivers/mapshq'
export { nominatimDriver, nominatimPrecision } from './drivers/nominatim'
export type { NominatimDriverOptions, NominatimPrecision } from './drivers/nominatim'
export { photonDriver } from './drivers/photon'
export type { PhotonDriverOptions } from './drivers/photon'
export { GeocodingConfigError, GeocodingProviderError, UnsupportedGeocodingOperationError } from './errors'
export { createGeocoder, Geocoder, geocodingDriverFromConfig } from './geocoder'
export type { Geocoder as GeocoderInstance } from './geocoder'
export { createTtlCache, getJson, serialized } from './http'
export type { GetJsonOptions, TtlCache, TtlCacheOptions } from './http'
export {
  computeGeodesicAreaM2,
  escapeXmlText,
  exportGpx,
  exportKml,
  hasSelfIntersection,
  pointInRing,
  ringRelation,
} from './geometry'
export type { ExportKmlPolygon, ExportWaypoint, LonLat, RingRelation } from './geometry'
export type { MapsConfig, MapsOptions } from '@stacksjs/types'
export type * from './types'
