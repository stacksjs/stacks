/**
 * **Overrides**
 *
 * This file is what takes prepares the user config to be merged with
 * the default config. For anyone that uses this, ensure you define
 * the alias `~config/` in your tsconfig.json file.
 */

import type { StacksConfig } from '@stacksjs/types/stacks'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { projectPath } from '@stacksjs/path/project'
import { defaults, deriveProjectDefaults } from './defaults'
import type { BundledConfig, ConfigSource } from './sources'
import { plainEnv } from './plain-env'
import type { ConfigValidationIssue } from './validators'
import { appConfigFileNames, bundledConfig, OVERRIDES_READY_KEY, recordConfigSource, USER_CONFIG_FILES } from './sources'
import { validateConfig } from './validators'

// PRODUCTION BINARY MODE: Skip runtime config loading
// When SKIP_CONFIG_LOADING is set, return empty config to avoid parsing external TS files
const skipConfigLoading = process.env.SKIP_CONFIG_LOADING === 'true'

// Opt-out for the boot-time validation step (stacksjs/stacks#1874 F-6).
// Set when running migrations against a partially-configured environment
// or when bringing up a new project before its config is finalized.
// Default is "validate" so typos are caught at boot rather than in
// production via `Cannot read property 'foo' of undefined` later.
const skipConfigValidation = process.env.SKIP_CONFIG_VALIDATION === 'true'

// Anchor `overrides` and the readiness Promise on `globalThis` via well-known
// symbols. Reason: this file gets loaded twice in some module-resolution
// paths (Bun resolves package-relative imports under `@stacksjs/config` along
// a different cache key than the `./overrides` that `config.ts` does
// internally). Without a shared anchor, the proxy in `config.ts` reads from
// instance A while `loadUserConfigs()` mutates instance B, so the Proxy's
// `readMerged()` keeps falling through to defaults forever — the bug that
// made `config.ports.api` return 3008 even after `await overridesReady`.
const OVERRIDES_KEY = Symbol.for('@stacksjs/config:overrides')
const READY_KEY = OVERRIDES_READY_KEY

// `overrides` is exported synchronously, populated from `defaultsForOverrides`
// on creation and *mutated in place* by `loadUserConfigs()` once the user's
// `config/*.ts` files finish loading.
//
// Why not top-level `await import('~/config/*.ts')` like before: each user
// config file pulls in framework helpers (e.g. `config/env.ts` imports
// `@stacksjs/validation`). Those helpers eventually import @stacksjs/storage
// → facade.ts → @stacksjs/config — a static cycle that, combined with TLA
// in this file, leaves @stacksjs/router, @stacksjs/email, and any consumer
// that reads `config.<key>` at module-eval time in TDZ. By making this
// module synchronous, the consumer graph evaluates deterministically and
// `loadUserConfigs()` patches in real values asynchronously in the background.
/*
 * Exported for tests (stacksjs/stacks#2413).
 *
 * The `overrides` object it produces is built once, whenever this module is
 * first evaluated in the process, so a test asserting on it is really asserting
 * on when config happened to load relative to twelve other test files that set
 * `APP_ENV` at module scope. Calling the function directly tests the rule -
 * APP_NAME / APP_ENV win where set - without depending on any of that.
 */
