/**
 * **Maps Options** (`config/maps.ts`, stacksjs/stacks#3564)
 *
 * Which geocoding driver `@stacksjs/maps` uses, its options, and the tiles a
 * map on the page loads. Switch providers here (or with `MAPS_DRIVER`), with
 * no code change.
 */
export interface MapsOptions {
  /**
   * The geocoding driver: `mapshq` (every operation, needs `MAPSHQ_KEY`),
   * `nominatim` (no account, one request a second, no typeahead) or `photon`
   * (no account, typeahead, no verify).
   * @default 'nominatim'
   */
  driver: 'mapshq' | 'nominatim' | 'photon' | (string & {})
  /** Searched within when a call names no countries. ISO 3166-1 alpha-2. */
  country?: string
  /** Results are labelled in this language when a call names none. BCP 47. */
  language?: string
  drivers?: {
    /** `key` defaults to `MAPSHQ_KEY`, `url` to `MAPSHQ_API_URL` or `https://api.mapshq.org`. */
    mapshq?: { key?: string, url?: string }
    /** `userAgent` should name the app and a contact, as Nominatim's policy asks. */
    nominatim?: { url?: string, userAgent?: string }
    photon?: { url?: string }
  }
  /** For a map on the page: the vector tiles and style it loads. */
  tiles?: { url?: string, style?: string }
}

export type MapsConfig = Partial<MapsOptions>
