# Stacks Search Engine

One driver contract (`SearchEngineDriver` in `@stacksjs/types`) over four search engines, plus the
`useSearch` model trait that keeps an index in step with a table.

## Drivers

| Driver | `SEARCH_ENGINE_DRIVER` | Runs on | Notes |
|---|---|---|---|
| Meilisearch (default) | `meilisearch` | one box, or Meilisearch Cloud | needs the optional `meilisearch` package: `bun add meilisearch` |
| Typesense | `typesense` | one box, or Typesense Cloud | plain HTTP, no client package |
| OpenSearch | `opensearch` | AWS managed, or self-hosted | plain HTTP, no client package |
| Algolia | `algolia` | hosted | plain HTTP, no client package |

A feature an engine has no equivalent for throws an error naming the feature, rather than doing nothing.

## Configuration

Everything comes from `.env`, through `config/search-engine.ts`:

```env
SEARCH_ENGINE_DRIVER=typesense   # meilisearch | typesense | opensearch | algolia

MEILISEARCH_HOST=http://127.0.0.1:7700
MEILISEARCH_KEY=masterKey

TYPESENSE_HOST=127.0.0.1
TYPESENSE_PORT=8108
TYPESENSE_PROTOCOL=http          # http | https
TYPESENSE_API_KEY=xyz            # required outside local/development/test

OPENSEARCH_HOST=localhost
OPENSEARCH_PORT=9200
OPENSEARCH_PROTOCOL=http
OPENSEARCH_AUTH=user:password    # basic auth, optional

ALGOLIA_APP_ID=
ALGOLIA_API_KEY=
ALGOLIA_SEARCH_KEY=
```

```ts
// config/search-engine.ts
import type { SearchEngineConfig } from '@stacksjs/types'
import { env } from '@stacksjs/env'

export default {
  driver: env.SEARCH_ENGINE_DRIVER || 'meilisearch',
  typesense: {
    host: env.TYPESENSE_HOST || '127.0.0.1',
    port: env.TYPESENSE_PORT || 8108,
    protocol: env.TYPESENSE_PROTOCOL || 'http',
    apiKey: env.TYPESENSE_API_KEY || '',
  },
} satisfies SearchEngineConfig
```

## Usage

```ts
import { useSearchEngine } from '@stacksjs/search-engine'

const search = useSearchEngine()

await search.addDocuments('products', [
  { id: 1, name: 'Widget', price: 29.99 },
  { id: 2, name: 'Gadget', price: 49.99 },
])

const results = await search.search('products', {
  q: 'widget',
  query_by: 'name', // Typesense needs the fields to search
  filter: { status: 'active' },
  sort: { price: 'asc' },
  limit: 20,
})

results.hits // the documents
```

### Search parameters

`q` (or `query`), `limit` / `offset` (or `perPage` / `page`), `filter` and `sort` mean the same thing on
every driver. Any other key is the engine's own parameter and is sent to it unchanged; arrays become
comma-separated lists:

```ts
await search.search('streets', {
  q: 'haupt',
  query_by: ['name', 'alt_names'],
  query_by_weights: [3, 1],
  prefix: [true, false],
  num_typos: 1,
  drop_tokens_threshold: 0,
  facet_by: 'city',
})
```

A Typesense search whose query string would pass 4,000 characters (a long `filter_by`) is sent as a
POST to `/multi_search` instead of a GET.

### Geo search

`geo` narrows by and orders by distance, on a field declared as a `geopoint` in the schema (see below):

```ts
await search.search('streets', {
  q: 'haupt',
  query_by: 'name',
  filter: { city: 'Berlin' },
  sort_by: '_text_match(buckets: 10):desc', // relevance bucket first, distance within it
  geo: {
    field: 'location',
    near: { lat: 52.52, lng: 13.405 },
    radiusKm: 5,             // only within 5 km
    // box: [south, west, north, east],
    sort: 'asc',             // the default when `near` is given; false to filter only
    precisionKm: 1,          // distances within the same 1 km bucket tie
  },
})

// On a model:
await Street.search('haupt').near('location', { lat: 52.52, lng: 13.405 }, { radiusKm: 5 }).get()
```

