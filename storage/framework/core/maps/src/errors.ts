import type { GeocodingOperation } from './types'

/** The driver does not offer this operation (Nominatim has no typeahead, Photon no verify). */
export class UnsupportedGeocodingOperationError extends Error {
  constructor(public readonly driver: string, public readonly operation: GeocodingOperation) {
    super(`The ${driver} geocoding driver does not support ${operation}(). Choose a driver that does in config/maps.ts (MapsHQ supports every operation).`)
    this.name = 'UnsupportedGeocodingOperationError'
  }
}

/** The provider answered with an error, or not at all. "Not found" is an empty answer, never this. */
export class GeocodingProviderError extends Error {
  constructor(public readonly driver: string, message: string, public readonly status?: number, public readonly code?: string) {
    super(`[${driver}] ${message}`)
    this.name = 'GeocodingProviderError'
  }
}

/** The configured driver is unknown, or misses what it needs (a key). */
export class GeocodingConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GeocodingConfigError'
  }
}
