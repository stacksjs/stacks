import type { LoadedConfig, StacksOptions } from '@stacksjs/types'
import { config as coreConfig, readOverrideForWrite, registerConfigMethodResolver } from './core-runtime'
import { defaults } from './defaults'
import { overrides, overridesReady } from './overrides'
import {
  configArray,
  configBoolean,
  configFloat,
  configGet,
  configHas,
  configInteger,
  configSet,
  configString,
  ConfigTypeError,
  type ConfigTypedGetters,
} from './typed-getters'

export type RuntimeConfig = LoadedConfig & ConfigTypedGetters
export { readOverrideForWrite }

const CONFIG_METHOD_NAMES = new Set(['get', 'has', 'set', 'string', 'integer', 'float', 'boolean', 'array'])

function resolveConfigMethod(prop: string): unknown {
  switch (prop) {
    case 'get': return configGet
    case 'has': return configHas
    case 'set': return configSet
    case 'string': return configString
    case 'integer': return configInteger
    case 'float': return configFloat
    case 'boolean': return configBoolean
    case 'array': return configArray
    default: return undefined
  }
}

registerConfigMethodResolver(CONFIG_METHOD_NAMES, resolveConfigMethod)

// `LoadedConfig`: the framework's sections plus the app's own namespaces,
// which an app types by augmenting `ConfigNamespaces` (stacksjs/stacks#3582).
export const config: RuntimeConfig = coreConfig as unknown as RuntimeConfig

// Database config is now initialized lazily in database/utils.ts when first accessed.
// This avoids the static import cycle config → database → orm → config that
// otherwise leaves database in TDZ.

/**
 * Promise that resolves once every `~/config/*.ts` file has loaded and the
 * `overrides` instance has been mutated in place. Use this in code paths
 * that *must* see the merged values — typically anything outside the
 * normal request flow (e.g. CLI commands, top-level boot scripts) where
 * the request hasn't yet hit a route handler that already awaited.
 *
 * Inside request handlers / routes you generally do *not* need to await
 * this: the router's `serverResponse()` only fires after `importRoutes()`
 * resolves, and `importRoutes()` indirectly awaits config (it reads
 * `app/Routes.ts`, which imports config). So the proxy returns merged
 * values for all "normal" request-time reads.
 *
 * @example
 * ```ts
 * import { config, awaitConfig } from '@stacksjs/config'
 *
 * // CLI / top-level script — config files may not be loaded yet
 * await awaitConfig()
 * console.log(config.ports.api) // guaranteed to be the user value
 * ```
 */
export async function awaitConfig(): Promise<RuntimeConfig> {
  await overridesReady
  return config
}

// Track whether the database config has been hydrated yet — set by
// database/utils.ts the first time it touches the live config proxy.
const DB_READY = Symbol.for('@stacksjs/config:databaseReady')
const globalScope = globalThis as Record<symbol, unknown>

/**
 * Resolves once `database` config has been read by `@stacksjs/database`'s
 * lazy initializer. Use it from boot scripts that need a live `db` handle
 * before the request loop starts.
 *
 * Why a separate signal: `overridesReady` only signals that `~/config/database.ts`
 * was *imported*, not that `@stacksjs/database` has actually wired up the
 * connection. Calling `db.selectFrom(...)` immediately after `overridesReady`
 * resolves can still race the connection setup. The database driver flips
 * this signal to `true` once it has a working connection.
 */
export async function awaitDatabaseConfig(): Promise<RuntimeConfig> {
  await overridesReady
  // Database init is push-driven — we wait up to ~5s for the driver to
  // flip the readiness flag. Past that, we assume the user is running in
  // a no-db context (CLI tools, doc generators) and let the caller make
  // the call regardless.
  const deadline = Date.now() + 5000

  while (!globalScope[DB_READY] && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 25))
  }

  if (!globalScope[DB_READY]) {
    // eslint-disable-next-line no-console
    console.warn('[config] awaitDatabaseConfig() timed out - database driver did not signal readiness within 5s')
  }

  return config
}

/**
 * Called by `@stacksjs/database` once the connection is live. Internal —
 * users shouldn't need to invoke this directly.
 */
export function markDatabaseReady(): void {
  globalScope[DB_READY] = true
}

export function getConfig(): RuntimeConfig {
  return config
}