export function defaultsForOverrides(): StacksConfig {
  const derived = deriveProjectDefaults({
    packageName: defaults.app?.name,
    env: key => plainEnv(key) || undefined,
  })
  const envAppEnv = plainEnv('APP_ENV')?.trim() || 'production'
  const rawDebug = plainEnv('DEBUG')?.trim()
  const envDebug = envAppEnv === 'production'
    ? false
    : rawDebug !== undefined
      ? rawDebug.toLowerCase() === 'true'
      : defaults.app?.debug ?? true
  const hasEmailEnvInference = Boolean(
    plainEnv('MAIL_FROM_NAME')?.trim()
    || plainEnv('MAIL_FROM_ADDRESS')?.trim()
    || plainEnv('APP_NAME')?.trim()
    || derived.emailFromAddress !== defaults.email?.from?.address,
  )

  return {
    ai: {},
    analytics: {},
    // Spread the real `app` defaults rather than hand-writing two of its keys.
    //
    // This object is what every consumer reads BEFORE `loadUserConfigs()`
    // finishes, so any key missing here is `undefined` for a window whose
    // length depends on module load order. `url` was missing, and
    // `config.test.ts` asserting `typeof app.url === 'string'` passed or failed
    // purely on whether the async load happened to win — which made unrelated
    // changes to the resolution graph (a tsconfig `paths` entry, a new
    // package.json dependency) flip `core/config` and `core/env` red with no
    // apparent connection to what changed.
    //
    // `defaults.ts` already computes the complete shape and imports nothing
    // from this file, so there is no cycle. `APP_NAME` / `APP_ENV` still win
    // where set, preserving the previous behaviour for the two keys that had it.
    app: {
      ...defaults.app,
      name: plainEnv('APP_NAME') || defaults.app?.name || 'Stacks',
      env: envAppEnv,
      url: plainEnv('APP_URL') || defaults.app?.url || 'stacks.localhost',
      debug: envDebug,
      key: plainEnv('APP_KEY') || defaults.app?.key || '',
      maintenanceMode: plainEnv('APP_MAINTENANCE') === 'true' || defaults.app?.maintenanceMode || false,
      comingSoonMode: plainEnv('APP_COMING_SOON') === 'true' || defaults.app?.comingSoonMode || false,
      comingSoonSecret: plainEnv('APP_COMING_SOON_SECRET') || defaults.app?.comingSoonSecret || '',
    },
    auth: {},
    cache: {},
    cli: {},
    cloud: {},
    cms: {},
    commerce: {},
    compliance: {},
    dashboard: {},
    database: {},
    debugbar: {},
    dns: {},
    realtime: {},
    email: hasEmailEnvInference
      ? {
          from: {
            name: derived.emailFromName,
            address: derived.emailFromAddress,
          },
        }
      : {},
    errors: {},
    featureFlags: {},
    malware: {},
    maps: {},
    git: {},
    hashing: {},
    images: {},
    library: {},
    logging: {},
    marketing: {},
    monitoring: {},
    notification: {},
    queue: {},
    payment: {},
    ports: {},
    saas: {},
    searchEngine: {},
    security: {},
    server: {},
    sites: {},
    forms: {},
    services: {},
    sms: {},
    socials: {},
    filesystems: {},
    team: {},
    ui: {},
    // An empty scaffold: every section but `app` is filled from `defaults` at
    // read time by the config proxy. Named as the target type rather than
    // `any`, which also unchecked the `app` block above - the one part of this
    // object that carries real values.
  } as unknown as StacksConfig
}

// Reuse an existing globalThis anchor if a prior module-load already
// initialized it; otherwise create the shared object now.
const globalScope = globalThis as Record<symbol, unknown>
const sharedOverrides = globalScope[OVERRIDES_KEY] as StacksConfig | undefined
export const overrides: StacksConfig = sharedOverrides ?? (() => {
  const created = defaultsForOverrides()
  globalScope[OVERRIDES_KEY] = created
  return created
})()

/** A plain object, as opposed to an array, a class instance, or null. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false

  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** Recursively overlay `over` onto `base`, letting `base` win over explicit `undefined` while preserving property presence. */
function overlayRecords(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base }

  for (const key of Object.keys(over)) {
    const next = over[key]

    if (next === undefined) {
      if (!(key in out))
        out[key] = undefined
      continue
    }

    const prev = out[key]
    out[key] = isPlainRecord(prev) && isPlainRecord(next)
      ? overlayRecords(prev, next)
      : next
  }

  return out
}

/**
 * Preserve env-inferred `app` and `email` defaults when a project ships a
 * minimal partial `config/app.ts` or `config/email.ts` (stacksjs/stacks#3791).
 *
 * Only environment variables that are actually set contribute to the base
 * layer, so omitted keys still fall through to static `defaults` when env is
 * unset, while explicit non-undefined values in the loaded config always win.
 * Exported for tests.
 */
