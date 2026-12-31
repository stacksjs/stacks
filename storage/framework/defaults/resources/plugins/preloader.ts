/**
 * Main Preloader
 *
 * This file is loaded before the main (Bun) process is started.
 * You may use this file to preload/define plugins that will
 * automatically be injected into the Bun process.
 */

/**
 * Every global the runtime defined before this file assigned any.
 *
 * Taken first, at module load, because the auto-import loops below write
 * framework exports onto globalThis, and a name the runtime already owns must
 * never be one of them. A hand-kept list of such names is how `Worker` slipped
 * through: `@stacksjs/queue` exports a queue `Worker`, it replaced Bun's Web
 * Worker in every Stacks process, and anything calling `new Worker(url)` built
 * a queue worker instead - stx's image warm-up failed silently, an app's own
 * syntax-highlighter worker broke. `reportError` from `@stacksjs/validation`
 * was overwriting the web `reportError` the same way.
 */
const PLATFORM_GLOBALS_SYMBOL = Symbol.for('stacks.platformGlobals')
const HOST_GLOBALS: ReadonlySet<string> = (() => {
  const existing = (globalThis as Record<PropertyKey, unknown>)[PLATFORM_GLOBALS_SYMBOL]
  const snapshot = existing instanceof Set ? existing as Set<string> : new Set(Object.getOwnPropertyNames(globalThis))
  // A job can import the ORM before the preloader. As in server/src/imports,
  // exclude only models the ORM installed, leaving host-owned names protected.
  const ormAdded = (globalThis as Record<PropertyKey, unknown>)[Symbol.for('stacks.ormModelGlobals')]

  if (ormAdded instanceof Set) {
    for (const name of ormAdded)
      snapshot.delete(name)
  }

  ;(globalThis as Record<PropertyKey, unknown>)[PLATFORM_GLOBALS_SYMBOL] = snapshot
  return snapshot
})()

/**
 * Names never auto-imported onto globalThis, even when the runtime does not
 * define them: another runtime's globals (`window`, `Deno`), module-scope
 * bindings (`require`, `__dirname`), and the ones listed long before the
 * snapshot above existed, kept so nothing that relied on them changes.
 */
const RESERVED_GLOBALS: ReadonlySet<string> = new Set([
  'process', 'globalThis', 'global', 'window', 'self',
  'console', 'require', 'module', 'exports', '__dirname', '__filename',
  'Buffer', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval',
  'setImmediate', 'clearImmediate', 'queueMicrotask',
  'fetch', 'Request', 'Response', 'Headers', 'URL', 'URLSearchParams',
  'TextEncoder', 'TextDecoder', 'Blob', 'File', 'FormData',
  'crypto', 'performance', 'navigator', 'location',
  'Promise', 'Symbol', 'Proxy', 'Reflect', 'WeakMap', 'WeakSet', 'Map', 'Set',
  'Array', 'Object', 'String', 'Number', 'Boolean', 'Date', 'RegExp', 'Error',
  'JSON', 'Math', 'Intl', 'eval', 'isNaN', 'isFinite', 'parseInt', 'parseFloat',
  'encodeURI', 'encodeURIComponent', 'decodeURI', 'decodeURIComponent',
  'Bun', 'Deno', 'Node',
])

/**
 * Whether an auto-import must leave `name` alone: the runtime already defines
 * it, or it is reserved. `hostGlobals` is injectable for tests.
 */
export function isProtectedGlobal(name: string, hostGlobals: ReadonlySet<string> = HOST_GLOBALS): boolean {
  return RESERVED_GLOBALS.has(name) || hostGlobals.has(name)
}

