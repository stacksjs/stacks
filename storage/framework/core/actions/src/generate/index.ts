import type { GeneratorOptions } from '@stacksjs/types'
import * as fs from 'node:fs'
import process from 'node:process'
import { Action } from '@stacksjs/enums'
import { log } from '@stacksjs/logging'
import { frameworkPath, projectPath } from '@stacksjs/path'
import { ExitCode } from '@stacksjs/types'
import { runAction } from '../helpers'
import { generateVsCodeCustomData as genVsCodeCustomData, generateWebTypes as genWebTypes } from '../helpers/vscode-custom-data'
import { generateProjectImages } from './images'
import { generateRouteNames } from './action-types'

export { generateProjectImages } from './images'
export type { GenerateImagesActionOptions } from './images'

// An entity-relationship diagram, derived from the models (#439).
export { generateErd, wrapForTarget } from './erd'
export type { GenerateErdOptions, GenerateErdResult } from './erd'

// Vitess keyspace VSchema, derived from the model relationship graph.
export { generateVSchema } from './vschema'
export type { GenerateVSchemaOptions, GenerateVSchemaResult } from './vschema'

// import { files } from '@stacksjs/storage'

export async function invoke(options?: GeneratorOptions): Promise<void> {
  if (options?.types)
    await generateTypes(options)
  else if (options?.entries)
    await generateLibEntries(options)
  else if (options?.webTypes)
    await generateWebTypes()
  else if (options?.customData)
    await generateVsCodeCustomData()
  else if (options?.ideHelpers)
    await generateIdeHelpers()
  else if (options?.componentMeta)
    await generateComponentMeta()
  else if (options?.coreSymlink)
    await generateCoreSymlink()
  // else if (options?.modelFiles)
  //   await generateModelFiles()
  else if (options?.openApiSpec)
    await generateOpenApiSpec()
  else if (options?.images)
    await generateProjectImages({ verbose: options?.verbose })
  else
    await generateEverything(options)
}

/**
 * `buddy generate` with no flag selected.
 *
 * The chain above is a flag-gated `else if`, so no flag meant no branch: the
 * command did its nothing and exited 0. That is the behaviour AGENTS.md already
 * documents against ("Regenerate with `buddy generate`"), and it silently
 * defeats any freshness check built on it - regenerate-then-diff cannot fail
 * when the regenerate step is a no-op.
 *
 * Runs the generators that produce committed, deterministic artifacts. Images
 * are excluded deliberately: they are expensive, they reach for external
 * services, and they have their own `--images` flag.
 */
async function generateEverything(options?: GeneratorOptions): Promise<void> {
  log.info('Generating types, entry points, component meta and the OpenAPI spec...')

  /*
   * Discover installed packages FIRST, because this command is the one place
   * that could not see them.
   *
   * The auto-import barrels include the models and jobs a discovered package
   * ships, read from the discovery manifest. Everywhere else that manifest is
   * already current by the time generation runs: `buddy dev` discovers
   * explicitly before it regenerates, and any command that goes through the
   * preloader gets `discoverPackages()` on the way in.
   *
   * `generate` is a `fastCommand` (defaults/resources/plugins/preloader.ts),
   * so it skips the preloader and got neither. That made it the only command
   * whose regeneration was package-blind - and it is the command that
   * `check-generated-barrels.ts` tells you to run when a barrel is stale, so
   * the documented remedy could not fix a barrel that was stale for this
   * reason. It could produce one: regenerating here dropped a package's jobs
   * from `jobs.ts`, which CI then regenerated WITH, having discovered them.
   */
  try {
    const { discoverPackages } = await import('../discover-packages')
    await discoverPackages()
  }
  catch {
    // An unreadable package tree is not a reason to refuse to regenerate the
    // application's own artifacts, which is most of what this command does.
  }

  // Types first: the name registries it refreshes are what the later
  // generators read, so the order is a dependency rather than a preference.
  await generateTypes({ ...options, types: true })
  await generateLibEntries({ ...options, entries: true })
  await generateOpenApiSpec()

  /*
   * The remaining generators are reachable by their own flag but deliberately
   * not run here, because each is currently broken and this command is supposed
   * to succeed:
   *
   * - `--web-types`, `--ide-helpers` and `--custom-data` shell out to npm
   *   scripts (`generate:web-types`, `generate:ide-helpers`,
   *   `generate:custom-data`) that are defined in no package.json in the repo,
   *   so all three fail on invocation.
   * - `--component-meta` rewrites `core/custom-elements.json` with
   *   `"tags": undefined` - not valid JSON. `JSON.stringify(undefined)` returns
   *   `undefined` rather than a string, and the template interpolates it
   *   literally. It only misbehaves inside the CLI: `library.webComponents.tags`
   *   resolves in a plain Bun process and is undefined there, so the guard the
   *   same file already uses for web-types (`?? []`) would paper over a config
   *   resolution difference rather than fix it.
   *
   * Tracked in stacksjs/stacks#2411.
   */

  log.success('Generated')
}

