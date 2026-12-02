# @stacksjs/maps

Geocoding for Stacks apps: one driver contract, `config/maps.ts` to choose a
provider, and drivers for MapsHQ, Nominatim and Photon.

```ts
import { Geocoder } from '@stacksjs/maps'

const [place] = await Geocoder.search('12320 W Pico Blvd, Los Angeles')
const suggestions = await Geocoder.suggest('12320 W Pi', { sessionToken, signal })
const chosen = await Geocoder.retrieve(suggestions[0].id, { sessionToken })
const [here] = await Geocoder.reverse({ lat: 34.0286, lng: -118.4516 })
const address = await Geocoder.verify({ line: '12320 W Pico Blvd', city: 'Los Angeles', postalCode: '90064', country: 'US' })
```

Results use ts-maps' shapes (`GeocodingResult`, `GeocodingSuggestion`,
`VerifiedAddress`), so a server's answer can go straight to a ts-maps map.

| Driver | search | suggest | retrieve | reverse | verify | Needs |
|---|---|---|---|---|---|---|
| `nominatim` (default) | yes | no | no | yes | yes | nothing; one request a second |
| `photon` | yes | yes | no | yes | no | nothing |
| `mapshq` | yes | yes | yes | yes | yes | `MAPSHQ_KEY` (`buddy hq:connect mapshq`) |

An operation the driver lacks throws `UnsupportedGeocodingOperationError`.
A provider error throws `GeocodingProviderError` with its status. "Not found"
is an empty answer, not an error.

For tests, `Geocoder.use(fakeGeocodingDriver(places))` answers every operation
from a list and records each call. `Geocoder.reset()` goes back to config.