The geo filter is ANDed with the caller's filter, and the distance sort goes after the caller's sort
rules. The distance in metres is on `hit._meta.geoDistanceMeters`.

| | radius | box | sort | `precisionKm` |
|---|---|---|---|---|
| Typesense | yes | yes | asc / desc | yes |
| Meilisearch | yes | yes | asc / desc | no |
| Algolia | yes | yes (not with a radius) | asc only | yes (`aroundPrecision`) |
| OpenSearch | yes | yes | asc / desc | no |

Meilisearch reads coordinates from `_geo` and Algolia from `_geoloc`, whatever field is named.
Anything a driver cannot do throws `SearchFeatureUnsupportedError` (with `driver` and `feature`)
instead of being ignored; `driver.capabilities` lists it up front.

### Multi-search

Several searches in one round trip. `common` parameters apply to each search; a search's own win.
Results come back in request order, one entry per search:

```ts
const controller = new AbortController() // cancel when a newer keystroke supersedes this one

const { results } = await search.multiSearch(
  [
    { index: 'places', q: 'alex', query_by: 'name' },
    { index: 'streets', q: 'alex', query_by: 'name,alt_names', geo: { field: 'location', near } },
  ],
  { limit: 5, num_typos: 1 },
  { signal: controller.signal },
)

for (const result of results) {
  if (result.error) console.warn(result.index, result.error.message)
  else console.log(result.index, result.hits)
}

// One list ranked across every search:
const { union } = await search.multiSearch(searches, { limit: 10 }, { union: true })
```

| | transport | one failure isolated | `union` |
|---|---|---|---|
| Typesense | `POST /multi_search` (50 searches per request by default, `limit_multi_searches`) | yes | yes |
| Meilisearch | `POST /multi-search`, federated for `union` | no: every entry carries the error | yes |
| Algolia | multi-index `queries` | no: every entry carries the error | no |
| OpenSearch | `_msearch` | yes | no |

An aborted request rejects with the `AbortError` from `fetch`.

### Search keys

Hand a browser or a tenant a key that can only search, instead of the admin key or a proxy:

```ts
// Once, server side: a search-only parent key on the engine. `value` is returned once; store it as a secret.
const parent = await search.createSearchKey({ indexes: ['streets'], description: 'tenant search' })

// Per tenant or per session: a scoped key derived from the parent, locally, with no request.
const key = await search.createScopedSearchKey(parent.value, {
  filter: { tenant_id: 42 },     // ANDed into every search; the holder cannot lift it
  expiresAt: new Date(Date.now() + 3600_000),
})

// Or from a model:
const tenantKey = await Street.scopedSearchKey({ tenantId: 42 }, { parentKey: parent.value })

await search.listSearchKeys()      // ids, descriptions, prefixes; never the secrets
await search.revokeSearchKey(parent.id)
```

How it holds up: the scoped key carries its restrictions signed with HMAC-SHA256 under the parent key,
and the engine verifies the signature and enforces them on every request, so changing the embedded
filter invalidates the key. A scoped key is never stored on the engine, so it cannot be revoked by
itself: revoke the parent (which ends every key derived from it) or give it a short `expiresAt`. The
parent must be search-only. Keys are returned to the caller and never logged.