export function generate(options: GeneratorOptions): Promise<void> {
  return invoke(options)
}

export async function generateLibEntries(options: GeneratorOptions): Promise<void> {
  const result = await runAction(Action.GenerateLibraryEntries, {
    ...options,
    cwd: projectPath(),
  })

  if (result.isErr) {
    await log.error('There was an error generating your library entry points', result.error)
    process.exit(ExitCode.FatalError)
  }

  log.success('Library entry points generated successfully')
}

export async function generateWebTypes(): Promise<void> {
  /*
   * Calls the implementation instead of shelling out to `generate:web-types`,
   * an npm script defined in no package.json in the repo (stacksjs/stacks#2411).
   * The work was always here, in `helpers/vscode-custom-data.ts`; the wrapper
   * just never reached it.
   *
   * It did not even fail cleanly: `runNpmScript` printed "the script does not
   * exist" and returned Ok, so this logged success over a file it never wrote.
   */
  await genWebTypes()
}

export async function generateVsCodeCustomData(): Promise<void> {
  const result = await genVsCodeCustomData()

  if (result.isErr) {
    await log.error('There was an error generating the custom-elements.json file.', result.error)
    process.exit(ExitCode.FatalError)
  }

  log.success('Successfully generated the custom-elements.json file')
}

export async function generateIdeHelpers(): Promise<void> {
  // Same as above: `generate:ide-helpers` is not a script that exists, and the
  // two files it was supposed to produce are produced right here
  // (stacksjs/stacks#2411).
  await genWebTypes()
  await genVsCodeCustomData()

  log.success('Successfully generated IDE helpers')
}

export async function generateComponentMeta(): Promise<void> {
  const result = await genVsCodeCustomData()

  if (result.isErr) {
    await log.error('There was an error generating your component meta information.', result.error)
    process.exit(ExitCode.FatalError)
  }

  log.success('Successfully generated component meta information')
}

export async function generateTypes(_options?: GeneratorOptions): Promise<void> {
  /*
   * Environment variables are NOT generated. `config/env.ts` declares them with
   * `defineEnv`, and `storage/framework/types/env.d.ts` reads that schema to
   * extend `StacksEnv` - so a variable is typed from its validator, the same on
   * a fresh clone, in CI and in production.
   *
   * Model events, model/table names, gates, policies, and authenticated user
   * columns are NOT generated either - their `.d.ts` files derive them directly
   * from the runtime barrels and app modules via mapped types.
   */

  /*
   * The name registries: actions, listeners, policies, middleware, jobs,
   * models, validators, controllers, email templates.
   *
   * These are runtime maps under `storage/framework/auto-imports/`, and the
   * name types are `keyof` over them - so refreshing them here keeps the
   * runtime and the compiler on one list.
   */
  try {
    const { generateAutoImportFiles } = await import('@stacksjs/server')
    await generateAutoImportFiles()
  }
  catch (error) {
    log.debug('[generate:types] Could not refresh the auto-import registries', { error })
  }

  // Route names last, because loading the route table needs the registries
  // above: a route file names an action, and the resolver reads the map.
  await generateRouteNames()

  /*
   * The server auto-import declarations, which describe every global the
   * runtime injects (`declare global { const ... }`). TypeScript cannot derive
   * bare lexical globals with a mapped type, so this is one of the few files
   * that genuinely has to be generated.
   */
  try {
    /*
     * Generate canonically: every framework feature on, every optional model
     * module scanned, regardless of which config files this project carries.
     *
     * These declarations get committed, so they need one answer rather than
     * one per project. Scoped to this call and restored afterwards.
     */
    const previous = process.env.STACKS_CANONICAL_FEATURES
    process.env.STACKS_CANONICAL_FEATURES = '1'

    try {
      const { generateServerAutoImportTypes } = await import('@stacksjs/server')
      await generateServerAutoImportTypes()
    }
    finally {
      if (previous === undefined)
        delete process.env.STACKS_CANONICAL_FEATURES
      else
        process.env.STACKS_CANONICAL_FEATURES = previous
    }
  }
  catch (error) {
    log.debug('[generate:types] Could not refresh server auto-import declarations', { error })
  }

  log.success('Types were generated successfully')
}

export interface WatchTypesOptions extends GeneratorOptions {
  /** Override watched directories (used by tests and scoped watchers). */
  watchDirs?: readonly string[]
  /** Debounce window in milliseconds (default 200ms). */
  debounceMs?: number
  /** Custom regeneration runner (defaults to `generateTypes` + `buildDatabaseSchema`). */
  regenerate?: () => Promise<void>
}

/**
 * Watch source directories that feed Stacks' minimal generated artifacts
 * (runtime auto-import barrels, named route map, server globals, and SQL-only
 * database schema declarations) and regenerate automatically on changes.
 *
 * Debounced so a multi-file save coalesces into a single pass. If another save
 * lands while a pass is already running, one trailing pass is queued instead
 * of dropping the change.
 */
