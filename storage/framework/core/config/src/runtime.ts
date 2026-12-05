import type { LoadedConfig, StacksOptions } from '@stacksjs/types'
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

// Runtime config primitives shared by the broad package entrypoints and narrow consumers.

// merged defaults and overrides
//
// `overrides` is mutated in the background by `overridesReady` after the
// project's `config/*.ts` files load (see `./overrides.ts` for why we no
// longer block module evaluation on top-level await). Spreading once would
// freeze a snapshot of the empty-default state, so consumers reading
// `config.email.default` later would see `undefined`. A Proxy that reads
// `overrides[key]` first and falls back to `defaults[key]` on every access
// keeps the export reactive without exposing the loading mechanism.
/** A plain object, as opposed to an array, a class instance or null. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false

  const proto = Object.getPrototypeOf(value)

  return proto === Object.prototype || proto === null
}

/**
 * `over` laid on top of `base`, without mutating either.
 *
 * Arrays replace rather than concatenate. `firewall.countryCodes: ['RU']` has
 * to mean those countries and not those-plus-the-defaults, or a config file
 * could never remove a default entry.
 */
function overlay(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base }

  for (const key of Object.keys(over)) {
    const next = over[key]
    const prev = out[key]

    // An explicit `undefined` is "not stated", not "unset this": a config file
    // that omits a key and one that writes `key: undefined` mean the same
    // thing to a reader, so they should mean the same thing here.
    if (next === undefined)
      continue

    out[key] = isPlainObject(prev) && isPlainObject(next) ? overlay(prev, next) : next
  }

  return out
}

function clonePlainValue(value: unknown): unknown {
  if (Array.isArray(value))
    return value.map(clonePlainValue)
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value))
      out[key] = clonePlainValue(value[key])
    return out
  }
  return value
}

function applyDirectMutationDiff(
  target: Record<string, unknown>,
  baseline: Record<string, unknown>,
  current: Record<string, unknown>,
): void {
  for (const key of Object.keys(current)) {
    const cur = current[key]
    const base = baseline[key]
    if (Object.is(cur, base))
      continue
    if (isPlainObject(cur) && isPlainObject(base)) {
      const childTarget = isPlainObject(target[key]) ? { ...(target[key] as Record<string, unknown>) } : {}
      applyDirectMutationDiff(childTarget, base, cur)
      if (Object.keys(childTarget).length > 0)
        target[key] = childTarget
    }
    else {
      target[key] = cur
    }
  }
  for (const key of Object.keys(baseline)) {
    if (!(key in current))
      delete target[key]
  }
}

/*
 * Per-section merge cache.
 *
 * `readMerged` runs on every `config.x` read, and the section objects are
 * static once loaded, so the merge is computed once per override object and
 * reused. Keyed on the override's identity: the loader ASSIGNS
 * `overrides[key] = mod.default`, so a new object means new content and a
 * stale entry can never be served.
 *
 * A snapshot (`baseline`) of the merged object is kept beside `merged` so
 * `readOverrideForWrite()` can preserve any direct property mutations callers
 * made on `config.x.y = ...` when `configSet()` subsequently replaces the
 * override section.
 */
const mergedSections = new Map<string, { from: unknown, merged: Record<string, unknown>, baseline: Record<string, unknown> }>()

/**
 * Return the effective override object for `section`, folding in any direct
 * mutations made to a previously cached merged section so `configSet()` never
 * silently reverts them.
 * @internal
 */
export function readOverrideForWrite(section: string): unknown {
  const o = (overrides as unknown as Record<string, unknown>)[section]
  const cached = mergedSections.get(section)
  if (!cached || cached.from !== o || !isPlainObject(o))
    return o

  const reconciled: Record<string, unknown> = { ...o }
  applyDirectMutationDiff(reconciled, cached.baseline, cached.merged)
  return reconciled
}

function readMerged(prop: string): unknown {
  // `overrides` is initialized synchronously with empty objects in
  // `defaultsForOverrides()`, so a hit here always wins over `defaults`
  // for any key the user has actually customized. Once user configs land,
  // the same key returns the populated user object via this same accessor.
  // A Proxy trap: `prop` is a runtime key, so the config is read by key.
  const o = (overrides as unknown as Record<string | symbol, unknown>)[prop]
  const d = (defaults as unknown as Record<string | symbol, unknown>)[prop]

  const hasOverride = o !== undefined && (typeof o !== 'object' || o === null || Object.keys(o).length > 0)
  if (!hasOverride)
    return d

  /*
   * A user section is laid OVER the default one rather than replacing it
   * (stacksjs/stacks#2411).
   *
   * Returning `o` wholesale meant every default sub-key the user's file did
   * not restate was silently gone: `config/library.ts` declares no
   * `webComponents`, so `config.library.webComponents` was undefined even
   * though the framework ships one. In this repo alone that dropped 19 keys
   * across 8 sections, including `auth.cookie`, `dns.driver` and
   * `database.logging` - a config file is an overlay, and nobody writing one
   * expects omitting a key to delete the default.
   */
  if (!isPlainObject(o) || !isPlainObject(d))
    return o

  const cached = mergedSections.get(prop)
  if (cached && cached.from === o)
    return cached.merged

  const merged = overlay(d, o)
  const baseline = clonePlainValue(merged) as Record<string, unknown>
  mergedSections.set(prop, { from: o, merged, baseline })

  return merged
}