// Skip preloader for fast CLI commands (e.g. `buddy dev`, `buddy --version`) to
// maximize startup speed. We must NOT skip when running a server script directly
// (e.g. `bun --watch storage/framework/core/actions/src/dev/api.ts`) — Bun
// consumes `--watch` so `args` ends up empty in that subprocess, which used to
// trip the `args.length === 0` short-circuit and silently disable auto-imports.
const args = process.argv.slice(2)
const fastCommands = [
  'dev',
  'build',
  'test',
  'lint',
  // Repository documentation tools inspect source without application globals.
  'docs',
  'release',
  '--version',
  '-v',
  'version',
  '--help',
  '-h',
  'help',
  // Database / codegen — must not pull the full auto-import graph (router,
  // orm models, …) before bun-query-builder can diff schemas. A broken
  // `@stacksjs/bun-router` install used to make `generate:migrations` exit 1
  // with no output because the preloader died while loading `@stacksjs/router`.
  'migrate',
  'fresh',
  'seed',
  'generate',
  'make',
  'key:generate',
  'scaffold:crud',
]
const isRepl = !process.argv[1]
// Dependency installation runs package lifecycle scripts before Bun has finished
// linking every workspace package. Loading @stacksjs/env (or the wider auto-import
// graph) from a postinstall script can therefore fail even though the install is
// otherwise valid. Postinstall scripts are bootstrap work and must stay independent
// of the application runtime preloader.
const isPostinstall = process.env.npm_lifecycle_event === 'postinstall'
// runAction starts these framework files directly, with flags rather than a
// Buddy command in argv[2]. They only inspect/release repository metadata.
// Match the framework's source and published layouts, never an app action
// which happens to have the same basename and needs its application globals.
const entrypoint = (process.argv[1] ?? '').replaceAll('\\', '/')
const repositoryAction = '(?:release|bump|generate/lib-entries)\\.[jt]s'
const isRepositoryAction = new RegExp(`(?:^|/)storage/framework/core/actions/src/${repositoryAction}$`).test(entrypoint)
  || new RegExp(`(?:^|/)(?:node_modules|pantry)/@stacksjs/actions/(?:src|dist(?:/src)?)/${repositoryAction}$`).test(entrypoint)
// Generated webview desktop dev entrypoints (`buddy dev:desktop`) register
// bundled config via `runWebviewApp()` before `@stacksjs/config` may load
// (stacksjs/stacks#3766). Skip eager auto-imports so direct invocations and
// Craft relaunches cannot import `@stacksjs/config` ahead of line 1.
const isWebviewDevEntry = /(?:^|\/)\.build\/dev-entry\.ts$/.test(entrypoint)

/**
 * A `buddy` installed once for the whole machine, started in this project.
 *
 * It is only passing through: it finds the project and replaces itself with
 * the project's own `buddy`, which runs this file again, for real. Everything
 * below (the env files, the auto-import graph) would be loaded here, thrown
 * away a moment later, and loaded again: about half a second on every command
 * typed at a project root.
 *
 * Not when this process was itself handed the project (`STACKS_BUDDY_ROOT`):
 * that one is the last, and does the work.
 */
async function isVisitingBuddy(): Promise<boolean> {
  if (isPostinstall || !/(?:^|\/)buddy\/(?:src\/cli\.ts|dist\/cli\.js)$/.test(entrypoint))
    return false
  if (process.env.STACKS_BUDDY_ROOT)
    return false

  try {
    const pathPackage = '@stacksjs/' + 'path'
    const { isVisitingCli } = await import('../../../core/path/src/index.ts').catch(() => import(pathPackage))
    // An installed @stacksjs/path that predates the helper: carry on as before.
    return typeof isVisitingCli === 'function' && isVisitingCli(process.cwd(), entrypoint)
  }
  catch {
    return false
  }
}

const isPassingThrough = await isVisitingBuddy()
const skipPreloader = isRepl || isPostinstall || isRepositoryAction || isPassingThrough || (args.length > 0 && fastCommands.some(cmd => args[0] === cmd || args[0].startsWith(`${cmd}:`)))

