/* eslint-disable ts/no-top-level-await */
import type { CLI } from '@stacksjs/cli'
import { existsSync, writeSync } from 'node:fs'
import process from 'node:process'
import { commandOwnsShortQuiet, normalizeShortOptionEquals, registerGlobalOptions } from './global-options'
import { isSdkOnlySupportInstall, shouldSkipAppKeyCheck } from './project-setup'
import { resultFailed } from './result'
import { versionLine } from './version-info'

/**
 * Run the CLI, when this file is what was started.
 *
 * Importing it runs nothing: a module that wants `applyAliases` (or a test)
 * used to start a whole `buddy` in its own process, with that process's
 * arguments, and the launcher below would then replace the importing process
 * with the project's own CLI.
 */
if (import.meta.main)
  await runCli()

async function runCli(): Promise<void> {
  const typedArgs = process.argv.slice(2)
  const isVersionOnly = typedArgs.length === 1 && ['--version', '-V', 'version'].includes(typedArgs[0]!)

  if (isVersionOnly) {
    writeSync(process.stdout.fd, `${versionLine} ${process.platform}-${process.arch} bun-v${Bun.version}\n`)
    process.exit(0)
  }

  // Settle which project this is for, and hand over to that project's own
  // buddy when it has one. Past this line the process runs in its project root
  // (or in no project at all) and `process.argv` is what it should parse.
  const [{ HANDED_ROOT_ENV, launch }, { getCommandNames }] = await Promise.all([
    import('./launcher'),
    import('./lazy-commands'),
  ])
  const builtInCommands = new Set(getCommandNames())
  const { projectInstalled } = launch({
    args: typedArgs,
    cwd: process.cwd(),
    main: Bun.main,
    execArgv: process.execArgv,
    handedRoot: process.env[HANDED_ROOT_ENV],
    builtInCommands,
  })

  const args = process.argv.slice(2)
  const requestedCommand = args[0] || 'help'

  // Standalone native apps do not boot web routes, env keys or a database.
  const { isNativeProject, runNativeProjectCommand } = await import('./native-project')

  if (isNativeProject(process.cwd())) {
    try {
      if (await runNativeProjectCommand(process.cwd(), args)) process.exit(0)
    }
    catch (error) {
      console.error(`[buddy] ${error instanceof Error ? error.message : String(error)}`)
      process.exit(1)
    }
  }

  const [{ cli, log }, { path: p }] = await Promise.all([
    import('@stacksjs/cli'),
    import('@stacksjs/path'),
  ])

  // Enforce the minimum supported Bun version before anything else runs, using
  // a zero-dependency semver check so we don't eagerly load the `@stacksjs/utils`
  // barrel on every CLI startup.
  const MINIMUM_BUN_VERSION = '1.3.0'
  const currentBunVersion = typeof Bun !== 'undefined' ? Bun.version : process.versions.bun

  if (currentBunVersion && !isAtLeastSemver(currentBunVersion, MINIMUM_BUN_VERSION)) {
    console.error(`[buddy] Bun v${MINIMUM_BUN_VERSION} or later is required (current: v${currentBunVersion}). Run: bun upgrade`)
    process.exit(1)
  }

  // Get the command being run to determine what to load
  const isHelpFlag = args.includes('--help') || args.includes('-h')
  // Pure version queries: print version and exit, no command surface needed.
  // Help mode: `./buddy`, `./buddy help`, `./buddy --help`, or `./buddy <cmd> --help`.
  // We still need the full command registry so help output lists every command,
  // but we can skip the APP_KEY check and other project-setup work.
  const isHelpMode = requestedCommand === 'help' || (isHelpFlag && args.length <= 2)
  const skipAppKeyCheck = shouldSkipAppKeyCheck(requestedCommand, { isHelpFlag, isHelpMode, args })
  const needsFullSetup = !isVersionOnly

  /**
   * Make `--quiet` and `--verbose` actually do something (stacksjs/stacks#853).
   *
   * Both are registered as process-wide options and printed in every command's
   * help, and **neither had any effect**: `--quiet` set `buddy.isQuiet` and
   * nothing read it, so `buddy db:backups -q` printed exactly what
   * `buddy db:backups` printed. A documented flag that silently does nothing is
   * worse than an undocumented one.
   *
   * Wired through `LOG_LEVEL` rather than a parallel mechanism, because the
   * logger already resolves **env > config > default** and re-reads the env var
   * per call precisely so a subcommand can set it after the module has loaded.
   *
   * Read from argv here, at module scope, rather than from parsed options: the
   * first log line is written before any command action runs, so a flag applied
   * in an action would arrive after the output it was meant to suppress.
   *
   * An explicit `LOG_LEVEL` still wins. Someone who set it meant it, and a flag
   * quietly overriding it would be the same class of surprise in reverse.
   */
  const ownsShortQuiet = commandOwnsShortQuiet(requestedCommand)

  if (!process.env.LOG_LEVEL) {
    if (args.includes('--quiet') || (!ownsShortQuiet && args.includes('-q')))
      process.env.LOG_LEVEL = 'warn'
    else if (args.includes('--verbose') || args.includes('-v'))
      process.env.LOG_LEVEL = 'debug'
  }

  // Setup global error handlers (skip for minimal commands for performance)
  if (needsFullSetup) {
    // Write the stack synchronously to stderr BEFORE exiting. `log.error` alone
    // can be lost when stdout/stderr is block-buffered (piped, e.g. in CI) and
    // the process exits immediately after — which made a thrown deploy
    // prerequisite look like a silent `exit 1` with zero output. The direct
    // `process.stderr.write` flushes; `log.error` still provides the styled line.
    const reportFatal = (label: string, error: unknown): never => {
      log.debug(`Buddy ${label}`)

      try {
        process.stderr.write(`\n[buddy] ${label}: ${(error as { stack?: string } | null)?.stack ?? String(error)}\n`)
      }
      catch {}
      log.error(error as Error)
      return process.exit(1)
    }

    process.on('uncaughtException', error => reportFatal('uncaughtException', error))
    process.on('unhandledRejection', error => reportFatal('unhandledRejection', error))
  }

  async function main() {
    const buddy = cli('buddy')
    // `upgrade` intentionally reuses `-V, --version <version>` for the target
    // framework release. Registering Buddy's process-wide version flag there
    // makes clapp consume the option globally and reject the documented
    // space-separated target value.
    registerGlobalOptions(buddy, {
      version: requestedCommand !== 'upgrade' && requestedCommand !== 'update',
      quietShort: !ownsShortQuiet,
    })

    // Enable theme support
    // buddy.themes() // TODO: Re-enable after clapp npm package is updated with themes() method

    // Skip expensive setup for commands that don't need it
    if (needsFullSetup) {
      // Keep the runtime directories under storage/ wired up. Cheap (a handful of
      // lstat calls), idempotent, and never throws — see ensureRuntimeDirectories.
      p.ensureRuntimeDirectories()

      const { loadCommands, getCommandsToLoad } = await import('./lazy-commands.ts')

      // Before running any commands, ensure the project is already initialized
      // Skip APP_KEY check for commands that don't need it (build, lint, test, etc.)
      if (!skipAppKeyCheck) {
        const { ensureProjectIsInitialized } = await import('@stacksjs/utils')

        const isAppKeySet = await ensureProjectIsInitialized()

        if (!isAppKeySet) {
          const [{ runAction }, { Action }] = await Promise.all([
            import('@stacksjs/actions'),
            import('@stacksjs/enums'),
          ])
          log.info('Your `APP_KEY` is not yet set')
          log.info('Generating application key...')
          const result = await runAction(Action.KeyGenerate)

          if (resultFailed(result)) {
            await log.error('Failed to set random application key.', result.error)
            process.exit(1)
          }
        }
      }

      // Use lazy loading for better cold start performance
      const commandsToLoad = getCommandsToLoad(args)
      const requiredCommand = commandsToLoad.length === 1 || requestedCommand === 'list' ? commandsToLoad[0] : undefined
      await loadCommands(commandsToLoad, buddy, requiredCommand)

      // Load user commands when running a non-builtin command or listing/help
      // so built-in commands (`buddy lint`, `buddy test`, `buddy build`, ...)
      // don't pay the startup cost of scanning and importing every `app/Commands/*.ts`.
      const needsAppCommands = !builtInCommands.has(requestedCommand) || isHelpMode || requestedCommand === 'list'
      if (projectInstalled && needsAppCommands && !isSdkOnlySupportInstall(args))
        await dynamicImports(buddy)
    }
    else {
      // For minimal commands, only load what's needed for better cold start
      const { loadCommand } = await import('./lazy-commands.ts')
      await loadCommand('version', buddy)
    }

    // Load and apply buddy.config.* AFTER built-in & app commands are registered
    // so `config.aliases` resolves target commands and `config.plugins` can
    // augment or hook registered commands.
    const buddyConfigCandidates = [
      p.projectPath('buddy.config.ts'),
      p.projectPath('buddy.config.js'),
      p.projectPath('.buddy.config.ts'),
      p.projectPath('.buddy.config.js'),
    ]

    if (buddyConfigCandidates.some(candidate => existsSync(candidate))) {
      const { applyBuddyConfig } = await import('./config.ts')
      await applyBuddyConfig(buddy)
    }

    buddy.help()

    // Handle interactive mode when no command is specified
    if (args.length === 0 && process.stdin.isTTY && !(buddy).isNoInteraction) {
      await showInteractiveMenu(buddy)
    }
    else {
      await parseOrExit(buddy)
    }

    // Apply theme if specified
    // Note: Theme support will be available after @stacksjs/clapp is updated with theme exports
    // if (buddy.theme) {
    //   const { applyTheme, getAvailableThemes } = await import('@stacksjs/clapp')
    //   const availableThemes = getAvailableThemes()
    //   if (availableThemes.includes(buddy.theme)) {
    //     applyTheme(buddy.theme)
    //   }
    //   else {
    //     log.warn(`Unknown theme: ${buddy.theme}. Available themes: ${availableThemes.join(', ')}`)
    //   }
    // }
  }

  async function showInteractiveMenu(buddy: CLI) {
    const { bold, green, intro } = await import('@stacksjs/cli')
    const { select } = await import('@stacksjs/cli')

    await intro('buddy')

    console.log(bold(green('What would you like to do?')))
    console.log('')

    const choice = await select({
      message: 'Select a command:',
      choices: [
        { value: 'dev', label: 'Start development server' },
        { value: 'build', label: 'Build for production' },
        { value: 'test', label: 'Run tests' },
        { value: 'list', label: 'List all commands' },
        { value: 'doctor', label: 'Run health checks' },
        { value: 'about', label: 'Show system information' },
        { value: 'help', label: 'Show help' },
        { value: 'exit', label: 'Exit' },
      ],
      initial: 0,
    })

    console.log('')

    if (choice === 'exit') {
      process.exit(0)
    }
    else if (choice === 'help') {
      buddy.outputHelp()
    }
    else {
      // Run the selected command
      process.argv = ['bun', 'buddy', choice]
      await parseOrExit(buddy)
    }
  }

  /**
   * clapp throws ClappError for usage problems (unknown option, missing
   * argument). Left unhandled, the rejection lands in the process-level
   * handler and prints a full stack trace for a simple typo. Render usage
   * errors as a one-line message plus the command's usage line instead.
   * The duck-typed check works against every clapp version that carries
   * exitCode/isUsageError (the isClappError() export only exists in newer
   * releases).
   */
  async function parseOrExit(buddy: CLI): Promise<void> {
    try {
      const parseArgv = ownsShortQuiet
        ? normalizeShortOptionEquals(process.argv, ['q'])
        : process.argv
      await buddy.parse(parseArgv)
    }
    catch (error: unknown) {
      const clappErr = error as { name?: string, isUsageError?: boolean, message?: string, usage?: string, exitCode?: number } | null
      const isUsageError = clappErr?.name === 'ClappError' || clappErr?.isUsageError === true
      if (!isUsageError)
        throw error

      process.stderr.write(`${clappErr?.message ?? String(error)}\n`)
      if (clappErr?.usage)
        process.stderr.write(`${clappErr.usage}\n`)
      process.exit(typeof clappErr?.exitCode === 'number' ? clappErr.exitCode : 2)
    }
  }

  await main()


  /**
   * Register the application's own commands.
   *
   * Every `.ts` file under `app/Commands/` is a command - no registration step,
   * no generated file. `app/Commands.ts` remains supported and purely additive:
   * it orders the listing, adds aliases, and can disable a command. A file it
   * does not mention still loads, which is what `buddy make:command` has always
   * promised.
   */
  async function dynamicImports(buddy: CLI) {
    const [{ loadCommands }, { bootApplication }] = await Promise.all([
      import('@stacksjs/cli'),
      import('./app-boot.ts'),
    ])

    // An application command is application code, run in this process: it saves
    // models and dispatches events like an action does, so it gets the boot an
    // action gets (globals, then listeners, then gates), right before its action
    // runs - `buddy lint` and `--help` have no use for the app's listeners.
    //
    // This used to be decided here, by matching argv[0] against the names of
    // the commands just loaded. clapp names `maps:publish` `publish` (in the
    // `maps` namespace), so no namespaced command ever matched, and MapsHQ's
    // `buddy maps:publish` dispatched `release:activated` to nobody.
    await loadCommands(buddy, {
      commandsDir: p.appPath('Commands'),
      registryPath: p.appPath('Commands.ts'),
      onError: (message, error) => log.error(`${message}:`, error),
      onDebug: message => log.debug(message),
      boot: bootApplication,
    })

    // Load console listeners
    try {
      const listenerImport = await import(p.listenersPath('Console.ts'))
      if (typeof listenerImport.default === 'function')
        listenerImport.default(buddy)
    }
    catch {
      // Console.ts listener is optional
    }
  }
}

/**
 * Attach aliases to a command the CLI already knows about.
 *
 * Keep the historical Buddy import path without statically importing the full
 * CLI package before the version fast path runs. This is the same small,
 * dependency-free operation exposed by `@stacksjs/cli`.
 */
export function applyAliases(cli: CLI, signature: string, aliases: string[]): boolean {
  const name = signature.trim().split(/\s+/)[0]
  const commands = cli?.commands as Array<{ name?: string, alias?: (alias: string) => unknown }> | undefined
  const command = commands?.find(candidate => candidate.name === name)

  if (!command || typeof command.alias !== 'function')
    return false

  for (const alias of aliases)
    command.alias(alias)

  return true
}

function isAtLeastSemver(current: string, minimum: string): boolean {
  const parse = (v: string): [number, number, number] | null => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(v.trim())
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
  }
  const cur = parse(current)
  const min = parse(minimum)
  if (!cur || !min) return true
  if (cur[0] !== min[0]) return cur[0] > min[0]
  if (cur[1] !== min[1]) return cur[1] > min[1]

  return cur[2] >= min[2]
}