// Expose `config` as a Proxy of a function target. Two non-obvious things
// going on here:
//
// 1) The target is a function, not `{}`. Both Bun and V8 have aggressive
//    inline-cache paths for plain-object proxy targets — the first
//    property access ends up sealing the target and any subsequent reads
//    skip the trap, returning whatever the first call produced.
//    Functions don't go through that fast path.
//
// 2) We define the full set of traps the engine queries during property
//    access (`get`, `has`, `getOwnPropertyDescriptor`, `ownKeys`,
//    `isExtensible`, `getPrototypeOf`). Without our own
//    `isExtensible`/`preventExtensions` traps, the engine can decide the
//    target is non-extensible (because the function target started with
//    no own properties) and freeze further access. Returning `true` from
//    `isExtensible` and refusing `preventExtensions` forces a fresh trap
//    invocation on every read.
//
// The combined effect: `config.ports.api` re-evaluates `readMerged` every
// time, so once `overridesReady` resolves, the ports values from
// `config/ports.ts` are immediately visible.
// Use an arrow function rather than a `function` declaration so the target has
// no non-configurable `prototype` property — otherwise `Object.keys(config)`
// throws a Proxy invariant TypeError when `ownKeys` omits `'prototype'`.
const proxyTarget = (() => { /* unused */ }) as unknown as RuntimeConfig
// `LoadedConfig`: the framework's sections plus the app's own namespaces,
// which an app types by augmenting `ConfigNamespaces` (stacksjs/stacks#3582).
export const config: RuntimeConfig = new Proxy(proxyTarget, {
  get(_t, prop: string | symbol) {
    if (typeof prop === 'string' && CONFIG_METHOD_NAMES.has(prop)) {
      if (!(prop in (overrides as object)) && !(prop in (defaults as object)))
        return resolveConfigMethod(prop)
    }
    return readMerged(prop as string)
  },
  /*
   * Writes land in `overrides`, which is the half `readMerged` prefers.
   *
   * Without this trap an assignment falls through to the function target, and
   * on a function target that is not a silent no-op - it throws
   * `TypeError: Proxy handler's 'get' result of a non-configurable and
   * non-writable property should be the same value as the target's property`.
   * So `config.services = {...}` was not "ignored", it was an exception from a
   * line that reads like ordinary assignment.
   *
   * Writing into `overrides` rather than `defaults` is the only coherent
   * choice: `readMerged` returns `overrides[prop]` whenever it is a non-empty
   * object and falls back to `defaults[prop]` otherwise, so a value written
   * here is a value read back here. Assigning into `defaults` instead would be
   * read back only while `overrides` stayed empty - which is precisely the
   * intermittency this fixes, and which failed the socials suite on CI while
   * passing on every developer's machine.
   */
  set(_t, prop: string | symbol, value: unknown) {
    ;(overrides as unknown as Record<string | symbol, unknown>)[prop] = value
    if (typeof prop === 'string')
      mergedSections.delete(prop)

    return true
  },
  deleteProperty(_t, prop: string | symbol) {
    delete (overrides as unknown as Record<string | symbol, unknown>)[prop]
    if (typeof prop === 'string')
      mergedSections.delete(prop)

    return true
  },
  has(_t, prop) {
    return prop in overrides || prop in defaults || (typeof prop === 'string' && CONFIG_METHOD_NAMES.has(prop))
  },
  ownKeys() {
    return Array.from(new Set([
      ...Object.keys(overrides as object),
      ...Object.keys(defaults as object),
    ]))
  },
  getOwnPropertyDescriptor(_t, prop) {
    if (typeof prop !== 'string') return undefined
    if (!(prop in (overrides as object)) && !(prop in (defaults as object))) return undefined
    return {
      enumerable: true,
      configurable: true,
      writable: true,
      value: readMerged(prop),
    }
  },
  // Force the target to remain extensible. Without this, the engine can
  // freeze the target after the first descriptor query and short-circuit
  // future reads — which is exactly the bug we hit with the previous
  // empty-object proxy target.
  isExtensible() {
    return true
  },
  preventExtensions() {
    return false
  },
}) as RuntimeConfig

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
