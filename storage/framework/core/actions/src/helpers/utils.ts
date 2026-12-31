import type { Action as ActionType, RunnableActions } from '../index'
import type { Result } from '@stacksjs/error-handling'
import type { ActionOptions, CliOptions, CommandError, Subprocess } from '@stacksjs/types'
import { existsSync } from 'node:fs'
import { delimiter, dirname, join, resolve, sep } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { buddyOptionArgs, runCommand } from '@stacksjs/cli'
import { app } from '@stacksjs/config'
import { Action as ActionEnum } from '@stacksjs/enums'
import { err, handleError, ok } from '@stacksjs/error-handling'
import { log } from '@stacksjs/logging'
import * as p from '@stacksjs/path'

const coreActionNames = new Set<string>(Object.values(ActionEnum))

/** An action name, as narrow as the application has made it. */
export type RunnableActionName = keyof RunnableActions extends never
  ? string
  : Extract<keyof RunnableActions, string>

/**
 * What `runAction` accepts.
 *
 * This used to be
 *
 *   type ActionPath = string // TODO: narrow this by automating its generation
 *   type ActionName = string // TODO: narrow this by automating its generation
 *   type Action = ActionPath | ActionName | string
 *
 * where all three members were `string`, so the union collapsed to `string`:
 * no name was checked and none was offered as a completion. The registry the
 * TODOs are asking for exists now, and `schedule.action()` already reads it.
 *
 * `(string & {})` rather than a bare `string` keeps the declared names as
 * completions while still admitting the paths that are legitimately dynamic -
 * `runAction('dev/views')` is a framework entry point, not an app action, and
 * a `/actions/:name` route passes one straight through. A bare `string` in the
 * union would erase the other members, which is the bug being fixed.
 */
// eslint-disable-next-line ts/ban-types -- `string & {}` keeps literal completions alive
type Action = RunnableActionName | (string & {})

/**
 * Validate an action specifier before turning it into filesystem candidate paths.
 * Rejects NUL bytes, backslashes, leading slashes, and `.`/`..` path segments.
 */
export function isValidActionName(action: string): boolean {
  if (typeof action !== 'string')
    return false

  const trimmed = action.trim()
  if (!trimmed || trimmed !== action)
    return false
  if (action.includes('\0') || action.includes('\\') || action.startsWith('/'))
    return false

  const segments = action.split('/')
  if (segments.some(seg => !seg || seg === '.' || seg === '..'))
    return false

  return true
}

function resolveWithinBase(base: string, rel: string): string | null {
  const normalizedBase = resolve(base)
  const candidate = resolve(normalizedBase, rel)
  const prefix = normalizedBase.endsWith(sep) ? normalizedBase : `${normalizedBase}${sep}`
  return candidate.startsWith(prefix) ? candidate : null
}

export function publishedActionCandidates(action: string, packageRoot?: string): string[] {
  if (!isValidActionName(action))
    return []

  let root = packageRoot

  if (!root) {
    try {
      const pkgUrl = import.meta.resolve('@stacksjs/actions/package.json')
      if (pkgUrl)
        root = dirname(fileURLToPath(pkgUrl))
    }
    catch {
      return []
    }
  }

  if (!root)
    return []

  return [
    resolveWithinBase(root, `dist/${action}.js`),
    resolveWithinBase(root, `dist/src/${action}.js`),
    resolveWithinBase(root, `src/${action}.ts`),
  ].filter((candidate): candidate is string => candidate !== null)
}

/**
 * Resolve the framework from source when this project has its source.
 *
 * Asked of wherever the project installs, as the `buddy` launcher does: an app
 * installed by Pantry has no node_modules, and a probe there alone sent every
 * action to a `dist` the vendored source had never built.
 */
export function developmentConditionForProject(projectRoot: string): string {
  return existsSync(join(projectRoot, 'storage/framework/core'))
    && ['node_modules', 'pantry'].some(directory => existsSync(join(projectRoot, directory, '@stacksjs/env/src/index.ts')))
    ? '--conditions=development'
    : ''
}

/**
 * Build the lookup path for action subprocesses.
 *
 * Installed application dependencies are authoritative. Pantry is a fallback
 * for compiled tools that need packages which are not installed in the app;
 * putting it first lets an old local Pantry snapshot silently shadow the
 * versions locked in node_modules during migrations and production deploys.
 */
