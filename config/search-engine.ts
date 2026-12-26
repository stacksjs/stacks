import type { SearchEngineConfig } from '@stacksjs/types'
import { env } from '@stacksjs/env'

/**
 * **Search Engine Options**
 *
 * This configuration defines all of your search engine options. Because Stacks is fully-typed,
 * you may hover any of the options below and the definitions will be provided. In case
 * you have any questions, feel free to reach out via Discord or GitHub Discussions.
 *
 * Every connection setting comes from `.env`, so switching engines is a matter of
 * setting `SEARCH_ENGINE_DRIVER` and that engine's keys.
 */
export default {
  driver: env.SEARCH_ENGINE_DRIVER || 'meilisearch',

  meilisearch: {
    host: env.MEILISEARCH_HOST || 'http://127.0.0.1:7700',
    apiKey: env.MEILISEARCH_KEY || '',
  },

  typesense: {
    host: env.TYPESENSE_HOST || '127.0.0.1',
    port: env.TYPESENSE_PORT || 8108,
    protocol: env.TYPESENSE_PROTOCOL || 'http',
    apiKey: env.TYPESENSE_API_KEY || '',
  },

  zigSearch: {
    mode: env.ZIG_SEARCH_MODE || 'server',
    url: env.ZIG_SEARCH_URL || env.SEARCHHQ_POOL_URL || (env.SEARCHHQ_KEY && !env.ZIG_SEARCH_HOST ? 'https://pool.searchhq.org' : ''),
    host: env.ZIG_SEARCH_HOST || '127.0.0.1',
    port: env.ZIG_SEARCH_PORT || 8108,
    protocol: env.ZIG_SEARCH_PROTOCOL || 'http',
    apiKey: env.ZIG_SEARCH_API_KEY || env.SEARCHHQ_KEY || '',
    namespace: env.ZIG_SEARCH_NAMESPACE || '',
    dataDir: env.ZIG_SEARCH_DATA_DIR || '',
  },

  opensearch: {
    host: env.OPENSEARCH_HOST || 'localhost',
    port: env.OPENSEARCH_PORT || 9200,
    protocol: env.OPENSEARCH_PROTOCOL || 'http',
    auth: env.OPENSEARCH_AUTH || '',
  },

  algolia: {
    appId: env.ALGOLIA_APP_ID || '',
    apiKey: env.ALGOLIA_API_KEY || '',
    searchOnlyApiKey: env.ALGOLIA_SEARCH_KEY || '',
  },
} satisfies SearchEngineConfig
