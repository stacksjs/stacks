/**
 * The geocoding contract (stacksjs/stacks#3564). The result shapes are
 * ts-maps' (`GeocodingResult`, `GeocodingSuggestion`, `VerifiedAddress`), so
 * what a server geocodes and what a ts-maps map shows are the same values.
 */

export interface LatLng {
  lat: number
  lng: number
}

export type PlaceType = 'country' | 'region' | 'district' | 'postcode' | 'place' | 'address' | 'poi'

/** `[west, south, east, north]`. */
export type BoundingBox = [west: number, south: number, east: number, north: number]

/** Readonly `[west, south, east, north]` bounds accepted by geocode queries. */
export type ReadonlyBoundingBox = readonly [west: number, south: number, east: number, north: number]

export type GeocodingPrecision = 'rooftop' | 'street' | 'postal' | 'locality' | 'unknown'

export type GeocodingDriverName = 'mapshq' | 'nominatim' | 'photon'

/** A place a geocoder found. */
export interface GeocodingResult {
  /** The display label. */
  text: string
  center: LatLng
  /** `[west, south, east, north]`. */
  bbox?: BoundingBox
  placeType?: PlaceType
  /**
   * What the provider adds. Drivers that can tell put `precision` here:
   * `'rooftop' | 'street' | 'postal' | 'locality' | 'unknown'`.
   */
  properties?: Record<string, unknown>
  /** 0 to 1. */
  relevance?: number
}

/** A typeahead answer: enough for a list, with an `id` that `retrieve` turns into a result. */
export interface GeocodingSuggestion {
  id: string
  text: string
  secondaryText?: string
  placeType?: PlaceType
  center?: LatLng
  properties?: Record<string, unknown>
}

/** An address as a form collects it. */
export interface StructuredAddress {
  line: string
  city: string
  postalCode: string
  region?: string
  /** ISO 3166-1 alpha-2. */
  country?: string
}

export type AddressConfidence = 'rooftop' | 'interpolated' | 'street'

/** An address a provider confirmed exists, and where. */
export interface VerifiedAddress {
  line: string
  city: string
  postalCode: string
  latitude: number
  longitude: number
  /** The driver that verified it. */
  source: string
  confidence: AddressConfidence
  region?: string
  country?: string
}

/** Options every operation takes. Request-scoped: they override `config/maps.ts` for one call. */
export interface GeocodeOptions {
  /** Results wanted. @default 5 */
  limit?: number
  /** BCP 47, e.g. `en` or `de`. */
  language?: string
  /** ISO 3166-1 alpha-2 codes to search within. */
  countries?: readonly string[]
  /** Rank results near this point first. */
  proximity?: LatLng
  /** `[west, south, east, north]` to search within. */
  bbox?: ReadonlyBoundingBox
  /** Abort the request. */
  signal?: AbortSignal
  /** Groups one typing session's suggestions with the retrieve that ends it (hosted providers bill by session). */
  sessionToken?: string
}

export type GeocodingOperation = 'search' | 'suggest' | 'retrieve' | 'reverse' | 'verify'

/**
 * A geocoding provider. Every operation is optional: a driver that lacks one
 * leaves it out, and the `Geocoder` answers a call to it with
 * `UnsupportedGeocodingOperationError`.
 */
export interface GeocodingDriver {
  readonly name: string
  /** The credit the provider's terms require wherever its results are shown. */
  readonly attribution?: string
  search?: (query: string, options: GeocodeOptions) => Promise<GeocodingResult[]>
  suggest?: (query: string, options: GeocodeOptions) => Promise<GeocodingSuggestion[]>
  retrieve?: (id: string, options: GeocodeOptions) => Promise<GeocodingResult | null>
  reverse?: (point: LatLng, options: GeocodeOptions) => Promise<GeocodingResult[]>
  verify?: (address: StructuredAddress, options: GeocodeOptions) => Promise<VerifiedAddress | null>
}
