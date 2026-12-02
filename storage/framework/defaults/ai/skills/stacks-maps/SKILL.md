---
name: stacks-maps
description: Use when geocoding an address, adding address typeahead, reverse geocoding a point, verifying a delivery address, or choosing a geocoding provider (MapsHQ, Nominatim, Photon). Covers @stacksjs/maps (the Geocoder facade and drivers), config/maps.ts, MAPS_DRIVER, and commerce delivery geocoding.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Maps and geocoding

`@stacksjs/maps` geocodes through one contract, whatever the provider:

```ts
import { Geocoder } from '@stacksjs/maps'

const [place] = await Geocoder.search('12320 W Pico Blvd, Los Angeles', { limit: 1 })
const suggestions = await Geocoder.suggest(input, { sessionToken, signal })
const chosen = await Geocoder.retrieve(suggestions[0].id, { sessionToken })
const [here] = await Geocoder.reverse({ lat: 34.0286, lng: -118.4516 })
const address = await Geocoder.verify({ line, city, postalCode, country: 'US' })
```

Results use ts-maps' shapes (`GeocodingResult` with `text`/`center`/`placeType`,
`GeocodingSuggestion`, `VerifiedAddress`). Per-call options override config:
`limit`, `language`, `countries`, `proximity`, `bbox`, `signal`, `sessionToken`.

## Choosing the provider

`config/maps.ts` names the driver, and `MAPS_DRIVER` overrides it, so switching
providers needs no code change:

- `nominatim` (default): no account; search, reverse, verify. One request a
  second and no typeahead, by OpenStreetMap's policy. Set `drivers.nominatim.userAgent`
  to the app's name and a contact.
- `photon`: no account; search, suggest, reverse.
- `mapshq`: all five operations. `buddy hq:connect mapshq` writes `MAPSHQ_KEY`;
  `MAPSHQ_API_URL` points at a non-default API. The key goes in the
  `X-MapsHQ-Key` header, never the URL.

An operation the driver lacks throws `UnsupportedGeocodingOperationError`.
Provider failures throw `GeocodingProviderError` (with `status` and `code`).
"Not found" is an empty array or `null`, never an error.

Show `(await Geocoder.resolve()).driver.attribution` wherever results are shown:
OpenStreetMap's licence requires the credit.

## Commerce

Delivery geocoding (`geocode()` in commerce shipping) resolves its driver from
`config/maps.ts` and keeps its cache and precision floor (`street` by
default). `setGeocodingDriver()` and `nominatimDriver()` remain as
compatibility exports. `fromMapsDriver(driver)` adapts any maps driver.

## Testing

`Geocoder.use(fakeGeocodingDriver(places))` answers every operation from a list
and records calls in `driver.calls`. Call `Geocoder.reset()` afterwards.

## Gotchas

- Do not call Nominatim on every keystroke: use `photon` or `mapshq` for typeahead.
- Pass the same `sessionToken` to MapsHQ `suggest` calls and the `retrieve`
  that ends them: typeahead is billed per session.
- `config/maps.ts` is a framework config file, so an app cannot use `maps` as
  its own config namespace.
