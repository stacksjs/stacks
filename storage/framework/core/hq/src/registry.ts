/**
 * The one list of HQ services (stacksjs/stacks#3563).
 *
 * Every other list derives from this: the `HqServiceName` type (re-exported
 * by `@stacksjs/types`), `buddy hq:connect`'s descriptors and the env keys a
 * deploy treats as the app's own, the `config/services.ts` defaults, and the
 * dashboard's labels. Adding a service is one entry here plus its lines in
 * the env schema; `tests/registry-drift.test.ts` fails if anything else lists
 * services by hand.
 *
 * Dependency-free, so `@stacksjs/types` and `@stacksjs/config` can import it.
 */

/** The `.env` names a service's connection is kept under. */
export interface HqServiceEnvKeys {
  /** The key the app's SDK writes with. */
  key?: string
  /** The key the app's dashboard and `buddy hq:status` read with. Server-side only. */
  readKey?: string
  /** The id of the project (or site) the keys were issued for. */
  project?: string
  /** A licence, checked offline (ReportsHQ). */
  license?: string
}

export type HqServiceCapability = 'ingest' | 'read' | 'usage' | 'license'

export interface HqServiceDefinition {
  /** How the service is named to people. */
  label: string
  /** Where it is hosted unless the app says otherwise. */
  defaultUrl: string
  /** The `.env` name that points the app at another origin. */
  urlEnv: string
  /** Optional separate API origin when the service's API host differs from its dashboard (`defaultUrl`). */
  apiUrl?: string
  /** The `.env` name that overrides `apiUrl` (e.g. `MAPSHQ_API_URL`). */
  apiUrlEnv?: string
  /** The `.env` names `hq:connect` writes the grant to. */
  env: HqServiceEnvKeys
  /** Other `.env` settings that are the app's connection to the service, read by config/logging.ts or config/monitoring.ts. */
  extraEnv?: readonly string[]
  /** What `hq:connect` checks after connecting. SupportHQ only reads and never sends customer traffic. */
  verify?: 'log' | 'error' | 'support'
  /** What the service does for a connected app. */
  capabilities: readonly HqServiceCapability[]
}

/**
 * The HQ services an application can connect to. Written out rather than
 * inferred from the registry below: a declaration emitter keeps a literal
 * union, but turns an inferred `keyof` into `string`, which made every
 * `Record<HqServiceName, ...>` an index signature in a built app. The
 * registry is typed by this, so a name without an entry, or an entry without
 * a name, does not compile.
 */
export type HqServiceName = 'bughq' | 'loghq' | 'analyticshq' | 'statushq' | 'supporthq' | 'commshq' | 'reportshq' | 'mapshq' | 'searchhq'