export function actionNodePath(projectRoot: string, existingNodePath?: string): string {
  const nodeModulesPath = join(projectRoot, 'node_modules')
  const pantryPath = join(projectRoot, 'pantry')
  const paths = [nodeModulesPath]

  for (const entry of existingNodePath?.split(delimiter) ?? []) {
    if (entry && entry !== nodeModulesPath && entry !== pantryPath && !paths.includes(entry))
      paths.push(entry)
  }

  paths.push(pantryPath)
  return paths.join(delimiter)
}

/**
 * Resolve a core-action name (e.g. `route/list`, `queue/status`, `dev/api`) to
 * an on-disk file path that `bun` can execute.
 *
 * Resolution order:
 *   1. `storage/framework/core/actions/src/<action>.ts` — userland override
 *      (kept first so `buddy publish:core actions` still wins).
 *   2. `@stacksjs/actions/dist/src/<action>.js` — published, minified JS.
 *      Preferred over TS source because each action invocation is its own
 *      `bun` subprocess — minified JS skips transpilation and parses faster
 *      on cold start.
 *   3. `@stacksjs/actions/src/<action>.ts` — TS source. Final fallback for
 *      installs that ship source but no dist (workspace links during
 *      framework dev).
 *
 * Returns the first candidate that exists on disk, or `null` if none do.
 *
 * Note on resolution mechanics: we first locate the package root via
 * `import.meta.resolve('@stacksjs/actions/package.json')` and then build
 * subpaths off it manually. Going through the `./*` exports map doesn't
 * work because the `bun` condition rewrites `dist/src/foo.js` to
 * `src/dist/src/foo.js` (the conditional remap happens with `*` substituted
 * into the pattern's right-hand side). Looking up the package root once
 * and joining gives us a direct on-disk path regardless of the exports
 * field shape.
 */
export async function resolveActionFile(action: string, projectRoot?: string): Promise<string | null> {
  if (!isValidActionName(action))
    return null

  const candidates: string[] = []
  const addCandidate = (base: string, rel: string): void => {
    const resolved = resolveWithinBase(base, rel)
    if (resolved)
      candidates.push(resolved)
  }

  // 1) User override path (legacy framework directory). `projectRoot` is set
  //    when the action runs in a different project than this process booted
  //    from (see `userActionsBase` in runAction) so its vendored core wins
  //    over the host project's.
  if (projectRoot) {
    addCandidate(join(projectRoot, 'storage/framework/core/actions/src'), `${action}.ts`)
    candidates.push(...publishedActionCandidates(action, join(projectRoot, 'node_modules/@stacksjs/actions')))
  }

  addCandidate(p.actionsPath('src'), `${action}.ts`)

  // 2/3) Find the @stacksjs/actions package root, then look for a built
  //      action JS alongside its TS source. Wrapped in try/catch because
  //      the package may not be installed at all in some layouts.
  // The build emits a flat `dist/` (root: './src'), so `dist/<action>.js`
  // is the current layout. `dist/src/<action>.js` is kept as a fallback for
  // older published packages that shipped the nested layout.
  candidates.push(...publishedActionCandidates(action))

  for (const candidate of candidates) {
    if (await Bun.file(candidate).exists()) return candidate
  }

  return null
}

/**
 * Run an Action the Stacks way.
 *
 * @param action The action to invoke.
 * @param options The options to pass to the command.
 * @returns The result of the command.
 */
