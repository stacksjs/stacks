const ENGINE_NAMES: Record<string, string> = {
  algolia: 'Algolia',
  collection: 'Collection (in-memory)',
  database: 'Database',
  meilisearch: 'Meilisearch',
  null: 'Null',
  opensearch: 'OpenSearch',
  typesense: 'Typesense',
}

/**
 * A feature the selected engine has no equivalent for.
 *
 * Thrown instead of ignoring the request: a geo filter that is silently
 * dropped returns results from the whole world, which looks like a working
 * search. `driver` and `feature` let a caller that can degrade do so
 * deliberately; `driver.capabilities` says up front what will throw.
 */
export class SearchFeatureUnsupportedError extends Error {
  readonly code = 'SEARCH_FEATURE_UNSUPPORTED' as const

  constructor(
    public readonly driver: string,
    public readonly feature: string,
    hint = '',
  ) {
    super(`[search/${driver}] ${feature} is not supported by ${ENGINE_NAMES[driver] ?? driver}.${hint ? ` ${hint}` : ''}`)
    this.name = 'SearchFeatureUnsupportedError'
  }
}

export function unsupportedFeature(driver: string, feature: string, hint = ''): never {
  throw new SearchFeatureUnsupportedError(driver, feature, hint)
}