export const HQ_SERVICE_REGISTRY: Record<HqServiceName, HqServiceDefinition> = {
  bughq: {
    label: 'BugHQ',
    defaultUrl: 'https://bughq.org',
    urlEnv: 'BUGHQ_HOST',
    env: { key: 'BUGHQ_KEY', readKey: 'BUGHQ_READ_KEY', project: 'BUGHQ_PROJECT_ID' },
    extraEnv: ['BUGHQ_DSN', 'BUGHQ_PROJECT', 'BUGHQ_RELEASE'],
    verify: 'error',
    capabilities: ['ingest', 'read', 'usage'],
  },
  loghq: {
    label: 'LogHQ',
    defaultUrl: 'https://loghq.org',
    urlEnv: 'LOGHQ_BASE_URL',
    env: { key: 'LOGHQ_KEY', readKey: 'LOGHQ_READ_KEY', project: 'LOGHQ_PROJECT_ID' },
    extraEnv: ['LOGHQ_PROJECT'],
    verify: 'log',
    capabilities: ['ingest', 'read', 'usage'],
  },
  analyticshq: {
    label: 'AnalyticsHQ',
    defaultUrl: 'https://analyticshq.org',
    urlEnv: 'ANALYTICSHQ_URL',
    env: { readKey: 'ANALYTICSHQ_READ_KEY', project: 'ANALYTICSHQ_SITE_ID' },
    capabilities: ['read', 'usage'],
  },
  statushq: {
    label: 'StatusHQ',
    defaultUrl: 'https://statushq.org',
    urlEnv: 'STATUSHQ_URL',
    env: { key: 'STATUSHQ_KEY', readKey: 'STATUSHQ_READ_KEY' },
    capabilities: ['ingest', 'read', 'usage'],
  },
  supporthq: {
    label: 'HQ.support',
    defaultUrl: 'https://hq.support',
    urlEnv: 'SUPPORTHQ_URL',
    env: { key: 'SUPPORTHQ_KEY', readKey: 'SUPPORTHQ_READ_KEY', project: 'SUPPORTHQ_PROJECT_ID' },
    extraEnv: ['SUPPORTHQ_ENABLED', 'SUPPORTHQ_MESSENGER', 'SUPPORTHQ_LOADER_URL'],
    verify: 'support',
    capabilities: ['ingest', 'read', 'usage'],
  },
  commshq: {
    label: 'CommsHQ',
    defaultUrl: 'https://commshq.org',
    urlEnv: 'COMMSHQ_URL',
    env: { key: 'COMMSHQ_KEY', readKey: 'COMMSHQ_READ_KEY' },
    capabilities: ['ingest', 'read', 'usage'],
  },
  reportshq: {
    // Runs inside the app and has no keys or meters. A connect hands over a
    // licence, checked offline, so there is nothing to send or read back.
    label: 'ReportsHQ',
    defaultUrl: 'https://reportshq.org',
    urlEnv: 'REPORTSHQ_URL',
    env: { license: 'REPORTSHQ_LICENSE' },
    capabilities: ['license'],
  },
  mapshq: {
    // Geocoding, address typeahead, routing and tiles (stacksjs/stacks#3562).
    label: 'MapsHQ',
    defaultUrl: 'https://mapshq.org',
    urlEnv: 'MAPSHQ_URL',
    apiUrl: 'https://api.mapshq.org',
    apiUrlEnv: 'MAPSHQ_API_URL',
    env: { key: 'MAPSHQ_KEY', readKey: 'MAPSHQ_READ_KEY', project: 'MAPSHQ_PROJECT_ID' },
    capabilities: ['ingest', 'read', 'usage'],
  },
  searchhq: {
    // Hosted zig-search full-text, geo and vector search.
    label: 'SearchHQ',
    defaultUrl: 'https://searchhq.org',
    urlEnv: 'SEARCHHQ_URL',
    env: { key: 'SEARCHHQ_KEY', readKey: 'SEARCHHQ_READ_KEY', project: 'SEARCHHQ_PROJECT_ID' },
    capabilities: ['ingest', 'read', 'usage'],
  },
}

/** Every service, in registry order. */
export const HQ_SERVICE_NAMES = Object.keys(HQ_SERVICE_REGISTRY) as HqServiceName[]

/** Is this the name of an HQ service? */
export function isHqServiceName(value: unknown): value is HqServiceName {
  return typeof value === 'string' && Object.hasOwn(HQ_SERVICE_REGISTRY, value)
}

/** A service's definition. */
export function hqService(name: HqServiceName): HqServiceDefinition {
  return HQ_SERVICE_REGISTRY[name]
}

/** Each service's label, for whatever shows one. */
export const HQ_SERVICE_LABELS = Object.fromEntries(HQ_SERVICE_NAMES.map(name => [name, HQ_SERVICE_REGISTRY[name].label])) as Record<HqServiceName, string>

/**
 * Every `.env` name that is an app's connection to an HQ service: the grant
 * `hq:connect` writes, the URL override and the settings read beside them.
 */
export const HQ_SERVICE_ENV_KEYS: readonly string[] = [
  ...new Set(HQ_SERVICE_NAMES.flatMap((name) => {
    const service: HqServiceDefinition = HQ_SERVICE_REGISTRY[name]
    return [...Object.values(service.env), service.urlEnv, ...(service.apiUrlEnv ? [service.apiUrlEnv] : []), ...(service.extraEnv ?? [])]
  })),
]

/** One service's connection as `config/services.ts` holds it. */
export interface HqServiceConnectionDefaults {
  url: string
  apiUrl?: string
  key?: string
  readKey?: string
  project?: string
  license?: string
}

/**
 * Every service's `config/services.ts` entry, read from the environment
 * through `read`: the URL override or the hosted default, and whichever keys
 * the service has.
 */
export function hqServiceConnectionDefaults(read: (name: string) => string | undefined): Record<HqServiceName, HqServiceConnectionDefaults> {
  return Object.fromEntries(HQ_SERVICE_NAMES.map((name) => {
    const service: HqServiceDefinition = HQ_SERVICE_REGISTRY[name]
    const entry: HqServiceConnectionDefaults = {
      url: read(service.urlEnv) || service.defaultUrl,
    }
    if (service.apiUrl || service.apiUrlEnv)
      entry.apiUrl = (service.apiUrlEnv ? read(service.apiUrlEnv) : undefined) || service.apiUrl
    for (const [field, envName] of Object.entries(service.env) as Array<[keyof HqServiceEnvKeys, string]>)
      entry[field] = read(envName) || undefined
    return [name, entry]
  })) as Record<HqServiceName, HqServiceConnectionDefaults>
}