if (!skipPreloader) {
  // Detect production/deployment commands and set environment accordingly BEFORE loading env files
  // This ensures the correct .env.{env} file is loaded with proper encryption/decryption
  const productionCommands = ['cloud:remove', 'cloud:rm', 'cloud:destroy', 'cloud:cleanup', 'cloud:clean-up', 'undeploy']
  const isProductionCommand = productionCommands.includes(args[0])

  // Handle deploy command: the env may be positional (`deploy staging`) or a
  // flag (`deploy --staging`). CI deploys use the flag form, so detecting only
  // the positional arg left APP_ENV wrong and loaded the wrong .env file.
  const isDeployCommand = args[0] === 'deploy'

  if (isDeployCommand) {
    const flagEnv = args.includes('--production') || args.includes('--prod')
      ? 'production'
      : args.includes('--staging')
        ? 'staging'
        : args.includes('--development') || args.includes('--dev')
          ? 'development'
          : undefined
    const positionalEnv = args[1] && !args[1].startsWith('-') ? args[1] : undefined
    const deployEnv = flagEnv ?? positionalEnv ?? 'production'
    process.env.APP_ENV = deployEnv
    process.env.NODE_ENV = deployEnv
  }
  else if (isProductionCommand) {
    process.env.APP_ENV = 'production'
    process.env.NODE_ENV = 'production'
  }
}

// Decrypt and load .env files for real command invocations. This is gated on
// isRepl / isPostinstall ONLY, not on the fast-command `skipPreloader`: fast
// commands (migrate, build, seed, ...) DO need decrypted config, which the old
// `skipPreloader` gate wrongly denied them (an encrypted `.env.<env>` never
// decrypted for those commands even with the key present). See stacksjs/stacks#2048.
//
// Postinstall still skips: @stacksjs/env may not be linked yet mid-install, so
// importing it there can fail (see the isPostinstall note above). The REPL keeps
// its original skip. The heavy auto-import graph below stays gated separately via
// `skipAutoImports`.
if (!isRepl && !isPostinstall && !isPassingThrough) {
  // Resolve the vendored source first; the package fallback covers non-standard
  // layouts where defaults is consumed outside the framework layout.
  const envPackage = '@stacksjs/' + 'env'
  const { autoLoadEnv } = await import('../../../core/env/src/plugin.ts')
    .catch(() => import(envPackage))

  // Pass the resolved env so deploy commands deterministically select their
  // matching `.env.<env>` file. autoLoadEnv discovers `.env.keys` by default,
  // replaces ciphertext that Bun preloaded, and preserves genuine shell/CI
  // overrides while applying environment-specific file precedence. quiet: true
  // prevents duplicate logging across multiple processes.
  autoLoadEnv({ quiet: true, env: process.env.APP_ENV })

  // Tell stx and ts-cloud where their state lives before anything imports them.
  // Both keep it under `storage/` in a Stacks app rather than in a dot-directory
  // at the project root, both take the location from their own config, and both
  // read an environment variable ahead of that config — which is also what
  // carries the answer into every process a command spawns. Setting it here
  // means no boot order can leave a library writing to `.stx` / `.ts-cloud`.
  //
  // Guarded because this preload runs before ANY command: an app resolving
  // `@stacksjs/path` from npm can legitimately be on a published version that
  // predates this helper, and a bare call there throws
  // `applyRuntimeDirectoryEnv is not a function` out of a bunfig preload,
  // which takes down every `buddy` invocation including the `install` and
  // `upgrade` that would fix it. Falling through leaves stx and ts-cloud on
  // their own defaults, which is degraded but recoverable.
  const pathPkg = '@stacksjs/' + 'path'
  const { applyRuntimeDirectoryEnv, linkPackagedDefaults } = await import('../../../core/path/src/index.ts')
    .catch(() => import(pathPkg))

  if (typeof applyRuntimeDirectoryEnv === 'function')
    applyRuntimeDirectoryEnv()

  // An app that does not vendor the framework defaults gets a gitignored
  // `storage/framework/defaults` link to the installed package. A fresh clone
  // has no link until something makes one, so boot does: one lstat when it is
  // already there, and a no-op for a vendored tree. Guarded for the same
  // published-version reason as the helper above.
  if (typeof linkPackagedDefaults === 'function')
    linkPackagedDefaults()
  else
    console.warn('[stacks] installed @stacksjs/path has no applyRuntimeDirectoryEnv; stx and ts-cloud will use their default state directories. Run `buddy upgrade` to refresh the framework packages.')
}

// stx template engine plugin
// enables .stx file processing
// NOTE: Commented out until bun-plugin-stx is properly installed
// Uncomment after running: bun add bun-plugin-stx
// eslint-disable-next-line antfu/no-top-level-await
// await import('bun-plugin-stx')