export function mergeLoadedConfigSection(key: string, loaded: unknown): unknown {
  if (!isPlainRecord(loaded))
    return loaded

  if (key === 'app') {
    const envBase: Record<string, unknown> = {}
    const envName = plainEnv('APP_NAME')?.trim()
    const envAppEnv = plainEnv('APP_ENV')?.trim()
    const envUrl = plainEnv('APP_URL')?.trim()
    const rawDebug = plainEnv('DEBUG')?.trim()
    const envKey = plainEnv('APP_KEY')?.trim()
    const rawMaintenance = plainEnv('APP_MAINTENANCE')?.trim()
    const rawComingSoon = plainEnv('APP_COMING_SOON')?.trim()
    const envComingSoonSecret = plainEnv('APP_COMING_SOON_SECRET')?.trim()

    if (envName) envBase.name = envName
    if (envAppEnv) envBase.env = envAppEnv
    if (envUrl) envBase.url = envUrl

    const explicitEnv = typeof loaded.env === 'string' && loaded.env.trim() ? loaded.env.trim() : undefined
    const effectiveEnv = explicitEnv ?? envAppEnv

    if (effectiveEnv === 'production') {
      envBase.debug = false
    }
    else if (rawDebug) {
      envBase.debug = rawDebug.toLowerCase() === 'true'
    }

    if (envKey) envBase.key = envKey
    if (rawMaintenance) envBase.maintenanceMode = rawMaintenance.toLowerCase() === 'true'
    if (rawComingSoon) envBase.comingSoonMode = rawComingSoon.toLowerCase() === 'true'
    if (envComingSoonSecret) envBase.comingSoonSecret = envComingSoonSecret

    return Object.keys(envBase).length > 0 ? overlayRecords(envBase, loaded) : loaded
  }

  if (key === 'email') {
    const derived = deriveProjectDefaults({
      packageName: defaults.app?.name,
      env: envKey => plainEnv(envKey) || undefined,
    })
    const hasEmailName = Boolean(plainEnv('MAIL_FROM_NAME')?.trim() || plainEnv('APP_NAME')?.trim())
    const hasEmailAddress = Boolean(
      plainEnv('MAIL_FROM_ADDRESS')?.trim()
      || derived.emailFromAddress !== defaults.email?.from?.address,
    )
    const from: Record<string, unknown> = {}
    if (hasEmailName) from.name = derived.emailFromName
    if (hasEmailAddress) from.address = derived.emailFromAddress

    return Object.keys(from).length > 0 ? overlayRecords({ from }, loaded) : loaded
  }

  return loaded
}

/**
 * Which of a config's accepted filenames this project actually ships.
 *
 * The first one on disk wins, and the primary name is first, so no project
 * that resolves today resolves differently. Falling through the list rather
 * than importing a missing path keeps the loader's ENOENT handling meaning
 * "this project ships no config of this kind" rather than "the primary name
 * was absent" - which is what made the stx/ui split invisible: `config/stx.ts`
 * is a name stx itself accepts, and this loader read straight past it, leaving
 * `config.ui` undefined while stx reported the file loaded fine
 * (stacksjs/stacks#2446).
 *
 * Both present is ambiguous rather than wrong, so it warns and takes the
 * primary instead of guessing silently.
 */
export function resolveUserConfigName(names: [string, ...string[]], root: string = projectPath()): string {
  const present = names.filter(candidate => existsSync(resolve(root, 'config', `${candidate}.ts`)))

  if (present.length > 1) {
    console.warn(
      `[config] config/${present.join('.ts and config/')}.ts both exist and configure the same thing. `
      + `Using config/${present[0]}.ts; delete the other so every consumer agrees on one.`,
    )
  }

  return present[0] ?? names[0]
}

/**
 * The project's `config/<name>.ts`, resolved against the project root rather
 * than the working directory. `projectPath()` is where the rest of the
 * framework finds the project (its models, migrations and `.env`), and it
 * climbs out of `storage/framework/...`. Resolving against `process.cwd()`
 * instead meant a process started inside the framework tree, such as a core
 * package's own test run, read the project's `.env` but none of its
 * `config/*.ts`, and fell back to the framework defaults without a word:
 * `config.database.default` was `sqlite` with DB_CONNECTION=postgres
 * (stacksjs/stacks#3356).
 */
export function userConfigUrl(name: string, root: string = projectPath()): string {
  return pathToFileURL(resolve(root, 'config', `${name}.ts`)).href
}

