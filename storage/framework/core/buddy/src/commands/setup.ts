import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import type { CLI, CliOptions } from '@stacksjs/types'
import process from 'node:process'
import { resolvePantryToolchain } from '@stacksjs/actions/pantry-toolchain'
import { log, onUnknownSubcommand, runCommand } from '@stacksjs/cli'
import { Action } from '@stacksjs/enums'
import { handleError } from '@stacksjs/error-handling'
import { path as p } from '@stacksjs/path'
import { ExitCode } from '@stacksjs/types'
import { lazyRunAction as runAction } from '../lazy-action'
import { setupPrettyDevEnvironment } from './dev'
import type { Reachability } from '../initial-migration'
import { runInitialMigration } from '../initial-migration'
import { syncDatabasePortToEnv } from '../pantry-service-ports'
import { resolveCreatePolicy } from '../database-preflight'
import { resultFailed } from '../result'
import { dependencies } from '../../package.json'

interface SetupOptions extends CliOptions {
  skipAws?: boolean
  skipKeygen?: boolean
}

function getTimeoutMs(envVar: string, fallbackMs: number): number {
  const value = Number(process.env[envVar])

  if (Number.isFinite(value) && value > 0)
    return value

  return fallbackMs
}

const PANTRY_CHECK_TIMEOUT_MS = getTimeoutMs('PANTRY_CHECK_TIMEOUT_MS', 15_000)
const PANTRY_INSTALL_TIMEOUT_MS = getTimeoutMs('PANTRY_INSTALL_TIMEOUT_MS', 10 * 60_000)
const PANTRY_DEPENDENCIES_TIMEOUT_MS = getTimeoutMs('PANTRY_DEPENDENCIES_TIMEOUT_MS', 20 * 60_000)
const KEYGEN_TIMEOUT_MS = getTimeoutMs('KEYGEN_TIMEOUT_MS', 2 * 60_000)
const AWS_CONFIG_TIMEOUT_MS = getTimeoutMs('AWS_CONFIG_TIMEOUT_MS', 15 * 60_000)