/**
 * Whether a bare `@stacksjs/*` specifier resolves to something belonging to
 * THIS project, and is therefore safe to import.
 *
 * A bare specifier resolves through node_modules, and when that is missing or
 * half-installed bun falls back to its GLOBAL install cache. So a project with
 * a broken install did not fail. It silently booted against whatever published
 * version happened to be sitting in ~/.bun/install/cache, which is worse than
 * loading nothing and completely invisible.
 *
 * It also hung, and that is how it was found. On Linux the first such
 * cache-resolved import never settles: no rejection, no active handles, the
 * process simply stops, so every stage of the preloader after it is silently
 * unreachable. Both callers wrap their import in a `catch` that assumes a bad
 * specifier fails FAST. That holds for one that cannot be resolved at all. It
 * does not hold for one that resolves to a stale copy.
 *
 * ## Why this is a directory probe and not `Bun.resolveSync`
 *
 * The first version of this guard asked `Bun.resolveSync`, which answers the
 * question exactly but pays full module resolution to do it. Measured on a
 * Linux CI runner, a specifier that is NOT in `node_modules` cost **0.9 to 2.0
 * seconds per call**, because bun walks the entire tree and then scans a global
 * cache the install had just filled with 600+ packages. Twenty of those is 20
 * to 40 seconds, so the guard turned a hang into a crawl and the preloader test
 * kept timing out, intermittently, depending on how loaded the runner was.
 *
 * Locating every ancestor `node_modules/@stacksjs` directory once and then
 * asking `existsSync` per package is the same question answered with stat
 * calls: microseconds, and it never touches the global cache. Collecting ALL
 * ancestor scope directories (instead of stopping at the first) matches
 * Node/Bun's `node_modules` walk: if a dependency is nested under
 * `node_modules/@stacksjs/defaults/node_modules/@stacksjs/`, stopping at that
 * first directory would skip every hoisted framework package in the project's
 * own `node_modules/@stacksjs/` (stacksjs/stacks#3740). The default walk is
 * memoised because the answer cannot change within a process.
 *
 * Accepted: a package present in any ancestor `@stacksjs` scope directory,
 * which covers a real install, nested dependencies, monorepo hoisting and a
 * vendored checkout alike (the framework's own core packages are symlinked
 * into it). Anchored on `import.meta.dir` rather than the cwd, so running a
 * command from a subdirectory does not change what loads.
 */
let stacksScopeDirs: readonly string[] | undefined

export async function findStacksScopeDirs(startDir: string = import.meta.dir): Promise<readonly string[]> {
  if (startDir === import.meta.dir && stacksScopeDirs !== undefined)
    return stacksScopeDirs

  const { existsSync } = await import('node:fs')
  const { dirname, join } = await import('node:path')

  const dirs: string[] = []
  let dir = startDir

  for (;;) {
    const candidate = join(dir, 'node_modules', '@stacksjs')
    if (existsSync(candidate))
      dirs.push(candidate)
    const parent = dirname(dir)
    if (parent === dir)
      break

    dir = parent
  }

  if (startDir === import.meta.dir)
    stacksScopeDirs = dirs
  return dirs
}

export async function belongsToThisProject(specifier: string, startDir?: string): Promise<boolean> {
  if (!specifier.startsWith('@stacksjs/'))
    return false

  const scopeDirs = await findStacksScopeDirs(startDir)
  if (scopeDirs.length === 0)
    return false

  const { existsSync } = await import('node:fs')
  const { join } = await import('node:path')

  const pkgName = specifier.slice('@stacksjs/'.length)
  return scopeDirs.some(scopeDir => existsSync(join(scopeDir, pkgName)))
}

function isPreloaderDebugEnabled(): boolean {
  const flag = process.env.STACKS_PRELOADER_DEBUG
  if (flag === '1' || flag === 'true')
    return true

  const debug = process.env.DEBUG
  if (!debug)
    return false

  return debug.split(',').some((token) => {
    const t = token.trim()
    return t === '*' || t === 'stacks:*' || t === 'stacks:preloader'
  })
}