export async function runAction(action: Action, options?: ActionOptions): Promise<Result<Subprocess, CommandError>> {
  log.debug(`[action] Running: ${action}`)

  if (!isValidActionName(action))
    return err(new Error(`Invalid action name: "${action}"`))

  // Special case: hand off to the canonical views entry (STX i18n, /locale proxy, etc.)
  if (action === 'dev/views') {
    try {
      const nodePath = actionNodePath(p.projectPath(), process.env.NODE_PATH)

      if (process.env.NODE_PATH !== nodePath) {
        process.env.NODE_PATH = nodePath
        require('module').Module._initPaths?.()
      }

      // The first two are vendored layouts. The published candidates are the
      // ones an app that runs on the installed @stacksjs packages has, and
      // without them `dev/views` resolved to nothing there: `buddy dev` still
      // started the API and docs servers, so the only symptom was a frontend
      // that never came up.
      const viewsEntries = [
        p.projectPath('storage/framework/core/actions/src/dev/views.ts'),
        p.frameworkPath('actions/src/dev/views.ts'),
        ...publishedActionCandidates('dev/views'),
      ]

      for (const entry of viewsEntries) {
        if (existsSync(entry)) {
          await import(entry)
          // eslint-disable-next-line no-unreachable
          return ok({} as Subprocess)
        }
      }

      return err(new Error('dev/views entry not found'))
    }
    catch (error) {
      return err(new Error(`Failed to start dev server: ${error}`))
    }
  }

  // Quick check: does this look like a core action? (contains a slash or is a common core action name)
  // Most core actions are like "dev/views", "build/app", etc.
  const isLikelyCoreAction = action.includes('/') || ['dev', 'build', 'install', 'upgrade', 'migrate'].some(prefix => action.startsWith(prefix))

  // Normalize an explicit cwd once against the invoking process before resolving
  // action files or spawning a child that changes into that directory, so a
  // relative cwd is never applied twice (stacksjs/stacks#3290).
  const normalizedCwd = options?.cwd ? resolve(String(options.cwd)) : undefined

  // `app/Actions` of the project the action runs IN, which is not necessarily
  // the project this process booted from: `buddy new` scaffolds into a fresh
  // directory and then runs actions there via `options.cwd`. `p.userActionsPath()`
  // derives from `process.cwd()`, so without honoring the override the scan
  // below targets the host project (e.g. the directory `buddy new` was invoked
  // from, which has no `app/` at all).
  const userActionsBase = normalizedCwd ? join(normalizedCwd, 'app/Actions') : p.userActionsPath()

  // Bun.Glob#scan rejects with ENOENT when `cwd` does not exist, and this call
  // site is not wrapped — an uncaught rejection kills the CLI. A project
  // without `app/Actions` simply has no user actions to match.
  const unloadable: string[] = []

  if (!isLikelyCoreAction && existsSync(userActionsBase)) {
    // Only scan user actions if it's NOT likely a core action
    const glob = new Bun.Glob('**/*.{ts,js}')
    const scanOptions = { cwd: userActionsBase, onlyFiles: true, absolute: true }

    // First pass: only check filenames, don't import anything
    const matchingFiles: string[] = []
    const basePath = resolve(userActionsBase)
    const basePrefix = basePath.endsWith(sep) ? basePath : `${basePath}${sep}`

    for await (const file of glob.scan(scanOptions)) {
      const resolvedFile = resolve(file)
      if (!resolvedFile.startsWith(basePrefix))
        continue

      // Normalize the file path relative to basePath to match the action name
      // e.g., /path/to/app/Actions/SomeAction.ts -> SomeAction
      const relativePath = resolvedFile.slice(basePrefix.length).replace(/\\/g, '/').replace(/\.(ts|js)$/, '')

      // A built-in action is overridden only by the file at its own path
      // (`app/Actions/release.ts` for `release`). Matching it by suffix would
      // hand `buddy release` to any `app/Actions/<Domain>/release.ts`, a
      // module that was never written as that command.
      const isOverride = relativePath === action || (!coreActionNames.has(action) && relativePath.endsWith(`/${action}`))

      if (isOverride) {
        // Direct filename match - import and execute immediately
        log.debug(`[action] Resolved: ${action} → ${resolvedFile}`)
        const imported = await import(resolvedFile)
        const mod = (imported?.default ?? imported) as ActionType
        return await mod.handle(undefined as unknown as Parameters<ActionType['handle']>[0]) as unknown as Result<Subprocess, CommandError>
      }
      // Collect all files for potential name matching (only if direct match fails)
      matchingFiles.push(resolvedFile)
    }

    // Built-in names already have a core entry. Importing every application
    // action to rediscover them can execute unrelated worker entry points or
    // other module-level effects. Keep explicit filename overrides above and
    // reserve name-based discovery for application actions.
    for (const file of coreActionNames.has(action) ? [] : matchingFiles) {
      let mod: ActionType

      try {
        const imported = await import(file)
        mod = (imported?.default ?? imported) as ActionType
      }
      catch (error) {
        // It may be the action asked for: its name is inside the file.
        unloadable.push(`${file}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      // Outside the `try`: what the action itself throws is not "not found".
      if (mod?.name === action && typeof mod.handle === 'function') {
        log.debug(`[action] Resolved: ${action} → ${file}`)
        return await mod.handle(undefined as unknown as Parameters<ActionType['handle']>[0]) as unknown as Result<Subprocess, CommandError>
      }
    }
  }

  // Resolve the core action file. Three locations are tried, in order, so a
  // project can opt into shipping `storage/framework/core` (legacy / override)
  // OR rely solely on the installed `@stacksjs/actions` package:
  //
  //   1. `storage/framework/core/actions/src/<action>.ts` — userland override,
  //      same path the framework has always used. If the file exists here it
  //      always wins, so `buddy publish:core actions` keeps working.
  //   2. `node_modules/@stacksjs/actions/src/<action>.ts` — published TS source
  //      (the package's `./*` export pattern lets `bun` execute it directly).
  //   3. `node_modules/@stacksjs/actions/dist/src/<action>.js` — fallback for
  //      published builds that ship JS only.
  //
  // Bun resolves either an absolute path or a `bun .../foo.ts` arg the same
  // way, so we just pick the first existing candidate and hand it to `bun`.
  const path = await resolveActionFile(action, normalizedCwd)

  if (!path) {
    const broken = unloadable.length > 0
      ? `. ${unloadable.length === 1 ? 'This file' : 'These files'} in app/Actions could not be loaded and may be it:\n${unloadable.join('\n')}`
      : ''
    return err(new Error(`Action '${action}' not found in app/Actions, storage/framework/core/actions/src or @stacksjs/actions${broken}`))
  }

  log.debug(`[action] Resolved: ${action} → ${path}`)

  // STX dashboard and desktop actions own their source watcher and HMR server.
  // Wrapping them in Bun's process-level watch mode tears down the listening
  // socket on the first component edit; the re-exec then exits and leaves the
  // advertised dashboard port closed. Other dev actions still use Bun watch.
  const isDevAction = action.startsWith('dev/')
  const watchFlag = developmentWatchFlag(action)
  // Match the top-level `buddy` launcher: vendored workspace packages ship
  // source but may not have been built yet, so their `bun` export can point at
  // a missing/stale dist file. Keep the development condition on child action
  // processes instead of silently dropping it at this spawn boundary.
  const developmentCondition = developmentConditionForProject(p.projectPath())
  // Dev actions manage their own config — don't pass CLI flags that trigger dep loading
  // An argv array, not a joined string: `runCommand` splits a string on
  // whitespace without a shell, so a value or a path containing a space was
  // cut into several arguments (see `buddyOptionArgs`).
  const { replaceProcess, ...rawForwardedOptions } = options ?? {}
  const forwardedOptions = normalizedCwd
    ? { ...rawForwardedOptions, cwd: normalizedCwd }
    : rawForwardedOptions
  const opts = isDevAction || !options ? [] : buddyOptionArgs(forwardedOptions as Record<string, unknown>)
  // Only optional launcher flags may disappear. An empty option value is
  // still an argv token: dropping it turns `--model ''` into `--model true`.
  const cmd = [...['bun', developmentCondition, watchFlag, path].filter(Boolean), ...opts]

  // Ensure pantry packages are resolvable via NODE_PATH
  // This allows compiled pantry packages (e.g., bun-plugin-stx/serve.js) to
  // import their dependencies like @stacksjs/stx at runtime
  const nodePath = actionNodePath(p.projectPath(), process.env.NODE_PATH)

  // Dev actions manage their own output (buffered banners, etc.), so inherit
  // stdout/stderr by default. Suppress with quiet (used by multi-server mode).
  const shouldInherit = options?.verbose || (isDevAction && !options?.quiet)

  const optionsWithCwd: CliOptions = {
    ...options,
    cwd: normalizedCwd || p.projectPath(),
    // A supervisor can signal only buddy, rather than its whole process group.
    // The queue worker owns the actual drain and must receive that signal.
    forwardSignals: action === ActionEnum.QueueWork || options?.forwardSignals,
    stdout: shouldInherit ? 'inherit' : undefined,
    stderr: shouldInherit ? 'inherit' : undefined,
    // Dev server subprocesses (`bun --watch dev/*.ts`) run the bunfig preloader
    // with empty argv, so it can't tell them apart from a server boot and runs
    // the full ~800ms auto-import + package-discovery pass on EVERY server. That
    // work is redundant for the API (api.ts injects its own globals via
    // injectGlobalAutoImports) and pure waste for the frontend/docs servers,
    // which never touch models. Flag the subprocess so the preloader skips it.
    env: {
      ...options?.env,
      NODE_PATH: nodePath,
      ...(isDevAction ? { STACKS_DEV_SERVER: '1' } : {}),
      ...(isDevAction && options?.verbose ? { STACKS_DEV_VERBOSE: '1' } : {}),
    },
  }

  // Nothing is left for this process to do but wait, and a server runs for
  // hours: hand it this process instead of a child of it. The same Bun that
  // is running this is the one `bun` names, since the launcher puts it first
  // on PATH. Where a process cannot be replaced, the child below is the
  // answer it has always been.
  if (replaceProcess && typeof process.execve === 'function') {
    process.chdir(String(optionsWithCwd.cwd))
    process.execve(process.execPath, [process.execPath, ...cmd.slice(1)], { ...process.env, ...optionsWithCwd.env } as Record<string, string>)
  }

  const result = await runCommand(cmd, optionsWithCwd)
  log.debug(`[action] Completed: ${action}`)
  return result
}

export function developmentWatchFlag(action: Action): string {
  if (!action.startsWith('dev/'))
    return ''

  return action === 'dev/dashboard' || action === 'dev/desktop' ? '' : '--watch'
}

/**
 * Run Actions the Stacks way.
 *
 * @param actions The actions to invoke.
 * @param options The options to pass to the command.
 * @returns The result of the command.
 */
export async function runActions(
  actions: Action[],
  options?: ActionOptions,
): Promise<Result<unknown, CommandError | string>> {
  if (!actions.length)
    return err('No actions were specified')

  for (const action of actions) {
    if (!hasAction(action))
      return err(`The specified action "${action}" does not exist`)
  }

  return await runActionSequence(actions, options)
}

export async function runActionSequence<TResult = unknown>(
  actions: Action[],
  options: ActionOptions | undefined,
  runner: (action: Action, options?: ActionOptions) => Promise<Result<TResult, CommandError>> = runAction as unknown as (action: Action, options?: ActionOptions) => Promise<Result<TResult, CommandError>>,
): Promise<Result<TResult, CommandError>> {
  let result: Result<TResult, CommandError> | undefined

  for (const action of actions) {
    result = await runner(action, options)
    if (result?.isErr)
      return result
  }

  return result ?? ok(undefined as TResult)
}

// looks in most common locations
export function hasAction(action: Action): boolean {
  if (!isValidActionName(action))
    return false

  // Use direct fs existence checks instead of globSync — node:fs.globSync
  // does NOT match literal absolute paths even when the file exists
  // (only patterns containing wildcards return matches), which silently
  // made every `runActions` chain in `release.ts` no-op for years.
  const userBase = p.userActionsPath()
  const actionsBase = p.actionsPath()
  const userActionPatterns = [
    `${action}.ts`,
    `${action}`,
    `Dashboard/${action}.ts`,
    `Dashboard/${action}`,
    `Buddy/${action}.ts`,
    `Buddy/${action}`,
  ]
  const actionPatterns = [`src/${action}.ts`, `src/${action}`, `${action}.ts`, `${action}`]

  const candidates = [
    ...userActionPatterns.map(pattern => resolveWithinBase(userBase, pattern)),
    ...actionPatterns.map(pattern => resolveWithinBase(actionsBase, pattern)),
    ...publishedActionCandidates(action),
  ].filter((candidate): candidate is string => candidate !== null)

  return candidates.some(candidate => existsSync(candidate))
}

/**
 * Generate an application key for a project that has not been initialised.
 *
 * This lived in `@stacksjs/utils`, and was the only reason that package
 * depended on this one: a utility package importing the action runner, for a
 * function whose whole body is a call to it. That single edge held `utils` -
 * and `arrays`, `objects` and `slug` beneath it - inside the framework's
 * dependency cycle.
 *
 * It belongs next to `runAction`, which is defined above it, so the
 * dependency now runs the same direction as the layering.
 */
export async function initProject(): Promise<Result<Subprocess, Error>> {
  if (app.env !== 'production')
    log.info('Project not yet initialized, generating application key...')
  else handleError('Please run `buddy key:generate` to generate an application key')

  const result = await runAction(ActionEnum.KeyGenerate, { cwd: p.projectPath() })

  if (result.isErr)
    return err(handleError(result.error))

  log.info('Application key generated.')

  return ok(result.value)
}
