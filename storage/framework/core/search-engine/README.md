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

Rows are indexed on create, update and delete. `buddy search-engine:update` rebuilds every searchable
model's index.

## Testing

```bash
bun test
```

## License

The MIT License (MIT). Please see [LICENSE](https://github.com/stacksjs/stacks/tree/main/LICENSE.md) for more information.
