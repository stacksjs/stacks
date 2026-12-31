import type { SearchEngineDriver } from '@stacksjs/types'
import { overridesReady, searchEngine } from '@stacksjs/config'

export type SearchDriver = 'meilisearch' | 'algolia' | 'opensearch' | 'typesense' | 'zig-search' | 'database' | 'collection' | 'null'

function importDriverModule(driver: string | undefined) {
  if (driver === 'algolia') return import('./drivers/algolia.ts')
  if (driver === 'opensearch') return import('./drivers/opensearch.ts')
  if (driver === 'typesense') return import('./drivers/typesense.ts')
  if (driver === 'zig-search') return import('./drivers/zig-search.ts')
  if (driver === 'database') return import('./drivers/database.ts')
  if (driver === 'collection') return import('./drivers/collection.ts')
  if (driver === 'null') return import('./drivers/null.ts')

  return import('./drivers/meilisearch.ts')
}

/**
 * The active driver, once the user's config has loaded and the driver module it
 * names has been imported.
 *
 * User `config/search-engine.ts` loads asynchronously via `overridesReady`.
 * Reading `searchEngine.driver` before that settles gives the framework default
 * (`meilisearch`) and binds the empty stub driver forever, so the wait is real.
 *
 * It used to be a top-level `await`, which cost two things. A top-level await in
 * a published entrypoint breaks a consumer's binary build, and it is a statement
 * where a `.d.ts` may hold only declarations - so this package shipped a
 * declaration file that TypeScript rejected with TS1036, taking every type in it
 * down. Starting the work at module load without awaiting it keeps the timing
 * and loses both problems.
 */
let resolvedDriver: SearchEngineDriver | undefined
let overrideDriver: SearchEngineDriver | undefined

const driverReady: Promise<SearchEngineDriver> = (async () => {
  await overridesReady.catch(() => {})
  const driverModule = await importDriverModule(searchEngine.driver)
  // No cast: every driver's default export is typed `SearchEngineDriver`, so
  // one missing a member fails to compile here instead of failing at runtime.
  resolvedDriver = driverModule.default
  return resolvedDriver
})()

/**
 * Override the active search engine driver at runtime (useful for tests or
 * switching to the in-memory `collection`, SQL `database`, or `null` driver).
 */
export async function setSearchEngineDriver(driver: SearchDriver | SearchEngineDriver | undefined): Promise<void> {
  if (driver === undefined) {
    overrideDriver = undefined
    return
  }

  if (typeof driver === 'string') {
    const mod = await importDriverModule(driver)
    overrideDriver = mod.default
    return
  }

  overrideDriver = driver
}

/** Restore the search engine driver resolved from `config/search-engine.ts`. */
export function resetSearchEngineDriver(): void {
  overrideDriver = undefined
}

/**
 * The search engine driver named by the user's config.
 *
 * Still synchronous, and still destructurable - `const { addDocument } =
 * useSearchEngine()` reads exactly as it did. Every method on the driver already
 * returned a promise, so until the config settles each one resolves through
 * {@link driverReady} and behaves the same from the caller's side. Once it has
 * settled the real member is handed back directly, which keeps the two
 * synchronous members, `client` and `resetClient`, synchronous.
 *
 * Use {@link searchEngineReady} to wait for the driver explicitly.
 */
export function useSearchEngine(): SearchEngineDriver {
  return new Proxy({} as SearchEngineDriver, {
    get(_target, prop: string | symbol) {
      const active = overrideDriver ?? resolvedDriver
      if (active)
        return Reflect.get(active as object, prop)

      // Not a promise, and not a member anything should find by guessing.
      // Every name used to come back as a function, `then` included, so
      // `await useSearchEngine()` - or returning it from an async function -
      // waited on a "promise" that never settled.
      if (typeof prop === 'symbol' || prop === 'then')
        return undefined

      return (...args: unknown[]) => driverReady.then((driver) => {
        const target = overrideDriver ?? driver
        const member = Reflect.get(target as object, prop)
        // A method the driver does not have is an error, as it is once the
        // driver has loaded. It used to resolve to `undefined`, so a call made
        // early "succeeded" having done nothing.
        if (typeof member !== 'function')
          throw new TypeError(`The ${searchEngine.driver ?? 'configured'} search engine driver has no method "${prop}"`)

        return member.apply(target, args)
      })
    },
  })
}

/** Resolves once the configured driver is loaded and bound. */
export function searchEngineReady(): Promise<SearchEngineDriver> {
  if (overrideDriver) return Promise.resolve(overrideDriver)

  return driverReady.then(driver => overrideDriver ?? driver)
}

export function useAlgolia(): Promise<typeof import('./drivers/algolia').default> {
  return import('./drivers/algolia').then(m => m.default)
}

export function useMeilisearch(): Promise<typeof import('./drivers/meilisearch').default> {
  return import('./drivers/meilisearch').then(m => m.default)
}

export function useOpensearch(): Promise<typeof import('./drivers/opensearch').default> {
  return import('./drivers/opensearch').then(m => m.default)
}

export function useTypesense(): Promise<typeof import('./drivers/typesense').default> {
  return import('./drivers/typesense').then(m => m.default)
}

export function useZigSearch(): Promise<typeof import('./drivers/zig-search').default> {
  return import('./drivers/zig-search').then(m => m.default)
}

export function useDatabaseSearch(): Promise<typeof import('./drivers/database').default> {
  return import('./drivers/database').then(m => m.default)
}

export function useCollectionSearch(): Promise<typeof import('./drivers/collection').default> {
  return import('./drivers/collection').then(m => m.default)
}

export function useNullSearch(): Promise<typeof import('./drivers/null').default> {
  return import('./drivers/null').then(m => m.default)
}

export { clearCollectionStore } from './drivers/collection'
export { castAsTextExpr, configureDatabaseSearch, quoteDatabaseSearchIdent } from './drivers/database'

export * from './documents'
export * from './errors'
export * from './health'
export * from './hybrid'
export * from './import-file'
export type {
  GeoBoundingBox,
  ResolvedGeo,
  ResolvedSearchParams,
  SearchDriverName,
  SearchSortDirection,
} from './params'
export * from './schema'
export type { SearchEngineStore } from './types'