export async function watchTypes(options?: WatchTypesOptions, signal?: AbortSignal): Promise<void> {
  const watched = options?.watchDirs
    ? [...options.watchDirs]
    : await (async (): Promise<string[]> => {
        /*
         * Every directory a generated artifact is built from.
         *
         * `autoImportSourceDirs()` is the same list the staleness check uses, so
         * the watcher and the "is it out of date" check cannot disagree about
         * what the registries are derived from.
         *
         * `routes/` and `app/Routes.ts` are added on top because route names
         * come from chained `.name()` calls that require loading the route table.
         *
         * Nothing here is written to by regeneration, which writes into
         * `storage/framework/{auto-imports,types}/` and `database/types.d.ts`,
         * so there is no self-triggering loop.
         */
        const registrySources = await (async (): Promise<string[]> => {
          try {
            const { autoImportSourceDirs } = await import('@stacksjs/server')
            return autoImportSourceDirs()
          }
          catch {
            return []
          }
        })()

        return [
          ...registrySources,
          projectPath('config'),
          projectPath('database/migrations'),
          projectPath('app'),
          projectPath('routes'),
        ].filter((dir, index, all) => all.indexOf(dir) === index)
      })()

  const debounceMs = options?.debounceMs ?? 200
  const runRegenerate = options?.regenerate ?? (async () => {
    await generateTypes(options)

    try {
      const { buildDatabaseSchema } = await import('@stacksjs/orm')
      await buildDatabaseSchema()
    }
    catch (err) {
      log.debug('[generate:types --watch] skipped db schema refresh:', { error: err })
    }
  })

  log.info(`[generate:types --watch] watching ${watched.length} directories`)

  let pending: ReturnType<typeof setTimeout> | null = null
  let inflight = false
  let rerunNeeded = false
  let stopped = false

  const execute = async (): Promise<void> => {
    if (stopped)
      return

    if (inflight) {
      rerunNeeded = true
      return
    }

    inflight = true

    try {
      do {
        rerunNeeded = false
        if (stopped)
          break

        try {
          log.info('[generate:types --watch] change detected, regenerating...')
          await runRegenerate()
          log.success('[generate:types --watch] types up to date')
        }
        catch (err) {
          log.error('[generate:types --watch] regeneration failed:', err)
        }
      } while (rerunNeeded && !stopped)
    }
    finally {
      inflight = false
    }
  }

  const trigger = (): void => {
    if (stopped)
      return

    if (inflight) {
      rerunNeeded = true
      return
    }

    if (pending)
      clearTimeout(pending)
    pending = setTimeout(() => {
      pending = null
      void execute()
    }, debounceMs)
  }

  if (signal?.aborted)
    return

  const watchers: fs.FSWatcher[] = []

  for (const dir of watched) {
    try {
      if (!fs.existsSync(dir)) continue

      const w = fs.watch(dir, { recursive: true }, () => trigger())
      watchers.push(w)
    }
    catch (err) {
      log.warn(`[generate:types --watch] cannot watch ${dir}: ${err}`)
    }
  }

  if (watchers.length === 0) {
    log.warn('[generate:types --watch] no directories to watch - exiting')
    return
  }

  await new Promise<void>((resolve) => {
    const stop = () => {
      stopped = true
      log.info('[generate:types --watch] stopping')
      if (pending) clearTimeout(pending)

      for (const watcher of watchers) {
        try { watcher.close() }
        catch { /* best-effort teardown */ }
      }

      resolve()
    }
    if (signal)
      signal.addEventListener('abort', stop, { once: true })
    else
      process.once('SIGINT', stop)
  })
}

export async function generateSeeder(): Promise<void> {
  // await seed()
}

/**
 * Drops a `.framework` symlink in the project root pointing at
 * `storage/framework`, so core developers can `cd .framework` instead of typing
 * the full path. Purely a convenience; nothing in the framework depends on it.
 *
 * It used to be called `.stacks`, which now collides with the pre-relocation
 * name of the runtime scratch directory (see `ensureRuntimeDirectories`).
 */
export async function generateCoreSymlink(): Promise<void> {
  const link = projectPath('.framework')

  // Through fs, not `rm -f`/`ln -s` strings: runCommand splits those on
  // whitespace, so a project path with a space in it linked the wrong path.
  // lstat rather than existsSync, which follows the link and misses a
  // dangling one; anything that is not a link is left alone.
  try {
    if (!fs.lstatSync(link).isSymbolicLink())
      return

    fs.unlinkSync(link)
  }
  catch {
    // Nothing there yet.
  }

  fs.symlinkSync(frameworkPath(), link)
}

export async function generateOpenApiSpec(): Promise<void> {
  // Lazy import to avoid pulling in @stacksjs/router (and bun-router) at module load time
  const { generateOpenApi } = await import('@stacksjs/api')
  await generateOpenApi()

  log.success('Successfully generated Open API Spec')
}