// Auto-import ALL Stacks framework modules into globalThis
// This allows using Action, response, Activity, etc. without ANY imports.
// Exported so server entrypoints (e.g. `dev/api.ts`) can opt back in
// explicitly when needed — see #1835 root cause 3.
export async function loadAutoImports() {
  const { Glob } = await import('bun')
  const { userFunctionFiles } = await import('./user-functions')
  const pathPackage = '@stacksjs/' + 'path'
  const path = await import('../../../core/path/src/index.ts')
    .catch(() => import(pathPackage))

  // 1. Load Stacks framework packages into globalThis
  const stacksPackages = [
    '@stacksjs/actions',
    '@stacksjs/router',
    '@stacksjs/orm',
    '@stacksjs/validation',
    '@stacksjs/strings',
    '@stacksjs/arrays',
    '@stacksjs/objects',
    '@stacksjs/collections',
    '@stacksjs/path',
    '@stacksjs/storage',
    '@stacksjs/env',
    '@stacksjs/config',
    '@stacksjs/logging',
    '@stacksjs/cache',
    '@stacksjs/queue',
    '@stacksjs/events',
    '@stacksjs/notifications',
    '@stacksjs/email',
    '@stacksjs/security',
    '@stacksjs/auth',
    '@stacksjs/database',
    '@stacksjs/error-handling',
    // Signal helpers (`state`, `derived`, `effect`) and browser-side
    // composables (`useDark`, `usePreferredDark`, `useStorage`) need to
    // land in globalThis before step 2 imports any file under
    // resources/functions/ — counter.ts and dark.ts call those at
    // module top level, so missing globals throw and leave the module
    // in TDZ, surfacing later as `Cannot access 'count' before
    // initialization` when the auto-imports barrel re-imports them.
    '@stacksjs/stx',
    '@stacksjs/browser',
  ]

  const debugPreloader = isPreloaderDebugEnabled()

  for (const pkg of stacksPackages) {
    // See `belongsToThisProject`. Skipping is what the `catch` below always
    // meant to do; it just never got the chance for a specifier that resolves
    // to a stale copy instead of failing.
    if (!(await belongsToThisProject(pkg))) {
      if (debugPreloader) {
        const scopeDirs = await findStacksScopeDirs()
        console.error(`[stacks:preloader] skipping ${pkg}: not found in ancestor scope dirs (${scopeDirs.length ? scopeDirs.join(', ') : 'none'})`)
      }
      continue
    }

    try {
      const module = await import(pkg)

      for (const [name, value] of Object.entries(module)) {
        // Skip default exports and anything the runtime already owns
        if (name === 'default' || isProtectedGlobal(name)) continue

        if (typeof value !== 'undefined') {
          Reflect.set(globalThis, name, value)
        }
      }
    }
    catch (error) {
      if (debugPreloader)
        console.error(`[stacks:preloader] failed to import ${pkg}:`, error)
      // Package might not exist or not be built yet
    }
  }

  // 2. Load all functions from resources/functions
  const functionsPath = path.resourcesPath('functions')
  const glob = new Glob('**/*.ts')

  for await (const file of userFunctionFiles(functionsPath)) {

    try {
      const module = await import(file)

      for (const [name, value] of Object.entries(module)) {
        // Skip default exports and anything the runtime already owns
        if (name === 'default' || isProtectedGlobal(name)) continue

        if (typeof value !== 'undefined') {
          Reflect.set(globalThis, name, value)
        }
      }
    }
    catch {
      // Some files may have client-side dependencies, skip them
    }
  }

  // 3. Load all defineModel()-based model instances into globalThis
  // This enables using Post.where('title', 'test') without imports
  // Priority: user models (app/Models) override framework defaults
  const modelDirs = [
    path.userModelsPath(),
    path.defaultsPath('app/Models'),
  ]

  const loadedModels = new Set<string>()

  for (const dir of modelDirs) {
    try {
      for await (const file of glob.scan({
        cwd: dir,
        absolute: true,
        onlyFiles: true,
      })) {
        if (file.endsWith('.d.ts') || file.endsWith('/index.ts')) continue

        const modelName = file.split('/').pop()?.replace('.ts', '') || ''
        if (!modelName || loadedModels.has(modelName) || isProtectedGlobal(modelName)) continue

        try {
          const module = await import(file)

          if (module.default) {
            Reflect.set(globalThis, modelName, module.default)
            loadedModels.add(modelName)
          }
        }
        catch {
          // Model may have unresolved dependencies during bootstrap
        }
      }
    }
    catch {
      // Directory may not exist
    }
  }

  // 4. Load all Job instances from app/Jobs into globalThis
  // This enables using SendWelcomeEmail.dispatch() without imports
  const jobsDir = path.userJobsPath()
  const loadedJobs = new Set<string>()

  try {
    for await (const file of glob.scan({
      cwd: jobsDir,
      absolute: true,
      onlyFiles: true,
    })) {
      if (file.endsWith('.d.ts') || file.endsWith('/index.ts')) continue

      const jobName = file.split('/').pop()?.replace('.ts', '') || ''
      if (!jobName || loadedJobs.has(jobName) || isProtectedGlobal(jobName)) continue

      try {
        const module = await import(file)

        if (module.default) {
          Reflect.set(globalThis, jobName, module.default)
          loadedJobs.add(jobName)
        }
      }
      catch {
        // Job may have unresolved dependencies during bootstrap
      }
    }
  }
  catch {
    // Directory may not exist
  }

  // 5. Load all Controller classes into globalThis
  // This enables using ComingSoonController without imports
  // Priority: user controllers > default controllers
  const controllerDirs = [
    path.userControllersPath(),
    path.defaultsPath('app/Controllers'),
  ]
  const loadedControllers = new Set<string>()

  for (const dir of controllerDirs) {
    try {
      for await (const file of glob.scan({
        cwd: dir,
        absolute: true,
        onlyFiles: true,
      })) {
        if (file.endsWith('.d.ts') || file.endsWith('/index.ts')) continue

        const controllerName = file.split('/').pop()?.replace('.ts', '') || ''
        if (!controllerName || loadedControllers.has(controllerName) || isProtectedGlobal(controllerName)) continue

        try {
          const module = await import(file)

          if (module.default) {
            Reflect.set(globalThis, controllerName, module.default)
            loadedControllers.add(controllerName)
          }
        }
        catch {
          // Controller may have unresolved dependencies during bootstrap
        }
      }
    }
    catch {
      // Directory may not exist
    }
  }
}