export function setup(buddy: CLI): void {
  const descriptions = {
    setup: 'Ensure your project is set up correctly',
    ssl: 'Set up SSL certificates and hosts file for HTTPS development',
    ai: 'Set the project up for an AI coding agent (Claude Code, Codex, Cursor, Copilot, Gemini)',
    copy: 'Copy the agent files instead of symlinking them, so they can be edited per project',
    force: 'Overwrite files that already exist',
    ohMyZsh: 'Enable Oh My Zsh',
    aws: 'Ensure AWS is connected to the project',
    project: 'Target a specific project',
    verbose: 'Enable verbose output',
    domain: 'Custom domain to set up (defaults to APP_URL)',
    skipHosts: 'Skip adding domain to hosts file',
    skipTrust: 'Skip trusting the certificate',
    skipAws: 'Skip AWS configuration during setup',
    skipKeygen: 'Skip generating an application key during setup',
    ios: 'Install the iOS build tools (`iosDependencies` in config/deps.ts) through Pantry and check for Xcode',
  }

  buddy
    .command('setup', descriptions.setup)
    .alias('ensure')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--skip-aws', descriptions.skipAws, { default: false })
    .option('--skip-keygen', descriptions.skipKeygen, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: SetupOptions) => {
      log.debug('Running `buddy setup` ...', options)

      // No `--dry-run` here, on purpose. A preview of setup would have to be
      // threaded through Pantry installation, dependency optimization and
      // project initialization, and a half-built one that quietly skipped a
      // step would be a worse lie than saying no. This command used to refuse
      // the flag by hand, because it was registered process-wide and setup ran
      // the migrations anyway (stacksjs/stacks#853); now that it is declared
      // per command, clapp refuses the unknown option before this action runs.
      const pantryBin = await ensurePantryInstalled()

      // ensure the minimal amount of deps are written to ./deps.yaml (or existing ./deps.yml)
      await optimizePantryDeps()

      // TODO: optimizeConfigDir()
      // TODO: optimizeAddDir()

      await initializeProject(options, pantryBin)
    })

  buddy
    .command('setup:ios', descriptions.ios)
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async () => {
      if (process.platform !== 'darwin') {
        await log.error('The iOS toolchain installs on macOS only: Xcode and xcodegen do not run anywhere else.')
        process.exit(ExitCode.FatalError)
      }

      const root = p.projectPath()
      const {
        IosToolchainError,
        loadIosDependencies,
        pantryExecutable,
        pantryInstallArgs,
        resolveXcodegen,
        XCODE_NOTE,
        xcodeDeveloperDir,
      } = await import('@stacksjs/actions')
      const dependencies = await loadIosDependencies(root)
      const pantry = pantryExecutable(root)
      const toolchain = pantryToolchain(root, pantry)

      if (!toolchain.ok) {
        await log.error(toolchain.message)
        process.exit(ExitCode.FatalError)
      }

      log.info(`Installing ${Object.entries(dependencies).map(([pkg, version]) => `${pkg}@${version}`).join(', ')} through Pantry`)
      const install = Bun.spawnSync([pantry, ...pantryInstallArgs(dependencies)], { cwd: root, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' })

      if (install.exitCode !== 0) {
        await log.error(`\`${pantry} install\` failed with exit code ${install.exitCode}. PANTRY_BIN can point at another Pantry.`)
        process.exit(ExitCode.FatalError)
      }

      try {
        const xcodegen = await resolveXcodegen(root)
        log.success(`xcodegen ${xcodegen.version}: ${xcodegen.path}`)
      }
      catch (error) {
        await log.error(error instanceof IosToolchainError ? error.message : String(error))
        process.exit(ExitCode.FatalError)
      }

      const xcode = xcodeDeveloperDir()
      if (xcode)
        log.success(`Xcode: ${xcode}`)
      else
        log.warn(`No Xcode is selected, so the project can be generated but not built or archived. ${XCODE_NOTE}`)
    })

  buddy
    .command('setup:ssl', descriptions.ssl)
    .alias('ssl:setup')
    .option('-d, --domain [domain]', descriptions.domain)
    .option('--skip-hosts', descriptions.skipHosts, { default: false })
    .option('--skip-trust', descriptions.skipTrust, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: CliOptions & { domain?: string, skipHosts?: boolean, skipTrust?: boolean }) => {
      log.debug('Running `buddy setup:ssl` ...', options)

      const success = await setupPrettyDevEnvironment({
        domain: options.domain,
        skipHosts: options.skipHosts,
        skipTrust: options.skipTrust,
        verbose: options.verbose,
      })

      if (!success) {
        log.warn('SSL setup completed with warnings')
        log.info('You may need to manually trust certificates or update hosts file')
      }
    })

  buddy
    .command('setup:ai [provider]', descriptions.ai)
    .alias('ai:setup')
    .option('--copy', descriptions.copy, { default: false })
    .option('--force', descriptions.force, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (provider: string | undefined, options: CliOptions & { copy?: boolean, force?: boolean }) => {
      log.debug('Running `buddy setup:ai` ...', options)

      const { AI_PROVIDERS, isAiProvider, reportAiSetup, setupAiProvider } = await import('./setup-ai')

      let id = provider

      if (!id) {
        /*
         * Only prompt when someone is there to answer. The prompt reads a line
         * from stdin, so with stdin inherited from a script or an agent - a
         * pipe that is open but never written to - the read blocks until the
         * writer closes, which for a long-lived parent is never. `setup:ai`
         * then sits at "Select (number):" with no way to progress and no clue
         * why (stacksjs/stacks#2056).
         *
         * stdin at EOF already resolves to the default choice, and a piped
         * answer (`echo 2 | ...`) already works; it is the open-and-silent
         * case that hangs. Naming the argument is more useful than either,
         * since selecting a provider by menu index depends on menu order.
         */
        if (!process.stdin.isTTY) {
          await log.error(`\`setup:ai\` needs a provider when stdin is not a terminal. Pass one: ${AI_PROVIDERS.map(entry => `buddy setup:ai ${entry.id}`).join(', ')}`)
          process.exit(ExitCode.InvalidArgument)
        }

        const { select } = await import('@stacksjs/cli')
        id = await select({
          message: 'Which AI coding agent do you use?',
          choices: AI_PROVIDERS.map(entry => ({ value: entry.id, label: entry.label })),
          initial: 0,
        }) as string
      }

      if (!id || !isAiProvider(id)) {
        await log.error(`Unknown AI provider: ${id}. Expected one of: ${AI_PROVIDERS.map(entry => entry.id).join(', ')}`)
        process.exit(ExitCode.InvalidArgument)
      }

      const definition = AI_PROVIDERS.find(entry => entry.id === id)!
      const { generateAutoImportFiles } = await import('@stacksjs/server/imports')
      await generateAutoImportFiles()
      reportAiSetup(definition, setupAiProvider(id, { copy: options.copy, force: options.force }))
    })

  buddy
    .command('setup:react', 'Set up zero-config React 18/19 component wrappers and JSX declarations')
    .option('--out <dir>', 'Output directory for the React adapter package', { default: 'storage/framework/libs/components/react' })
    .option('--manifest <path>', 'Path to custom-elements.json', { default: 'storage/framework/libs/components/stx/dist/custom-elements.json' })
    .option('--package-name <name>', 'Adapter package name', { default: '@stacksjs/ui-react' })
    .option('--prefix <prefix>', 'Optional component wrapper prefix')
    .action(async (options: { out?: string, manifest?: string, packageName?: string, prefix?: string }) => {
      try {
        const { scaffoldReactIntegration } = await import('@stacksjs/ui')
        const report = await scaffoldReactIntegration({
          outDir: options.out || 'storage/framework/libs/components/react',
          manifestPath: options.manifest || 'storage/framework/libs/components/stx/dist/custom-elements.json',
          packageName: options.packageName,
          componentPrefix: options.prefix,
        })
        log.success(`React integration ready at ${report.outDir} (${report.components.length} component wrapper(s), ${report.files.length} file(s))`)
      }
      catch (error) {
        await log.error('Failed to set up React integration', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('setup:svelte', 'Set up zero-config Svelte 5 component wrappers and element declarations')
    .option('--out <dir>', 'Output directory for the Svelte adapter package', { default: 'storage/framework/libs/components/svelte' })
    .option('--manifest <path>', 'Path to custom-elements.json', { default: 'storage/framework/libs/components/stx/dist/custom-elements.json' })
    .option('--package-name <name>', 'Adapter package name', { default: '@stacksjs/ui-svelte' })
    .option('--prefix <prefix>', 'Optional component wrapper prefix')
    .action(async (options: { out?: string, manifest?: string, packageName?: string, prefix?: string }) => {
      try {
        const { scaffoldSvelteIntegration } = await import('@stacksjs/ui')
        const report = await scaffoldSvelteIntegration({
          outDir: options.out || 'storage/framework/libs/components/svelte',
          manifestPath: options.manifest || 'storage/framework/libs/components/stx/dist/custom-elements.json',
          packageName: options.packageName,
          componentPrefix: options.prefix,
        })
        log.success(`Svelte integration ready at ${report.outDir} (${report.components.length} component wrapper(s), ${report.files.length} file(s))`)
      }
      catch (error) {
        await log.error('Failed to set up Svelte integration', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('setup:oh-my-zsh', descriptions.ohMyZsh) // if triggered multiple times, it will update the plugin
    .alias('upgrade:oh-my-zsh')
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (_options?: CliOptions) => {
      log.debug('Running `buddy setup:oh-my-zsh` ...', _options)
      const result = await runAction(Action.UpgradeShell)

      if (resultFailed(result)) {
        await log.error(result.error)
        process.exit(ExitCode.FatalError)
      }
    })

  onUnknownSubcommand(buddy, "setup")
}

const PINNED_PANTRY_VERSION = '0.11.240'

/** The installer of one pantry version, from the pantry repository. */
export function pantryInstallerUrl(version: string): string {
  return `https://raw.githubusercontent.com/pantry-pm/pantry/v${version.replace(/^v/, '')}/public/install.sh`
}

async function attemptPantryInstall(cwd: string): Promise<{ error: unknown } | null> {
  const bundledInstaller = join(cwd, 'storage/framework/scripts/pantry-install')
  let result

  try {
    result = existsSync(bundledInstaller)
      ? await runCommand([bundledInstaller], { cwd, timeoutMs: PANTRY_INSTALL_TIMEOUT_MS })
      : await downloadPantryInstaller(cwd)
  }
  catch (error) {
    return { error }
  }

  if (result.isOk) {
    const localBin = join(homedir(), '.local', 'bin')
    if (!process.env.PATH?.split(delimiter).includes(localBin))
      process.env.PATH = process.env.PATH ? `${localBin}${delimiter}${process.env.PATH}` : localBin
    return null
  }

  return { error: resultFailed(result) ? result.error : new Error('Pantry installation failed.') }
}

async function reportPantryFailure(error: unknown): Promise<void> {
  if (error instanceof Error)
    await log.error(error.message)
  else
    handleError(error)
}

async function downloadPantryInstaller(cwd: string) {
  const directory = mkdtempSync(join(tmpdir(), 'stacks-pantry-install-'))
  const file = join(directory, 'install.sh')
  const cleanup = () => rmSync(directory, { recursive: true, force: true })
  process.once('exit', cleanup)

  try {
    const deadline = performance.now() + PANTRY_INSTALL_TIMEOUT_MS
    const options = { cwd, timeoutMs: PANTRY_INSTALL_TIMEOUT_MS, forwardSignals: true }
    const pinnedVersion = (process.env.PANTRY_VERSION || PINNED_PANTRY_VERSION).replace(/^v/, '')
    // The pinned version's own installer, an immutable file in the pantry
    // repository (see storage/framework/scripts/pantry-install for why not
    // https://pantry.dev).
    const download = await runCommand(['curl', '-fsSL', '-o', file, pantryInstallerUrl(pinnedVersion)], options)
    if (resultFailed(download))
      throw new Error('Could not download the Pantry installer. No installation was started.', { cause: download.error })

    const remainingMs = deadline - performance.now()
    if (remainingMs <= 0)
      throw new Error('Pantry acquisition timed out before the installer could start.')

    return await runCommand(['bash', file], {
      ...options,
      timeoutMs: remainingMs,
      env: { PANTRY_VERSION: pinnedVersion },
    })
  }
  finally {
    process.removeListener('exit', cleanup)
    cleanup()
  }
}

function pantryToolchain(cwd: string, bin?: string) {
  return resolvePantryToolchain({
    cwd,
    bin,
    allowOverride: false,
    required: { range: dependencies['ts-pantry'], file: '@stacksjs/buddy/package.json' },
    timeoutMs: PANTRY_CHECK_TIMEOUT_MS,
  })
}

async function attemptPantryInstalled(cwd: string): Promise<{ ok: true, bin: string } | { ok: false, error: unknown }> {
  let toolchain = pantryToolchain(cwd)
  if (toolchain.ok)
    return { ok: true, bin: toolchain.bin }

  if (toolchain.missing) {
    log.info('Pantry is required. Installing it from https://pantry.dev...')
    const installFailure = await attemptPantryInstall(cwd)
    if (installFailure !== null)
      return { ok: false, error: installFailure.error }

    toolchain = pantryToolchain(cwd)
    if (toolchain.ok)
      return { ok: true, bin: toolchain.bin }
  }

  return { ok: false, error: new Error(toolchain.message) }
}

export async function ensurePantryInstalled(cwd: string = p.projectPath()): Promise<string> {
  const result = await attemptPantryInstalled(cwd)

  if (!result.ok) {
    await reportPantryFailure(result.error)
    process.exit(ExitCode.FatalError)
  }

  return result.bin
}

/**
 * `pantry install` in `cwd`, installing Pantry first if it is missing, without
 * exiting. Resolves to why it failed, or `null`.
 *
 * `buddy new` uses this form, because exiting there leaves a half-built tree
 * (stacksjs/stacks#3209). `ensurePantryDependencies` is the exiting form.
 */
export async function attemptPantryDependencies(cwd: string, pantryBin?: string): Promise<{ error: unknown } | null> {
  let bin = pantryBin

  if (!bin) {
    const pantry = await attemptPantryInstalled(cwd)
    if (!pantry.ok)
      return { error: pantry.error }

    bin = pantry.bin
  }

  log.info('Installing project dependencies with Pantry...')

  const result = await runCommand([bin, 'install', '--linker', 'hoisted'], {
    cwd,
    timeoutMs: PANTRY_DEPENDENCIES_TIMEOUT_MS,
  })

  return resultFailed(result) ? { error: result.error } : null
}

export async function ensurePantryDependencies(cwd: string, pantryBin?: string): Promise<void> {
  const failure = await attemptPantryDependencies(cwd, pantryBin)

  if (failure !== null) {
    await reportPantryFailure(failure.error)
    process.exit(ExitCode.FatalError)
  }

  if (existsSync(join(cwd, 'package.json')) && !existsSync(join(cwd, 'node_modules'))) {
    await log.error('Pantry completed without installing the project JavaScript dependencies.')
    process.exit(ExitCode.FatalError)
  }

  log.success('Installed project dependencies with Pantry')
}

function hasAppKey(cwd: string): boolean {
  const envPath = join(cwd, '.env')

  if (!existsSync(envPath))
    return false

  return /^APP_KEY=.+$/m.test(readFileSync(envPath, 'utf-8'))
}

export async function ensureAppKey(cwd: string): Promise<void> {
  // A node_modules app keeps APP_KEY in its encrypted `.env.<env>`, which the
  // preloader decrypts into process.env at boot — there may be no plaintext
  // `.env` file with an APP_KEY line. Honor the already-set env value so we
  // don't needlessly (and, via the ./buddy wrapper, unreliably) regenerate it.
  if (hasAppKey(cwd) || (process.env.APP_KEY && process.env.APP_KEY.length > 0)) {
    log.success('APP_KEY existed')
    return
  }

  const keyResult = await runCommand('./buddy key:generate', {
    cwd,
    timeoutMs: KEYGEN_TIMEOUT_MS,
  })

  if (resultFailed(keyResult)) {
    handleError(keyResult.error)
    process.exit(ExitCode.FatalError)
  }

  log.success('Generated application key')
}

/**
 * Can the configured database be reached right now?
 *
 * This is the whole basis for "required vs best-effort" in
 * `runInitialMigration`. Nothing here decides whether a migration is a good
 * idea - only whether a failure would mean the schema is wrong (the database
 * answered) or that the environment is not ready (it did not).
 *
 * SQLite and DynamoDB have no target to probe: SQLite creates its file on
 * open, so it counts as reachable. When the probe itself cannot run, the
 * migration gets to speak for itself rather than being pre-emptively excused.
 */
async function databaseIsReachable(): Promise<Reachability> {
  try {
    const { describeTarget, probeTargetDatabase, resolveConnectionTarget } = await import('@stacksjs/database')
    const target = resolveConnectionTarget()

    if (!target)
      return { ok: true }

    const probe = await probeTargetDatabase(target)

    if (probe.ok)
      return { ok: true }

    // Setup has just started this server through Pantry, so a database that is
    // missing from it is one setup is expected to create. The migration does
    // that when told to; `DB_CREATE_DATABASE=never` still wins.
    if (probe.kind === 'missing-database' && resolveCreatePolicy() !== 'never') {
      process.env.STACKS_CREATE_DATABASE = '1'
      return { ok: true }
    }

    return { ok: false, reason: `${describeTarget(target)} is not reachable yet (${probe.kind})` }
  }
  catch {
    // Could not tell. Run the migration and judge it on its own result.
    return { ok: true }
  }
}

async function initializeProject(options: SetupOptions, pantryBin?: string): Promise<void> {
  const cwd = options.cwd || p.projectPath()

  await ensurePantryDependencies(cwd, pantryBin)

  await ensureEnvIsSet(options)

  // Pantry hands each project its own database port. Without this the app keeps
  // the stock one and reaches whichever project's server started first.
  const portSync = syncDatabasePortToEnv(cwd)

  if (portSync.port !== undefined)
    process.env.DB_PORT = String(portSync.port)

  if (portSync.changed)
    log.info(`Pointed DB_PORT at ${portSync.port}, the port Pantry assigned this project's ${portSync.service} service`)

  if (!options.skipKeygen) {
    await ensureAppKey(cwd)
  }

  const migration = await runInitialMigration({
    appEnv: process.env.APP_ENV || process.env.NODE_ENV || 'local',
    isReachable: databaseIsReachable,
    migrate: () => runAction(Action.Migrate, { cwd }),
    failed: resultFailed,
    log,
  })

  ensureIdeSettings(cwd)

  if (!options.skipAws) {
    log.info('Ensuring AWS is connected...')

    try {
      const awsResult = await runCommand('./buddy configure:aws', {
        cwd,
        timeoutMs: AWS_CONFIG_TIMEOUT_MS,
      })

      if (resultFailed(awsResult)) {
        // AWS is only needed for deploys, so a missing/canceled configuration
        // downgrades to a warning instead of aborting the whole setup.
        log.warn('AWS not configured - you can do this later via ./buddy configure:aws')
        log.debug(awsResult.error)
      }
      else {
        log.success('Configured AWS')
      }
    }
    catch (error) {
      log.warn('AWS not configured - you can do this later via ./buddy configure:aws')
      log.debug(error)
    }
  }

  // stacksjs/stacks#2560: the remaining steps above are worth finishing either
  // way - IDE settings and AWS do not depend on the schema - but setup does not
  // get to claim success over a database that a migration failed on. Written
  // synchronously to stderr because the logger writes asynchronously and a
  // hard exit drops anything it has not flushed yet.
  if (migration === 'failed') {
    process.stderr.write('\nInitial database migration FAILED, so this project is not set up.\n')
    process.stderr.write('Its database did not receive the schema; the error is above.\n')
    process.stderr.write('Fix the migration, then run `./buddy migrate`.\n')
    await log.flush()
    process.exit(ExitCode.FatalError)
  }

  log.success('Project is setup')
  log.info('Run `./buddy doctor` anytime to check your setup. Happy coding! 💙')
}

export function ensureIdeSettings(cwd: string): void {
  const source = p.frameworkPath('defaults/ide/vscode/.vscode')
  const destination = join(cwd, '.vscode')

  if (existsSync(destination)) {
    log.debug('.vscode already exists; keeping the project settings')
    return
  }

  if (!existsSync(source)) {
    log.debug('No bundled VS Code settings found; skipping IDE setup')
    return
  }

  cpSync(source, destination, { recursive: true })
  log.success('Installed project VS Code settings')
}

/**
 * Maps DB_CONNECTION values to pantry package domains
 */
interface DatabasePackage {
  name: string
  version: string
  /**
   * The pantry service that has to be running before the database can be
   * reached. SQLite is a file, so it has none.
   */
  service?: string
}

const DB_CONNECTION_PACKAGES: Record<string, DatabasePackage> = {
  // PostgreSQL data directories are not cross-major compatible. Keeping an
  // unconstrained `*` here let Pantry upgrade a live v17 cluster to v18 and
  // made the service unbootable. Pin the supported major while allowing
  // security and patch releases within it.
  postgres: { name: 'postgresql.org', version: '^17.10', service: 'postgres' },
  // Pinned to a major for the same reason Postgres is: MySQL's data directory
  // is upgraded in place and never downgraded, so an unconstrained `*` lets
  // pantry move a live cluster to the next major on an ordinary install and
  // leaves no way back. 8.4 LTS is the published Pantry LTS major.
  mysql: { name: 'mysql.com', version: '^8.4.11', service: 'mysql' },
  sqlite: { name: 'sqlite.org', version: '^3.47.2' },
}

/**
 * Every spelling a database engine can appear under in a dependency map: the
 * pantry domain (`postgresql.org`) and the alias (`postgres`) both resolve to
 * the same package, and the shipped config uses the alias.
 */
function databaseAliases(connection: string, pkg: DatabasePackage): string[] {
  return [connection, pkg.name]
}

export function pantryDatabasePackage(connection: string): DatabasePackage | undefined {
  return DB_CONNECTION_PACKAGES[connection]
}

/**
 * Reads DB_CONNECTION from .env or .env.example and returns the corresponding
 * pantry package domain, if any.
 */
function detectDbPackage(cwd: string): DatabasePackage | undefined {
  const envPath = join(cwd, '.env')
  const envExamplePath = join(cwd, '.env.example')

  const filePath = existsSync(envPath) ? envPath : existsSync(envExamplePath) ? envExamplePath : undefined

  if (!filePath)
    return undefined

  const content = readFileSync(filePath, 'utf-8')
  const match = content.match(/^DB_CONNECTION=(.+)$/m)

  if (!match)
    return undefined

  const value = match[1]!.trim().replace(/['"]/g, '')

  return pantryDatabasePackage(value)
}

const YAML_RESERVED_SCALARS = new Set(['true', 'false', 'yes', 'no', 'on', 'off', 'null', '~'])

/**
 * Format a scalar value for `deps.yaml` safely. Simple version ranges (e.g.
 * `^1.4.0`, `1.4.4`) stay unquoted, while values containing YAML syntax
 * characters (`:`, `#`, quotes, newlines, brackets, block-scalar indicators)
 * or reserved keywords are double-quoted via `JSON.stringify`.
 */
export function formatYamlScalar(value: unknown): string {
  if (typeof value === 'number' || typeof value === 'boolean')
    return String(value)

  const str = String(value)
  if (!str || /^\s|\s$/.test(str))
    return JSON.stringify(str)

  if (YAML_RESERVED_SCALARS.has(str.toLowerCase()))
    return JSON.stringify(str)

  if (/^[-?:,[\]{}#&*!|>'"%@`]/.test(str) || /[:#[\]{},\r\n\t"'\\]/.test(str))
    return JSON.stringify(str)

  return str
}

export function formatYamlKey(key: string): string {
  if (!key || /^\s|\s$/.test(key) || /[:#[\]{},\r\n\t"'\\]/.test(key) || /^[-?:,[\]{}#&*!|>'"%@`]/.test(key))
    return JSON.stringify(key)

  return key
}

/**
 * Reads config/deps.ts dependencies and merges in environment-detected
 * dependencies (e.g. DB_CONNECTION), then writes deps.yaml so pantry install
 * picks up the correct packages. Returns whether it wrote the file.
 */
export async function optimizePantryDeps(cwd: string = p.projectPath(), options?: { preferYaml?: boolean }): Promise<boolean> {
  const depsConfigPath = join(cwd, 'config', 'deps.ts')

  if (!existsSync(depsConfigPath)) {
    log.debug('No config/deps.ts found, skipping dependency optimization')
    return false
  }

  let configDeps: Record<string, string> = {}
  let configServices: string[] = []
  let configDefined: Record<string, Record<string, unknown>> = {}
  const configGroups: Record<string, string[]> = {}

  try {
    const mod = await import(depsConfigPath)
    const config = mod.config || mod.default

    if (config?.dependencies) {
      configDeps = { ...config.dependencies }
    }

    // `autoStart` is a boolean in the shipped config (meaning "start whatever
    // this project needs"); only an explicit list names additional services.
    if (Array.isArray(config?.services?.autoStart)) {
      configServices = config.services.autoStart.filter((name: unknown): name is string => typeof name === 'string')
    }

    // Services the project defines for itself - its own server, its queue
    // worker - which pantry manages as launchd or systemd agents exactly as it
    // manages Postgres. Without this, every project's own processes are the
    // one part of its environment pantry knows nothing about, and each one
    // ends up with a hand-written unit or a terminal somebody has to remember.
    if (config?.services?.define && typeof config.services.define === 'object')
      configDefined = config.services.define as Record<string, Record<string, unknown>>

    // Services started together on demand (`pantry start test`), which nothing
    // starts by itself: a second database the test suite also runs against.
    if (config?.services?.groups && typeof config.services.groups === 'object') {
      for (const [name, members] of Object.entries(config.services.groups as Record<string, unknown>)) {
        if (Array.isArray(members))
          configGroups[name] = members.filter((member: unknown): member is string => typeof member === 'string')
      }
    }
  }
  catch (err) {
    log.debug('Could not load config/deps.ts, skipping dependency optimization')
    return false
  }

  const dbPackage = detectDbPackage(cwd)
  const autoStart = [...configServices]

  // A database engine whose service a group names is one the project asked
  // for by name, beside the one DB_CONNECTION selects, so it is installed and
  // kept rather than swapped away.
  const grouped = new Set(Object.values(configGroups).flat())
  const groupedEngines = Object.entries(DB_CONNECTION_PACKAGES)
    .filter(([, pkg]) => pkg.service !== undefined && grouped.has(pkg.service))

  if (dbPackage) {
    // A project talks to one database unless a group names another. Shipping
    // the rest anyway made every app install a SQLite it never opens, and left
    // the impression that whichever engine appeared first was the one in use.
    const selected = new Set(Object.entries(DB_CONNECTION_PACKAGES)
      .filter(([, pkg]) => pkg.name === dbPackage.name || groupedEngines.some(([, wanted]) => wanted.name === pkg.name))
      .flatMap(([connection, pkg]) => databaseAliases(connection, pkg)))

    const unused = new Set(Object.entries(DB_CONNECTION_PACKAGES)
      .flatMap(([connection, pkg]) => databaseAliases(connection, pkg))
      .filter(alias => !selected.has(alias)))

    for (const pkg of Object.keys(configDeps)) {
      const domain = pkg.split('/')[0]!

      if (unused.has(domain)) {
        log.info(`DB_CONNECTION selects ${dbPackage.name}, dropping unused ${pkg}`)
        delete configDeps[pkg]
      }
    }

    const alreadyHasDb = Object.keys(configDeps).some((key) => {
      const domain = key.split('/')[0]!
      return selected.has(domain)
    })

    if (!alreadyHasDb) {
      log.info(`Detected DB_CONNECTION requires ${dbPackage.name}, adding to dependencies`)
      configDeps[dbPackage.name] = dbPackage.version
    }

    // Without this, pantry installs the server but never boots it, so its own
    // post-install database creation fails with a connection refused and the
    // first migration lands on a database that does not exist yet.
    if (dbPackage.service && !autoStart.includes(dbPackage.service))
      autoStart.push(dbPackage.service)
  }

  for (const [connection, pkg] of groupedEngines) {
    const declared = Object.keys(configDeps).some(key => databaseAliases(connection, pkg).includes(key.split('/')[0]!))

    if (!declared) {
      log.info(`A service group names ${pkg.service}, adding ${pkg.name} to dependencies`)
      configDeps[pkg.name] = pkg.version
    }
  }

  const lines = [
    '# Auto-generated from config/deps.ts and .env sniffing.',
    '# This file is regenerated on each `buddy setup` run.',
    '#',
    '# To learn more, please visit:',
    '# https://stacksjs.com/docs/dependency-management',
    '',
    'dependencies:',
  ]

  for (const [pkg, version] of Object.entries(configDeps)) {
    lines.push(`  ${formatYamlKey(pkg)}: ${formatYamlScalar(version)}`)
  }

  const defined = Object.entries(configDefined)
  const groups = Object.entries(configGroups).filter(([, members]) => members.length > 0)

  if (autoStart.length > 0 || defined.length > 0 || groups.length > 0) {
    lines.push('', 'services:', '  enabled: true')

    if (autoStart.length > 0) {
      lines.push('  autoStart:')

      for (const service of autoStart)
        lines.push(`    - ${formatYamlScalar(service)}`)
    }

    if (defined.length > 0) {
      lines.push('  define:')

      for (const [name, definition] of defined) {
        if (!definition || typeof definition !== 'object')
          continue

        lines.push(`    ${formatYamlKey(name)}:`)

        for (const [key, value] of Object.entries(definition)) {
          if (value === undefined || value === null)
            continue

          lines.push(`      ${formatYamlKey(key)}: ${formatYamlScalar(value)}`)
        }
      }
    }

    // Last in the block: pantry's group reader went by indentation only once
    // it learned to, and an older one reads every key after `groups:` as one
    // more group name.
    if (groups.length > 0) {
      lines.push('  groups:')

      for (const [name, members] of groups) {
        lines.push(`    ${formatYamlKey(name)}:`)

        for (const member of members)
          lines.push(`      - ${formatYamlScalar(member)}`)
      }
    }
  }

  const depsYmlPath = join(cwd, 'deps.yml')
  const depsYamlPath = join(cwd, 'deps.yaml')
  const useYml = !options?.preferYaml && existsSync(depsYmlPath) && !existsSync(depsYamlPath)
  const targetPath = useYml ? depsYmlPath : depsYamlPath
  writeFileSync(targetPath, `${lines.join('\n')}\n`)

  log.success(`Generated ${useYml ? 'deps.yml' : 'deps.yaml'} from config/deps.ts`)
  return true
}

export async function ensureEnvIsSet(options: CliOptions): Promise<void> {
  log.info('Ensuring .env exists...')

  const cwd = options.cwd || p.projectPath()
  const envPath = `${cwd}/.env`
  const envExamplePath = `${cwd}/.env.example`

  const { copyFile, storage } = await import('@stacksjs/storage')

  if (storage.doesNotExist(envPath)) {
    try {
      copyFile(envExamplePath, envPath)
    }
    catch (error) {
      handleError(error)
      await log.flush()
      process.exit(ExitCode.FatalError)
    }

    log.success('.env created')
  }
  else {
    log.success('.env existed')
  }
}

/**
 * The env file's actual settings: `KEY=value` pairs, minus blanks, comments,
 * and the public-key header (which is metadata, and is never encrypted).
 */
function envValues(contents: string): string[] {
  return contents
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith('#') && !line.startsWith('DOTENV_PUBLIC_KEY'))
    .map(line => line.slice(line.indexOf('=') + 1).trim())
    .map(value => value.replace(/^['"]/, ''))
}

/** A value that is already ciphertext, so encrypting again would be a no-op. */
function isCiphertext(value: string): boolean {
  return value.startsWith('encrypted:') || value.startsWith('enc:')
}

/**
 * Is every value in this env file already ciphertext?
 *
 * A file with nothing in it counts: there is no secret in it to protect.
 */
export function isEnvFileEncrypted(contents: string): boolean {
  return envValues(contents).every(isCiphertext)
}

/**
 * The header a freshly created `.env.<environment>` starts with.
 *
 * Deliberately no values. A first deploy that copied `.env` into
 * `.env.production` would ship the developer's laptop — a localhost APP_URL, a
 * dev database, a test Stripe key — to a real server under a name that says
 * production, and the encryption would then hide the mistake from review.
 */
function deployEnvTemplate(environment: string): string {
  return [
    `# Secrets for the ${environment} environment.`,
    '#',
    '# Values here are encrypted with the public key below and decrypted at',
    '# deploy time with the matching private key in .env.keys, which is NOT',
    "# committed. This file is - that is the point: the ciphertext is reviewable",
    '# and diffable, and losing a laptop does not leak production.',
    '#',
    '# Add one with:',
    `#   buddy env:set STRIPE_SECRET_KEY sk_live_… --env ${environment}`,
    '#',
    '# Left empty on purpose. Nothing was copied out of your .env: that file',
    '# describes a laptop, and a server is not one.',
    '',
  ].join('\n')
}

/**
 * Guarantee the deploy has an encrypted env file for the environment it is
 * shipping to.
 *
 * A stacks app keeps production secrets in `.env.<environment>`, encrypted, and
 * the deploy decrypts them locally before shipping — systemd's `EnvironmentFile`
 * is a plain `KEY=value` parser that could never do it, so this is the only path
 * a secret can take to a server without lying around in plaintext on the way.
 *
 * Nothing enforced that. `resolveDeployEnvValues` returns `{}` for a missing
 * file, so an app with no `.env.production` deployed perfectly happily and kept
 * every secret it had in the plaintext `.env` beside its source — which is the
 * state a project drifts into by simply never being told otherwise, and which
 * nothing surfaces later because everything works.
 *
 * Three states, all of them ending with the file in place:
 *
 *   - **Missing** — created, with a header and no values, then encrypted so the
 *     keypair exists. Empty is not a stopgap: it is the honest starting point,
 *     and it changes nothing about what the deploy ships today.
 *   - **Plaintext** — encrypted in place. A value that reached this file was
 *     meant to be a secret, and leaving it readable is the failure this whole
 *     mechanism exists to prevent. Already-encrypted values are untouched, so
 *     this is safe to run on every deploy.
 *   - **Encrypted** — left alone.
 *
 * `development` is skipped: that environment reads plain `.env` by convention,
 * and encrypting a developer's working file would cost them their editor.
 */
export async function ensureDeployEnvIsSet(cwd: string, environment: string): Promise<void> {
  if (['development', 'dev', 'local', 'test'].includes(environment))
    return

  // Not a second file beside `.env.stage`: the empty one would be read instead.
  const { environmentFileName } = await import('@stacksjs/env')
  const fileName = environmentFileName(environment, cwd)
  const filePath = join(cwd, fileName)
  const created = !existsSync(filePath)

  if (created)
    writeFileSync(filePath, deployEnvTemplate(environment))

  const contents = readFileSync(filePath, 'utf-8')

  if (!created && isEnvFileEncrypted(contents)) {
    log.success(`${fileName} existed`)
    return
  }

  const { encryptEnv } = await import('@stacksjs/env')
  const result = encryptEnv({ file: fileName, cwd })

  if (!result.success) {
    // Fatal on purpose. Continuing would deploy with secrets this project has
    // said belong in an encrypted file, from wherever they happen to sit
    // instead — and the point of asking was to stop doing that.
    await log.error(`Could not encrypt ${fileName}: ${result.error ?? 'unknown error'}`)
    process.exit(ExitCode.FatalError)
  }

  if (created) {
    log.success(`${fileName} created (empty, encrypted - add secrets with \`buddy env:set KEY value --env ${environment}\`)`)
    return
  }

  const encrypted = envValues(contents).filter(value => !isCiphertext(value)).length
  log.success(`${fileName} encrypted (${encrypted} value${encrypted === 1 ? '' : 's'})`)
}
