---
name: stacks-search-engine
description: Use when implementing search in Stacks - full-text search with Meilisearch or Algolia backends, document indexing, search settings management, the useSearch model trait for automatic indexing, or search driver configuration. Covers @stacksjs/search-engine and config/search-engine.ts.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Search Engine

Full-text search integration with Meilisearch, Algolia, Typesense, and
OpenSearch drivers.

## Key Paths
- Core package: `storage/framework/core/search-engine/src/`
- Configuration: `config/search-engine.ts`

## Search Driver Factory

```typescript
import {
  flushModelDocuments,
  useAlgolia,
  useMeilisearch,
  useOpensearch,
  useSearchEngine,
  useTypesense,
} from '@stacksjs/search-engine'

const search = useSearchEngine()       // default driver
const algolia = await useAlgolia()            // Algolia client
const meili = await useMeilisearch()          // Meilisearch client
const openSearch = await useOpensearch()       // OpenSearch driver
const typesense = await useTypesense()         // Typesense driver
```

## Document Operations

```typescript
// Index documents
await search.addDocuments('products', [
  { id: 1, name: 'Widget', description: 'A useful widget', price: 29.99 },
  { id: 2, name: 'Gadget', description: 'A cool gadget', price: 49.99 }
])

// Search
const results = await search.search('products', { q: 'widget', limit: 20, filter: { status: 'active' } })

// From a model with the useSearch trait (the usual call)
const hits = await Product.search('widget').where({ status: 'active' }).get()

// List indexes
const indexes = await search.listAllIndexes()

// Get/update settings
const settings = await search.getSettings('products')
await search.updateSettings('products', {
  searchableAttributes: ['name', 'description'],
  filterableAttributes: ['price', 'category'],
  sortableAttributes: ['price', 'created_at']
})

// Flush all documents
await flushModelDocuments('Product')
```

## Model Integration (useSearch Trait)

Models with `useSearch` trait are automatically indexed:

```typescript
defineModel({
  name: 'Product',
  traits: {
    useSearch: {
      displayable: ['name', 'description', 'price'],
      searchable: ['name', 'description'],
      sortable: ['name', 'price', 'created_at'],
      filterable: ['category', 'status', 'price']
    }
  }
})
```

## CLI Commands

```bash
buddy search-engine:update                    # index all searchable models
buddy search-engine:update --model Product    # index specific model
buddy search-engine:update --flush            # flush before re-indexing
buddy search-engine:update --settings         # update search settings only
buddy search-engine:settings                  # list current settings
buddy search-engine:settings --model Product  # settings for specific model
buddy search:status                           # health, memory, documents per index; non-zero when unhealthy
```

## Driver Comparison

| Feature | Meilisearch | Algolia | Typesense | OpenSearch |
|---------|-------------|---------|-----------|------------|
| Self-hosted | Yes | No | Yes | Yes |
| Managed option | Yes | Yes | Yes | Yes |
| Model lifecycle indexing | Yes | Yes | Yes | Yes |

## config/search-engine.ts

```typescript
{ driver: env.SEARCH_ENGINE_DRIVER || 'meilisearch' }  // 'meilisearch' | 'algolia' | 'opensearch' | 'typesense'
```

Environment variables: `SEARCH_ENGINE_DRIVER`; `MEILISEARCH_HOST`, `MEILISEARCH_KEY`;
`TYPESENSE_HOST`, `TYPESENSE_PORT`, `TYPESENSE_PROTOCOL`, `TYPESENSE_API_KEY`;
`OPENSEARCH_HOST`, `OPENSEARCH_PORT`, `OPENSEARCH_PROTOCOL`, `OPENSEARCH_AUTH`;
`ALGOLIA_APP_ID`, `ALGOLIA_API_KEY`, `ALGOLIA_SEARCH_KEY`. Drivers read them through
`config.searchEngine`, never `process.env`.

## Gotchas
- Default driver is `meilisearch` - set `SEARCH_ENGINE_DRIVER` to change it
- A selected driver must implement the complete `SearchEngineDriver` surface; never satisfy the type with an empty cast
- `useSearch` trait determines which model fields are indexed
- `displayable` controls which fields appear in search results
- `searchable` controls which fields are queried during search
- `filterable` enables faceted filtering on those fields
- `sortable` enables sorting by those fields
- Use `buddy search-engine:update --flush` for full re-index
- Meilisearch requires a running Meilisearch server
- Algolia requires API keys from your Algolia dashboard
- Settings updates don't re-index - run `search-engine:update` after changes
- Bulk reindex, flush and settings updates use the schema's model scope: application models override defaults, nested models are included, and framework defaults are a fallback unless explicitly enabled. Maintenance commands exit nonzero on provider errors.
- Model reindexing pages by primary key (keyset: `WHERE pk > last ORDER BY pk LIMIT n`), never OFFSET. Query, projection and provider failures propagate without retrying the entire table through `all()`; a model with no query builder is loaded whole only when it has at most 10,000 rows.
- Large non-model data: `buddy search:import <index> <file.jsonl[.zst]>` / `importDocuments()` stream with bounded memory (Typesense).
- Zero-downtime rebuilds: `buddy search:reindex <Model> --swap` (Typesense, OpenSearch aliases); roll back with `buddy search:alias`.


## Readiness and driver boundaries

For local Typesense use the project-scoped Pantry service: `pantry start typesense`
and `pantry enable typesense` for auto-start. Read its assigned API port from
`pantry services:ports`; another checkout may own 8108. Set the application's
`TYPESENSE_PORT` to that port and pass the same `TYPESENSE_API_KEY` to Pantry and
the app. The service binds to loopback. Do not start a second untracked server or
share another application's data directory.

Search actions initialize the normal framework globals before evaluating model
batch projections. `search-engine:update` without a model selects all enabled
searchable models; an unknown or non-searchable model fails. Settings listing
without a selector follows the same native scope, including nested/package
models. Feature-disabled framework models are omitted. CLI argument boundaries,
including explicit empty values, are preserved across the action subprocess.

`useSearchEngine()` returns a synchronous deferred proxy whose async methods
wait for configuration and driver loading. The provider factories return promises
and require await. Use `await searchEngineReady()` before reading synchronous
client/resetClient members. This avoids capturing framework default config before
overridesReady settles.

Every driver implements SearchEngineDriver, but setting/collection schemas differ.
Typesense needs explicit schema handling for model field types and settings;
read its driver/schema tests before translating Meilisearch filters unchanged.
Lifecycle indexing errors are surfaced through the framework's search handling;
an external index is not a transactional substitute for the model database.
Read the source path used by your write before assuming bulk raw SQL auto-indexes.

Source: `storage/framework/core/search-engine/src/index.ts`,
`documents.ts` and `drivers/`. Retained tests:
`early-proxy.test.ts`, `driver-contract.test.ts`,
`document-errors.test.ts` and `typesense-schema.test.ts`.