// Load auto-imports for server/API contexts (serve, any server process)
// Skip for fast commands (dev, build, test, etc.) and CLI info commands.
// `args[0]` may be undefined when running a script directly (e.g. dev subprocess);
// guard so .includes() doesn't accidentally treat that as a CLI info command.
// `./buddy dev` server subprocesses set STACKS_DEV_SERVER=1. They load only
// what they need themselves — the API injects globals via injectGlobalAutoImports
// and reads the cached package-discovery manifest, while the frontend/docs
// servers never touch models — so the preloader's eager ~800ms auto-import +
// discoverPackages pass is redundant work on the critical boot path. Skip it.
const skipAutoImports = skipPreloader || isWebviewDevEntry || process.env.STACKS_DEV_SERVER === '1' || (args.length > 0 && ['--version', '-v', 'version', '--help', '-h', 'help'].includes(args[0]))

if (!skipAutoImports) {
  await loadAutoImports()

  // Run package auto-discovery after all imports are loaded
  const actionsPackage = '@stacksjs/' + 'actions'

  if (await belongsToThisProject(actionsPackage)) {
    try {
      const { discoverPackages } = await import(actionsPackage)
      await discoverPackages()
    }
    catch (error) {
      if (isPreloaderDebugEnabled())
        console.error('[stacks:preloader] package discovery failed:', error)
      // Discovery may fail during early bootstrap — not critical
    }
  }
  else if (isPreloaderDebugEnabled()) {
    const scopeDirs = await findStacksScopeDirs()
    console.error(`[stacks:preloader] skipping ${actionsPackage} discovery: not found in ancestor scope dirs (${scopeDirs.length ? scopeDirs.join(', ') : 'none'})`)
  }
}