| | parent keys | scoped keys |
|---|---|---|
| Typesense | `/keys` | embedded `filter_by`, `expires_at`, `limit_multi_searches` |
| Meilisearch | `/keys` | tenant tokens (JWT); pass `parentKeyId` (the parent's uid, `parent.id`) |
| Algolia | `/1/keys` | secured API keys (`filters`, `validUntil`, `restrictIndices`) |
| OpenSearch | unsupported (security plugin) | unsupported |

### Hit metadata

Each hit is the stored document. What the engine reported about it is on `hit._meta`:

```ts
const { hits, facetCounts, groups } = await search.search('streets', { q: 'haupt', query_by: 'name' })

hits[0]._meta?.textMatch          // Typesense text_match score
hits[0]._meta?.textMatchInfo      // its breakdown (best_field_score, tokens_matched, ...)
hits[0]._meta?.geoDistanceMeters  // { location: 120 } when sorted by a geo field
hits[0]._meta?.highlights         // highlighted snippets
hits[0]._meta?.raw                // the engine's whole per-hit envelope, minus the document
facetCounts                       // [{ field, counts: [{ value, count }], stats }] with facet_by
groups                            // [{ groupKey, found, hits }] with group_by
```

Drivers whose engine has no equivalent leave these undefined.

`useSearchEngine()` is usable straight away: its methods wait for the app's config and the selected
driver. Call `await searchEngineReady()` first if you need the synchronous `client()`.

### On a model

```ts
defineModel({
  name: 'Product',
  traits: {
    useSearch: {
      searchable: ['name', 'description'],
      filterable: ['category', 'status'],
      sortable: ['price', 'created_at'],
      displayable: ['id', 'name', 'price'],
    },
  },
})

const page = await Product.search('widget')
  .where({ status: 'active' })
  .with({ sort: { price: 'asc' } })
  .paginate(10, 1) // { hits, total, page, perPage }
```

The model's `searchable` list is sent as `query_by` unless you pass your own.

### Declaring the index schema

Without a schema, Typesense and OpenSearch infer field types from the first documents written: a
`[lat, lng]` pair becomes `float[]` (never a geopoint), every `filterable` field becomes a facet, and
there is no way to keep a display-only field out of the index. Declare the schema when any of that
matters:

```ts
useSearch: {
  searchable: ['name', 'city'],
  displayable: ['label'],
  schema: {
    fields: [
      { name: 'name', type: 'string' },
      { name: 'city', type: 'string' },
      { name: 'location', type: 'geopoint' },
      { name: 'label', type: 'string', index: false, optional: true }, // stored, not indexed
      { name: 'kind', type: 'string', facet: true },                  // facets only when declared
      { name: 'rank', type: 'int32' },
    ],
    defaultSortingField: 'rank',
    tokenSeparators: ['-', '/'],
    symbolsToIndex: ['&'],
  },
}
```

The same shape goes to `createIndex(name, { schema })`. Typesense creates the collection from it
verbatim and never infers or patches its fields afterwards; an existing collection is left as it is
(build a new one to change it). An invalid schema (unknown type, duplicate field, a default sorting
field that is not numeric or is optional) is refused before anything is sent, with the field named.
Meilisearch maps it to settings (indexed text is searchable, facets filterable, `sort` fields sortable,
a geopoint becomes `_geo`, separators become `separatorTokens` / `nonSeparatorTokens`); OpenSearch to
index mappings. What an engine cannot express is logged at debug level.

Rows are indexed on create, update and delete. `buddy search-engine:update` rebuilds every searchable
model's index.

## Synonyms, curation and presets

```ts
await search.updateSynonyms('streets', { st: ['street', 'strasse'], ave: ['avenue'] })

// Pin and hide results for a query:
await search.upsertCuration('streets', { id: 'main-st', query: 'main street', pin: [{ id: '42', position: 1 }], hide: ['7'] })
await search.listCurations('streets')
await search.deleteCuration('streets', 'main-st')

// Store search parameters once, apply them by name (explicit parameters still win):
await search.upsertPreset('street_typeahead', { queryBy: ['name', 'alt_names'], prefix: [true, false], num_typos: 1, limit: 8 })
await search.search('streets', { q: 'haupt', preset: 'street_typeahead' })
```

Typesense 30 moved synonyms and overrides out of collections into synonym sets and curation sets
(#3552 records the release notes). The driver reads the server version once from `/debug`. On 30 and
later it keeps an index's synonyms in the set `<index>_synonyms_index` and its curation rules in
`<index>_curations_index`, the names Typesense's upgrade migration gives existing definitions, and
links both to the collection (keeping any other linked sets). Repointing an alias carries those links
to the new collection. Servers before 30 use the per-collection `synonyms` and `overrides` routes.

Typesense has no index-level ranking rules, typo tolerance, distinct attribute or faceting settings:
they are search parameters (`sort_by`, `num_typos`, `group_by`, `facet_by`, ...). Their setters
therefore throw `SearchFeatureUnsupportedError`; pass the parameters per search, or store them in a
preset. Curation and presets are Typesense-only here (`capabilities.curation` / `.presets`).

## Bulk import

```ts
// Any async iterable of documents, or a byte stream of newline-delimited JSON:
const result = await search.importDocuments('streets', jsonlFileStream('streets.jsonl.zst'), {
  batchSize: 1000,         // documents per request
  concurrency: 4,          // requests in flight; memory holds at most this many batches
  action: 'upsert',        // create | upsert | update | emplace
  failureLogPath: 'failures.ndjson',
  onProgress: ({ imported, failed }) => {},
})
result // { imported, failed, failureSample: [{ line, id, error }], failureLogPath }
```

```bash
buddy search:import streets streets.jsonl.zst --concurrency 4 --failures failures.ndjson
```

The source is read only as fast as batches are accepted, so memory stays flat however large the
file. The collection is checked once per import. Every line Typesense answers is read: refused
documents and unparsable lines are counted exactly, the first 20 kept in `failureSample`, and all of
them written to `failureLogPath` when given. A node that answers 503 or 429 under write pressure is
retried with backoff. `.jsonl`, `.ndjson`, and either compressed with zstd (`.zst`) or gzip (`.gz`).
`addDocuments` is the same path for an array, and still throws on any refusal. Typesense only;
the other drivers throw `SearchFeatureUnsupportedError` and keep `addDocuments`.

`Model.makeAllSearchable()` reads the table in keyset pages (`WHERE id > ? ORDER BY id LIMIT n`),
so a rebuild costs the same per page on row 10 million as on row 1, for integer and UUID keys alike.

## Zero-downtime reindexing

```bash
buddy search:reindex Street --swap                    # build streets_<timestamp>, verify, point the alias at it
buddy search:reindex Street --swap --keep-previous    # keep the old collection for rollback
buddy search:alias                                    # list aliases
buddy search:alias streets streets_20261130T...       # point the alias back (rollback)
```

`--swap` creates a new versioned collection from the model's declared schema, imports every row into
it, checks the engine's document count against what was imported, and only then points the alias
(the model's index name) at it. Searches go through the alias, so they see the old collection, whole,
until the instant they see the new one, whole. If the import or the count check fails, the alias is
left alone and the new collection dropped. The previous collection is dropped after the switch unless
`--keep-previous` is given.

- Both collections exist during the build: the engine needs memory for two copies of the index.
- The first `--swap` of an index that is still a plain collection needs `--replace-collection`, which
  drops it and creates the alias in its place (searches fail for that moment); later swaps are atomic.
- Rows written while the build runs go to the live collection through the alias. A row changed after
  the build has read it reaches the new collection on its next save, or on the next reindex.
- Aliases: Typesense and OpenSearch. Meilisearch (`swapIndexes`) and Algolia (`moveIndex`) have no
  aliases, so their alias calls and `--swap` throw `SearchFeatureUnsupportedError`.

The driver calls are `upsertAlias(alias, index)`, `getAlias(alias)`, `listAliases()` and
`deleteAlias(alias)`; `swapReindex(driver, { alias, schema, importInto })` is the flow itself.

## Health and metrics

```ts
await search.health()            // { ok: true } or { ok: false, detail: 'HTTP 503 (still loading or not ready)' }
await search.health({ timeoutMs: 500 })
await search.metrics()           // { memoryBytes, diskBytes, documents, indexes: [{ name, documents }], raw }
```

`health()` never throws and never waits past its timeout (2 s by default). A Typesense node still loading
its index from disk reports `ok: false` until it can serve. `metrics()` reports Typesense's resident
memory and disk (`/metrics.json`), Meilisearch's database size (`/stats`), OpenSearch's heap and store
size (`_cluster/stats`), and document counts everywhere; `raw` keeps the engine's own responses.

For an application health check, `searchEngineHealthProbe(() => searchEngineReady())` returns the
`{ name, run }` probe `runHealthProbes` takes.

```bash
buddy search:status          # health, memory, disk and documents per index; exits 1 when unhealthy
buddy search:status --json
```

## Testing

```bash
bun test
```

## License

The MIT License (MIT). Please see [LICENSE](https://github.com/stacksjs/stacks/tree/main/LICENSE.md) for more information.