/**
 * Load the project's `config/*.ts` files into `overrides` in the background.
 * Each module is imported in parallel and merged on top of the synchronous
 * default. Missing files fall back to `{}` silently — projects don't have to
 * ship every config category.
 *
 * Returns a Promise so callers (e.g. `injectGlobalAutoImports`) can await
 * config readiness when they need the real values rather than defaults.
 */
// Shared readiness Promise — the loader runs once per process, even if this
// module is evaluated twice. Without this anchor, two parallel loads each
// kick off their own `loadUserConfigs()` and only one of them mutates the
// `overrides` instance the live config proxy reads from.
const FORBIDDEN_CACHE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function sanitizeCacheValue(value: unknown): unknown {
  if (Array.isArray(value))
    return value.map(sanitizeCacheValue)

  if (value !== null && typeof value === 'object') {
    const clean: Record<string, unknown> = Object.create(null)

    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (!FORBIDDEN_CACHE_KEYS.has(k))
        clean[k] = sanitizeCacheValue(v)
    }

    return clean
  }

  return value
}

function readCachedConfigSnapshot(root: string): Record<string, unknown> | null {
  const cachePath = resolve(root, 'storage', 'framework', 'cache', 'config.json')
  if (!existsSync(cachePath))
    return null

  try {
    const parsed: unknown = JSON.parse(readFileSync(cachePath, 'utf-8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
      return null

    return sanitizeCacheValue(parsed) as Record<string, unknown>
  }
  catch {
    return null
  }
}

const sharedReady = globalScope[READY_KEY] as Promise<StacksConfig> | undefined
export const overridesReady: Promise<StacksConfig> = sharedReady ?? (() => {
  // A compiled app registers its config before this module is evaluated
  // (`registerBundledConfig`): it has no config/ to read (stacksjs/stacks#3368).
  const bundled = bundledConfig()
  const skipConfigCache = process.env.SKIP_CONFIG_CACHE === 'true'
  const root = bundled ? undefined : projectPath()
  const cachedSnapshot = (!skipConfigLoading && !bundled && !skipConfigCache && root)
    ? readCachedConfigSnapshot(root)
    : null

  const source: ConfigSource = skipConfigLoading
    ? { from: 'skipped', loaded: [], failed: [] }
    : cachedSnapshot
      ? { from: 'cache', root, loaded: Object.keys(cachedSnapshot), failed: [] }
      : bundled ? { from: 'bundled', loaded: [], failed: [] } : { from: 'files', root, loaded: [], failed: [] }

  /** Every loaded file's `validate` export, run with the framework validators. */
  const validators: Array<{ key: string, name: string, validate: (section: unknown) => unknown }> = []

  /** Import `config/<name>.ts` and store its default export as `config.<key>`. */
  async function loadConfigFile(key: string, name: string): Promise<void> {
    const modulePath = bundled ? `config/${name}.ts (compiled in)` : userConfigUrl(name, root)

    try {
      const mod = bundled ? await bundled[name]!() as ConfigModule : await import(modulePath) as ConfigModule

      if (mod?.default !== undefined) {
        (overrides as Record<string, unknown>)[key] = mergeLoadedConfigSection(key, mod.default)
        source.loaded.push(name)
        if (typeof mod.validate === 'function')
          validators.push({ key, name, validate: mod.validate })
      }
    }
    catch (err: unknown) {
      // The directory listing (or bundle) already confirmed this file.
      // A missing module can be one of its imports and must be reported.
      const msg = (err as { message?: string })?.message ?? String(err)
      source.failed.push({ name, error: msg })
      // eslint-disable-next-line no-console
      console.warn(`[config] Failed to load ${String(key)} config from ${modulePath}: ${msg}`)
    }
  }

  async function validateLoadedConfig(namespaceIssues: ConfigValidationIssue[]): Promise<StacksConfig> {
    // Boot-time validation (stacksjs/stacks#1874 F-6). The validators
    // exist in `validators.ts` but were previously never invoked
    // automatically — a typo like `database: { default: 'mysq' }`
    // would slip through and surface as a hard-to-diagnose runtime
    // crash deep inside a query builder. Now: gather all issues,
    // print a structured report, and throw with a clear summary so
    // the bug stops at boot instead of trickling downstream.
    if (skipConfigValidation) {
      for (const issue of namespaceIssues) {
        // eslint-disable-next-line no-console
        console.warn(`[config] ${issue.path}: ${issue.message} (not loaded)`)
      }

      return overrides
    }

    const issues = [
      ...namespaceIssues,
      ...validateConfig(overrides),
      ...await runConfigValidators(validators, overrides as Record<string, unknown>),
    ]

    if (issues.length > 0) {
      // eslint-disable-next-line no-console
      console.error('[config] Configuration issues detected:')

      for (const issue of issues) {
        // eslint-disable-next-line no-console
        console.error(`  • ${issue.path}: ${issue.message}`)
      }

      const summary = issues.map(i => `  • ${i.path}: ${i.message}`).join('\n')
      throw new Error(
        `[config] ${issues.length} configuration issue(s) detected at boot:\n${summary}\n`
        + `Set SKIP_CONFIG_VALIDATION=true to bypass (e.g. when running migrations against partial config).`,
      )
    }

    return overrides
  }

  // Read the config directory once so we only dynamically import files that
  // actually exist on disk instead of firing ~35 failing `import()` calls on
  // every boot.
  const presentConfigFiles = (!skipConfigLoading && !bundled && !cachedSnapshot && root)
    ? new Set(listConfigDirectory(root))
    : null

  const promise = skipConfigLoading
    ? Promise.resolve(overrides).then((loaded) => {
      recordConfigSource(source)
      return loaded
    })
    : cachedSnapshot
      ? Promise.resolve().then(() => {
        for (const [key, section] of Object.entries(cachedSnapshot)) {
          if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue

          ;(overrides as Record<string, unknown>)[key] = section
        }

        recordConfigSource(source)
        return validateLoadedConfig([])
      })
      : Promise.all(USER_CONFIG_FILES.map(async ([key, ...names]) => {
        if (bundled) {
          const name = bundledConfigName(bundled, names)
          if (name === undefined) return

          await loadConfigFile(key, name)
          return
        }

        if (presentConfigFiles) {
          const present = names.filter(candidate => presentConfigFiles.has(`${candidate}.ts`))
          if (present.length === 0) return

          if (present.length > 1) {
            console.warn(
              `[config] config/${present.join('.ts and config/')}.ts both exist and configure the same thing. `
              + `Using config/${present[0]}.ts; delete the other so every consumer agrees on one.`,
            )
          }

          await loadConfigFile(key, present[0]!)
          return
        }

        const name = resolveUserConfigName(names as [string, ...string[]], root)
        if (name === undefined) return

        await loadConfigFile(key, name)
      })).then(async () => {
        // The app's own namespaces load after the framework's, so a framework
        // section is complete before any app file could read it
        // (stacksjs/stacks#3582). A name that cannot be a key, or that is a
        // framework key, is reported and never loaded: it must not shadow the
        // framework section.
        const dirEntries = bundled
          ? Object.keys(bundled).map(name => `${name}.ts`)
          : presentConfigFiles ? [...presentConfigFiles] : listConfigDirectory(root!)
        const { names, issues: namespaceIssues, skipped } = appConfigNamespaces(dirEntries)
      // A file whose name cannot be a key is left alone, as before namespaces
      // existed; say why it is not config.<name>.
      for (const skip of skipped) {
        // eslint-disable-next-line no-console
        console.warn(`[config] ${skip.path}: ${skip.message}`)
      }
      await Promise.all(names.map(name => loadConfigFile(name, name)))
      const app = names.filter(name => source.loaded.includes(name))
      if (app.length) source.app = app

      return validateLoadedConfig(namespaceIssues)
    }).finally(() => {
      // Recorded whether or not validation passed, so a failed boot can say what it read.
      source.loaded.sort()
      recordConfigSource(source)
    })
  globalScope[READY_KEY] = promise
  return promise
})()

/** What the loader reads from a `config/*.ts` module. */
interface ConfigModule {
  default?: unknown
  validate?: (section: unknown) => unknown
}

/** The file names in the project's `config/`, or none when it has no such directory. */
function listConfigDirectory(root: string): string[] {
  try {
    return readdirSync(resolve(root, 'config'))
  }
  catch {
    return []
  }
}

/**
 * Keys an app file may not take. `then` would make `config` look like a
 * Promise to every `await` that touches it, and the `Object.prototype` names
 * are not data keys at all.
 */
function isReservedKey(name: string): boolean {
  return name === 'then' || name in Object.prototype
}

/**
 * The app's config namespaces among `entries` (a `config/` listing), split
 * into the ones that can load and the issues that stop the rest
 * (stacksjs/stacks#3582). Exported for tests.
 */
export function appConfigNamespaces(entries: readonly string[]): { names: string[], issues: ConfigValidationIssue[], skipped: ConfigValidationIssue[] } {
  const frameworkKeys = new Set<string>([
    ...USER_CONFIG_FILES.map(([key]) => key),
    ...Object.keys(defaultsForOverrides()),
    ...Object.keys(defaults),
  ])
  const names: string[] = []
  const issues: ConfigValidationIssue[] = []
  // Files that cannot be a key are left alone, as every non-framework file in
  // config/ was before namespaces existed: refusing to boot over one broke apps
  // that keep a helper or fixture there under a hyphenated name.
  const skipped: ConfigValidationIssue[] = []

  for (const name of appConfigFileNames(entries)) {
    const file = `config/${name}.ts`

    if (!/^[A-Z_$][\w$]*$/i.test(name)) {
      const suggestion = name.replace(/[^\w$]+(.)?/g, (_, next: string | undefined) => next?.toUpperCase() ?? '').replace(/^\d+/, '')
      skipped.push({
        path: file,
        message: `"${name}" is not a valid identifier, so it is not loaded as a config namespace.${suggestion ? ` Rename it to config/${suggestion}.ts to read it as config.${suggestion}.` : ''}`,
      })
      continue
    }

    if (frameworkKeys.has(name)) {
      const owner = USER_CONFIG_FILES.find(([key]) => key === name)
      issues.push({
        path: file,
        message: owner
          ? `would define config.${name}, which the framework reads from config/${owner[1]}.ts. Configure it there, or rename ${file}.`
          : `would define config.${name}, which is a framework config key. Rename ${file}.`,
      })
      continue
    }

    if (isReservedKey(name)) {
      issues.push({ path: file, message: `"${name}" is reserved and cannot be a config key. Rename ${file}.` })
      continue
    }

    names.push(name)
  }

  return { names, issues, skipped }
}

/**
 * Run each config file's `validate` export against the section it exported
 * (stacksjs/stacks#3582). A validator returns nothing (or `true`) when the
 * section is fine, or a message, or a list of messages and
 * `{ path, message }` issues with `path` relative to the section. `false`
 * and a throw are issues too. Exported for tests.
 */
export async function runConfigValidators(
  validators: ReadonlyArray<{ key: string, name: string, validate: (section: unknown) => unknown }>,
  sections: Record<string, unknown>,
): Promise<ConfigValidationIssue[]> {
  const issues: ConfigValidationIssue[] = []

  for (const { key, name, validate } of validators) {
    let result: unknown

    try {
      result = await validate(sections[key])
    }
    catch (err) {
      issues.push({ path: key, message: `validate() in config/${name}.ts threw: ${(err as { message?: string })?.message ?? String(err)}` })
      continue
    }

    if (result === undefined || result === null || result === true)
      continue

    if (result === false) {
      issues.push({ path: key, message: `rejected by validate() in config/${name}.ts` })
      continue
    }

    for (const entry of Array.isArray(result) ? result : [result]) {
      if (typeof entry === 'string') {
        issues.push({ path: key, message: entry })
      }
      else if (entry && typeof entry === 'object' && typeof (entry as { message?: unknown }).message === 'string') {
        const { path, message } = entry as { path?: string, message: string }
        issues.push({ path: path ? `${key}.${path}` : key, message })
      }
      else {
        issues.push({ path: key, message: `validate() in config/${name}.ts returned ${JSON.stringify(entry)}; expected messages or { path, message } issues` })
      }
    }
  }

  return issues
}

/** The first of a config's accepted names the app compiled in, if any. */
function bundledConfigName(bundled: BundledConfig, names: readonly string[]): string | undefined {
  return names.find(candidate => Object.hasOwn(bundled, candidate))
}

export default overrides