// Per-section convenience exports.
//
// Caveat: these are *snapshots* taken at module-load time. ESM `export
// const x = expr` evaluates `expr` once and binds `x` to that result —
// there's no language-level way to make a named export re-evaluate
// per access. So `import { ports } from '@stacksjs/config'` returns
// whatever `config.ports` was when the config module first evaluated,
// which is *before* `overridesReady` resolves and the user's
// `config/*.ts` files land.
//
// These start as snapshots of the framework defaults (because the user's
// `config/*.ts` haven't loaded yet — see `overridesReady`). Once the
// async loader resolves we reassign each `let` binding so consumers of
// `import { ports } from '@stacksjs/config'` see the merged value.
//
// ESM live bindings make this work: when an exporting module reassigns
// a `let`-bound export, every importer immediately sees the new value
// (no re-import needed). The earlier `export const x = config.x` form
// captured the empty-default snapshot forever.
//
// Caveat: code that destructures (`const { ports } = config` or reads
// at the top of a function) before `overridesReady` resolves still
// gets the early snapshot. For correctness in that path, read off
// the `config` proxy: `config.ports.api` always pulls live.
export let ai: StacksOptions['ai'] = config.ai
export let analytics: StacksOptions['analytics'] = config.analytics
export let app: StacksOptions['app'] = config.app
export let auth: StacksOptions['auth'] = config.auth
export let realtime: StacksOptions['realtime'] = config.realtime
export let cache: StacksOptions['cache'] = config.cache
export let cloud: StacksOptions['cloud'] = config.cloud
export let cli: StacksOptions['cli'] = config.cli
export let dashboard: StacksOptions['dashboard'] = config.dashboard
export let database: StacksOptions['database'] = config.database
export let debugbar: StacksOptions['debugbar'] = config.debugbar
export let dns: StacksOptions['dns'] = config.dns
export let docs: StacksOptions['docs'] = config.docs
export let email: StacksOptions['email'] = config.email
export let errors: StacksOptions['errors'] = config.errors
export let featureFlags: StacksOptions['featureFlags'] = config.featureFlags
export let git: StacksOptions['git'] = config.git
export let hashing: StacksOptions['hashing'] = config.hashing
export let library: StacksOptions['library'] = config.library
export let logging: StacksOptions['logging'] = config.logging
export let malware: StacksOptions['malware'] = config.malware
export let maps: StacksOptions['maps'] = config.maps
export let notification: StacksOptions['notification'] = config.notification
export let payment: StacksOptions['payment'] = config.payment
export let ports: StacksOptions['ports'] = config.ports
export let queue: StacksOptions['queue'] = config.queue
export let security: StacksOptions['security'] = config.security
export let saas: StacksOptions['saas'] = config.saas
export let searchEngine: StacksOptions['searchEngine'] = config.searchEngine
export let server: StacksOptions['server'] = config.server
export let services: StacksOptions['services'] = config.services
export let filesystems: StacksOptions['filesystems'] = config.filesystems
export let team: StacksOptions['team'] = config.team
export let ui: StacksOptions['ui'] = config.ui

// When the user's `config/*.ts` files finish loading, refresh every
// section export. Importers that did `import { ports }` will see the
// post-merge value via ESM live bindings.
overridesReady.then(() => {
  ai = config.ai
  analytics = config.analytics
  app = config.app
  auth = config.auth
  realtime = config.realtime
  cache = config.cache
  cloud = config.cloud
  cli = config.cli
  dashboard = config.dashboard
  database = config.database
  debugbar = config.debugbar
  dns = config.dns
  docs = config.docs
  email = config.email
  errors = config.errors
  featureFlags = config.featureFlags
  git = config.git
  hashing = config.hashing
  library = config.library
  logging = config.logging
  malware = config.malware
  maps = config.maps
  notification = config.notification
  payment = config.payment
  ports = config.ports
  queue = config.queue
  security = config.security
  saas = config.saas
  searchEngine = config.searchEngine
  server = config.server
  services = config.services
  filesystems = config.filesystems
  team = config.team
  ui = config.ui
}).catch(() => {
  // Loader errors surface from `overrides.ts` already; swallow here so a
  // failed user config doesn't bring down every importer of the section
  // exports — they'll just keep the framework defaults.
})

export {
  configArray,
  configBoolean,
  configFloat,
  configGet,
  configHas,
  configInteger,
  configSet,
  configString,
  ConfigTypeError,
  defaults,
  overrides,
  overridesReady,
  type ConfigTypedGetters,
}

/**
 * What `determineAppEnv` answers.
 *
 * The three canonical values, plus a passthrough for any other configured
 * environment - the function maps local/development, staging and production
 * onto them and returns anything else unchanged.
 *
 * `(string & {})` rather than a bare `string`: a bare one absorbs the literals
 * and the union collapses, so the three canonical values stop being offered as
 * completions and the type says nothing at all.
 */
// eslint-disable-next-line ts/ban-types -- `string & {}` keeps literal completions alive
type AppEnv = 'dev' | 'stage' | 'prod' | (string & {})

export function determineAppEnv(): AppEnv {
  // Read off the live proxy, not the snapshot `app` const above — when
  // this is called from CLI commands the config module evaluated long
  // before the user's app config landed, and we want the live value.
  const env = (config as { app?: { env?: string } }).app?.env
  if (env === 'local' || env === 'development')
    return 'dev'

  if (env === 'staging')
    return 'stage'

  if (env === 'production')
    return 'prod'

  if (!env)
    throw new Error('Couldn\'t determine app environment')

  return env
}
