import type { CLI, CreateOptions } from '@stacksjs/types'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { lazyRunAction as runAction } from '../lazy-action'
import { bold, cyan, dim, intro, log, onUnknownSubcommand, prompts, runCommand } from "@stacksjs/cli"
import { Action } from '@stacksjs/enums'
import { isCompiledBinary, relative, resolve } from '@stacksjs/path'
import { isFolder } from '@stacksjs/storage'
import { ExitCode } from '@stacksjs/types'
import { deleteDisabledFeatureMigrations, uninstallAllFeatures } from './features'
import { attemptPantryDependencies, optimizePantryDeps } from './setup'
import { resultFailed } from '../result'
import { appIdentity, applyAppAgentsTemplate, applyAppChangelogTemplate, applyAppEnvTemplate, applyAppGeneratedFilesTemplate, applyAppPackageTemplate, applyAppRegistryTemplate, DEAD_SCAFFOLD_FILES, DEFAULTS_ONLY_CONFIG, ENV_DEFAULTS_ONLY_CONFIG, installMinimalSchemaMigration, MINIMAL_BOILERPLATE_FILES, MINIMAL_DEFAULTS_ONLY_CONFIG, MINIMAL_DEMO_ASSETS, MINIMAL_GITHUB_FILES, MINIMAL_OPTIONAL_CONFIG, pruneDefaultsOnlyConfig, removeFrameworkLicense, renderTemplate, SCAFFOLD_DEFAULTS_ONLY_CONFIG } from '../scaffold-app'
import { applyAppSiteTemplate } from '../scaffold-site'
import { adoptPackagedDefaults, applyAppPackageOverrides, applyAppPackageScripts, applyPackageAppTsconfig, pruneFrameworkOnlyFiles, prunePackagedFrameworkFiles, rewriteCoreContentPaths, stripFrameworkManifestCredits } from '../scaffold-package-app'
import { fetchPublishedVersions } from '../registry'
import { ensureAuthRoutesEnv, ensureMinimalSearchDriverEnv } from '../minimal-routes'
import { scaffoldDesktopApp } from '../scaffold-desktop'
import { scaffoldTvosApp } from '../scaffold-tvos'
import { commitScaffold } from '../scaffold-git'
import type { ScaffoldProvider } from '../scaffold-cloud'
import { applyScaffoldProvider, providerNextSteps, resolveScaffoldProvider, scaffoldProviderChoices, scaffoldProviders } from '../scaffold-cloud'
import { bunExecutable, failureReason, installScaffoldDependencies } from '../scaffold-dependencies'

interface NewOptions extends CreateOptions {
  ref?: string
  provision?: boolean
  native?: boolean
  desktop?: boolean
  tv?: boolean
  adopt?: boolean
  withCore?: boolean
  vendorDefaults?: boolean
  provider?: string
}

export function create(buddy: CLI): void {
  const descriptions = {
    name: 'The name of the project',
    command: 'Create a new Stacks project',
    minimal: 'Skip optional feature bundles (cms, commerce, dashboard, marketing, monitoring, realtime, queue) - bare-bones API/SPA starter that can re-add them later via `./buddy <feature>:install`.',
    withCore: 'Keep the framework vendored in `storage/framework/core` as a Bun workspace, for working ON Stacks. Apps that only work WITH Stacks want the default, which resolves every @stacksjs/* package from the Pantry registry.',
    vendorDefaults: 'Commit a copy of the framework defaults in `storage/framework/defaults` instead of linking it to node_modules/@stacksjs/defaults. Implied by --with-core.',
    verbose: 'Enable verbose output',
  }

  buddy
    .command('new [name]', descriptions.command)
    .alias('create')
    .option('-n, --name [name]', descriptions.name)
    .option('-m, --minimal', descriptions.minimal, { default: false })
    .option('--native', 'Create a minimal offline Craft desktop app', { default: false })
    .option('--desktop', 'Also make it a native Mac app: stx screens drawn by AppKit, with the API running inside the app (config/desktop.ts, macos.agent)', { default: false })
    .option('--tv', 'Also scaffold a native Apple TV (tvOS) app target (config/mobile.ts tvos + resources/native/tv/TV.stx)', { default: false })
    .option('--adopt', 'Integrate an existing native app without replacing its source (requires --native)', { default: false })
    .option('--with-core', descriptions.withCore, { default: false })
    .option('--vendor-defaults', descriptions.vendorDefaults, { default: false })
    .option('--no-provision', 'Install JavaScript dependencies without provisioning system packages')
    .option('--ref <ref>', 'Scaffold from an explicit Stacks tag, branch or commit')
    .option('--provider <provider>', `Cloud provider for the scaffolded config/cloud.ts: ${scaffoldProviders.join(', ')}. Asked interactively when omitted; hetzner in a non-interactive shell`)
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (name, options: NewOptions) => {
      log.debug('Running `buddy new <name>` ...', options)

      const startTime = await intro('buddy new')

      const target = resolveNewProjectTarget(name, options.name)
      const projectName = target.name
      const path = target.path

      if (options.adopt && !options.native) {
        await log.error('--adopt requires --native')
        process.exit(ExitCode.FatalError)
      }
      if (options.tv && options.native) {
        await log.error('--tv requires a Stacks app. Remove --native to scaffold the Apple TV target.')
        process.exit(ExitCode.FatalError)
      }
      if (options.desktop && options.native) {
        await log.error('--desktop makes a Stacks app with a native Mac app; --native makes a standalone Craft app. Choose one.')
        process.exit(ExitCode.FatalError)
      }
      if (options.native) {
        const { scaffoldNativeProject } = await import('../native-project')
        const { version } = await import('../../package.json')
        const { latest } = await fetchPublishedVersions('@stacksjs/stx')
        if (!latest) {
          await log.error('The registry has no published stx version.')
          process.exit(ExitCode.FatalError)
        }
        scaffoldNativeProject(path, { adopt: options.adopt, buddyVersion: version, stxVersion: latest })
        const installed = await runCommand(['bun', 'install'], { cwd: path })
        if (resultFailed(installed)) {
          await log.error(installed.error)
          process.exit(ExitCode.FatalError)
        }
        log.success(`Native app ready at ${path}. Run ./buddy dev to launch.`)
        await log.flush()
        return
      }

      isFolderCheck(path)

      // Asked before the download, so a mistyped --provider fails in a second
      // rather than after the template and dependencies are in place.
      const provider = await resolveScaffoldProvider(options.provider, {
        interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY) && !process.env.CI,
        prompt: () => prompts.select({ message: 'Which cloud provider will this app deploy to?', choices: scaffoldProviderChoices }),
      })

      await onlineCheck()

      const result = await download(path, options)

      if (resultFailed(result)) {
        await log.error(result.error)
        process.exit(ExitCode.FatalError)
      }

  // Restore the exec bit BEFORE the environment step: the template ships
  // `buddy` non-executable (the tarball the gitit clone unpacks drops the
  // mode), and pantry's post-database-setup hook shells out to `./buddy
  // migrate` — which fails with `Permission denied` (exit 126) if the chmod
  // has not happened yet.
  ensureExecutableScripts(path)
  applyAppVcsTemplate(path)
  applyAppConfigTemplate(path)
  trimDefaultsOnlyConfig(path, [...DEFAULTS_ONLY_CONFIG, ...ENV_DEFAULTS_ONLY_CONFIG, ...SCAFFOLD_DEFAULTS_ONLY_CONFIG])
  pruneDefaultsOnlyConfig(path, DEAD_SCAFFOLD_FILES)
  applyAppEnv(path)
  applyAppProvider(path, provider)
  applyAppPackage(path)
  applyAppRegistry(path)
  applyAppReadme(path)
  applyAppAgents(path)
  replaceFrameworkSite(path)
  removeFrameworkTests(path)
  await generatePantryDeps(path)

  // Strip BEFORE provisioning, not after. `ensureEnv()` runs pantry's
  // post-database-setup hook, which shells out to `./buddy migrate` and
  // `./buddy seed` — and the migration runner gates a feature's tables on
  // `config.<feature>.enabled`. Stripping afterwards flipped that config on a
  // database that had already materialised and seeded every feature, so
  // `--minimal` produced a project whose config said commerce was off while
  // `orders`, `carts` and thirty-odd other tables sat there fully populated.
  // Nothing downstream could tell the difference between that and a project
  // that had asked for commerce.
  if (options.minimal) {
    await stripFeatures(path)
    trimDefaultsOnlyConfig(path, [...MINIMAL_DEFAULTS_ONLY_CONFIG, ...MINIMAL_OPTIONAL_CONFIG])
    pruneDefaultsOnlyConfig(path, [...MINIMAL_DEMO_ASSETS, ...MINIMAL_BOILERPLATE_FILES, ...MINIMAL_GITHUB_FILES])
  }
  if (!options.withCore)
    await dropDisabledFeatureMigrations(path)

  const missingSystemDependencies = await ensureEnv(path, options)
  const createdRepository = await install(path, options)

  if (!options.withCore) {
    trimFrameworkOnlyFiles(path)
    await unvendorCore(path, options, missingSystemDependencies !== null)
    applyPackageAppTsconfig(path, { extendPackagedDefaults: !options.vendorDefaults })

    if (!options.vendorDefaults) {
      linkFrameworkDefaults(path)
      const pruned = prunePackagedFrameworkFiles(path)
      if (pruned.length > 0)
        log.success(`Moved ${pruned.length} framework path${pruned.length === 1 ? '' : 's'} out of storage/framework (resolved from @stacksjs packages)`)
    }

    if (options.minimal) {
      // Minimal apps start with a single readable TypeScript Schema migration
      // (`0000000001-create-users-table.ts`) instead of an 850-line SQLite dump
      // of 49 framework tables.
      const installed = installMinimalSchemaMigration(path)
      log.success(`Installed minimal TypeScript schema (${installed.migrationFile}; replaced ${installed.removedSqlCount} SQL migration${installed.removedSqlCount === 1 ? '' : 's'})`)
    }
    else {
      // Collapse the framework's historical SQLite migration chain into a single
      // `database/schema/sqlite-schema.sql` baseline so new apps start with an
      // empty `database/migrations/` ready for their own migrations.
      await squashStarterMigrations(path)
    }
  }

  // A package app regenerates them too: the template's barrels name the
  // defaults by a path relative to the vendored tree, and a fresh clone of the
  // app has no tree (and no link yet) until its first boot, so `tsc` failed on
  // every default model. Regenerated, they name `@stacksjs/defaults/...`.
  if (options.minimal || (!options.withCore && !options.vendorDefaults))
    await regenerateAutoImports(path, options)

  // After every install above, so none of them runs the postinstall it adds.
  applyAppGeneratedFiles(path)

  // Last, so nothing above (the --minimal strip, the package rewrite of
  // unvendoring) can take the desktop files or scripts back out.
  if (options.desktop) {
    const written = scaffoldDesktopApp(path, appIdentity(path))
    log.success(`Added the Mac app (${written.join(', ')}). Run ${cyan('bun run dev:desktop')} to open it.`)
  }

  if (options.tv) {
    scaffoldTvosApp(path, appIdentity(path))
    log.success(`Added the Apple TV target. Run ${cyan('buddy build:tvos')} to build it.`)
  }

  if (createdRepository)
    recordScaffold(path)

      if (missingSystemDependencies !== null) {
        // Everything but the system dependencies is in place, so say exactly
        // that and how to finish, and still fail: a script or CI job running
        // `buddy new` must not read an incomplete environment as success.
        log.warn(`The app is scaffolded at ${path}, but Pantry could not install its system dependencies: ${missingSystemDependencies}`)
        log.warn(`Finish with: ${cyan(projectName ? `cd ${projectName} && pantry install` : 'pantry install')}`)
        log.warn(`Its JavaScript packages were installed with ${cyan('bun install')} instead, so everything else is ready.`)
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      if (startTime) {
        const time = performance.now() - startTime
        log.success(dim(`[${time.toFixed(2)}ms] Completed`))
      }

      log.info(bold('Welcome to the Stacks Framework! ⚛️'))
      log.info(projectName
        ? `Get started: ${cyan(`cd ${projectName}`)} and then ${cyan('./buddy dev')}`
        : `Get started: ${cyan('./buddy dev')}`)
      log.info(`Run ${cyan('./buddy doctor')} anytime to check your setup`)
      for (const step of providerNextSteps(provider))
        log.info(step)
      log.info('To learn more, visit https://stacksjs.com')

      await log.flush()
      process.exit(ExitCode.Success)
    })

  onUnknownSubcommand(buddy, "new")
}

/**
 * An empty directory, or one holding nothing but `.git`, is a valid target:
 * creating the repository on GitHub first and cloning it before scaffolding is
 * the common way to start a project, and refusing that forced people to
 * scaffold under a throwaway name and shuffle files (and `.git`) by hand.
 *
 * Anything else still hard-fails — overwriting a real project is never what
 * `buddy new` was asked to do.
 */
export function resolveNewProjectTarget(
  positionalName: unknown,
  optionName: unknown,
  cwd: string = process.cwd(),
): { name?: string, path: string } {
  const pick = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined

  const name = pick(positionalName) ?? pick(optionName)
  return {
    name,
    path: resolve(cwd, name ?? '.'),
  }
}

export function scaffoldTargetOccupants(path: string): string[] {
  if (!isFolder(path))
    return []
  return readdirSync(path).filter(entry => entry !== '.git')
}

function isFolderCheck(path: string) {
  if (scaffoldTargetOccupants(path).length === 0)
    return

  console.error(`Path ${path} already exists`)
  process.exit(ExitCode.FatalError)
}

async function onlineCheck() {
  const offline = await offlineReason()
  if (!offline)
    return

  log.info(`It appears you are disconnected from the internet (github.com: ${offline}).`)
  log.info('Creating a new project requires a brief internet connection to download the template and install dependencies.')
  await log.flush()
  process.exit(ExitCode.FatalError)
}

/**
 * Why github.com cannot be reached, or `null` when it can. Any HTTP answer
 * proves the network is up, a 429 or a 503 included: this used to require a
 * 2xx, so a rate-limited HEAD told a CI runner it was offline.
 */
export async function offlineReason(fetcher: typeof fetch = fetch): Promise<string | null> {
  try {
    await fetcher('https://github.com', {
      method: 'HEAD',
      signal: AbortSignal.timeout(3000),
    })
    return null
  }
  catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/**
 * Uses `@stacksjs/gitit`'s library API directly rather than shelling out to
 * `bunx --bun @stacksjs/gitit`. `bunx` always resolves the published npm
 * package into an ephemeral install, bypassing whatever gitit version is
 * actually installed in this project, and adds a registry round-trip that
 * has no benefit here since gitit is already a direct dependency.
 *
 * The source is pinned to `gh:stacksjs/stacks` on purpose: gitit's default
 * template registry still points the bare `stacks` name at the old org and
 * only reaches us via GitHub's repo-transfer redirect. Resolving the GitHub
 * provider directly removes that third-party lookup (and its supply-chain
 * risk) entirely.
 *
 * `force` lets the template extract into an already-existing directory, which
 * is what makes scaffolding into a freshly cloned repository work: gitit
 * otherwise refuses any non-empty destination, and a `.git` directory counts as
 * non-empty. It unpacks alongside whatever is there rather than clearing it, so
 * `.git` survives. Never use `forceClean` here — that deletes the destination
 * first, which would take the repository's history with it. `isFolderCheck()`
 * has already established the target holds nothing but `.git`.
 */
/**
 * The template ref to scaffold from: the tag matching the framework version the
 * app is about to pin, or `null` for the default branch.
 *
 * This used to be the default branch unconditionally, while `unpublish:core`
 * pinned the framework to the newest PUBLISHED version. Those are two different
 * points in history, and the gap between them is exactly where a release has
 * not happened yet - so a freshly scaffolded app carried userland (`config/`,
 * `app/`, `routes/`) written against framework changes it could not install,
 * and failed its own `./buddy typecheck` before the user had touched anything.
 * `MobileConfig` did it in stacksjs/stacks#2322, and `security.api` was doing
 * it again while this was being written.
 *
 * Scaffolding from the tag removes the disagreement by construction rather than
 * reporting it afterwards, and makes `buddy new` reproducible: two people
 * scaffolding a week apart get the same app rather than whatever main happened
 * to be.
 */
export async function templateRef(
  fetchVersions: typeof fetchPublishedVersions = fetchPublishedVersions,
  requested?: string,
): Promise<string | null> {
  if (requested !== undefined) {
    if (typeof requested !== 'string' || !/^[a-zA-Z0-9][\w./-]{0,199}$/.test(requested) || requested.includes('..') || requested.endsWith('/')) throw new Error('Choose a valid Stacks template ref')
    return requested
  }
  try {
    const { latest } = await fetchVersions('stacks')
    // A package with no release has no tag to scaffold from either.
    return latest ? `v${latest}` : null
  }
  catch {
    // An unreachable registry is not a reason to refuse to scaffold. The
    // default branch is what shipped before this, so fall back to it.
    return null
  }
}

/** The gitit spec for a template ref, or the default branch when there is none. */
export function templateSpec(ref: string | null): string {
  return ref ? `gh:stacksjs/stacks#${ref}` : 'gh:stacksjs/stacks'
}

async function download(path: string, options: NewOptions) {
  log.info('Setting up your stack.')

  const ref = await templateRef(fetchPublishedVersions, options.ref)

  try {
    const { downloadTemplate } = await import('@stacksjs/gitit')
    try {
      await downloadTemplate(templateSpec(ref), { dir: path, force: true })
    }
    catch (error) {
      // The registry named a version whose tag is not on GitHub - a publish
      // that landed without its tag, or a tag naming scheme that has moved on.
      // Scaffolding from the default branch is the old behaviour and still
      // produces a working app far more often than not, so say what happened
      // and carry on rather than failing here.
      if (!ref || options.ref !== undefined) throw error
      log.warn(`No ${ref} tag to scaffold from (${error instanceof Error ? error.message : String(error)}).`)
      log.info('Falling back to the default branch. If this app does not typecheck, that gap is why.')
      await downloadTemplate(templateSpec(null), { dir: path, force: true })
    }
    log.success(`Successfully scaffolded your project at ${cyan(path)}`)
    return { isErr: false as const }
  }
  catch (error) {
    return { isErr: true as const, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * The template is the framework's own repository, so it arrives carrying the
 * framework's own `.github/` — workflows written for THIS monorepo. They run
 * `./storage/framework/scripts/publish-commit` and measure the export size of
 * `./storage/framework/core/*`, neither of which a generated app has; once the
 * app unvendors (the default, immediately below) it never will. The app-shaped
 * set has existed the whole time at `defaults/vcs/github` and was simply never
 * the one that shipped (stacksjs/stacks#2239).
 *
 * Runs BEFORE unvendorCore, which deletes `storage/framework` and takes the
 * source directory with it.
 *
 * A missing source is a warning, not a fatal: scaffolding has otherwise
 * succeeded at this point, and an app with the framework's CI is a worse
 * outcome than one with no CI, but neither is worth discarding the download
 * over. `scaffold-vcs-template.test.ts` is what stops the directory going
 * missing in the first place.
 */
function applyAppVcsTemplate(path: string) {
  const source = resolve(path, 'storage/framework/defaults/vcs/github')
  const destination = resolve(path, '.github')

  if (!existsSync(source)) {
    log.warn('No app CI template found at storage/framework/defaults/vcs/github - leaving .github as downloaded.')
    return
  }

  log.info('Installing app-shaped GitHub workflows...')

  try {
    // Replaced wholesale rather than merged: a merge would leave the
    // framework-only workflows (publish-commit, desktop-app-store,
    // browser-extension-release) in place, and those are precisely what must
    // not ship. Every file the app should have is in the template.
    rmSync(destination, { recursive: true, force: true })
    cpSync(source, destination, { recursive: true })
    log.success('App CI installed')
  }
  catch (error) {
    log.warn(`Could not install the app CI template: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Replace the framework repository's owner-specific infrastructure settings
 * with safe application defaults.
 *
 * `buddy new` downloads this repository as its template, so without this pass
 * a new app inherits the Stacks production project slug, attached tenants,
 * hosted-zone id, mailboxes, forwards, and team roster. A later `buddy deploy`
 * can then target infrastructure owned by the framework repository. The app
 * template keeps the useful cloud primitives while making every external
 * integration opt-in and disabling mail-server reconciliation by default.
 *
 * The same pass replaces the configs that describe stacksjs.com rather than
 * infrastructure: `app.ts` (its description and redirect domains), `blog.ts`
 * and `docs.ts` (stacksjs.com's titles, links and sitemap origin),
 * `library.ts` (publishing under the @stacksjs scope as Chris Breuer) and
 * `mobile.ts` (the com.stacksjs.app bundle id), plus `code-style.ts`, whose stx
 * baselines counted the stacksjs.com pages `replaceFrameworkSite` removes.
 *
 * Runs before unvendoring because its source lives under the defaults tree.
 */
function applyAppConfigTemplate(path: string) {
  const source = resolve(path, 'storage/framework/defaults/scaffold/config')
  const destination = resolve(path, 'config')

  if (!existsSync(source)) {
    log.warn('No app config template found at storage/framework/defaults/scaffold/config - leaving config as downloaded.')
    return
  }

  const identity = appIdentity(path)

  log.info('Installing app-safe infrastructure configuration...')

  try {
    for (const file of readdirSync(source)) {
      if (!file.endsWith('.ts'))
        continue

      const template = readFileSync(resolve(source, file), 'utf8')
      writeFileSync(resolve(destination, file), renderTemplate(template, identity))
    }
    log.success('App-safe infrastructure configuration installed')
  }
  catch (error) {
    log.warn(`Could not install the app config template: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function trimDefaultsOnlyConfig(path: string, files: readonly string[]) {
  try {
    const removed = pruneDefaultsOnlyConfig(path, files)
    if (removed.length > 0)
      log.success(`Left out ${removed.join(', ')} (framework defaults only)`)
  }
  catch (error) {
    log.warn(`Could not remove the config files that only repeat the framework defaults: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Point the app at the cloud provider chosen with `--provider` (or the
 * prompt): its config/cloud.ts, the deploy credentials `.env.example` names,
 * and the secrets the deploy workflow requires. Hetzner, the default, changes
 * nothing. Runs after the config, env and VCS templates, and before the
 * framework tree (where the templates live) is removed.
 */
function applyAppProvider(path: string, provider: ScaffoldProvider) {
  try {
    const changed = applyScaffoldProvider(path, provider, appIdentity(path))
    if (changed.length > 0)
      log.success(`Configured for ${provider}: ${changed.join(', ')}`)
  }
  catch (error) {
    log.warn(`Could not configure the app for ${provider}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Give the app its own name in `.env.example`, before `install()` copies it
 * to `.env`.
 *
 * The template's example is this repository's: `APP_NAME=Stacks`,
 * `APP_URL=stacks.localhost`, a `stacks` database and mail from
 * `no-reply@stacksjs.com`. Every app started out calling itself Stacks, which
 * the starter page, the maintenance page and the mail sender name then
 * repeated. `appEnvValues` in `../scaffold-app` lists what is rewritten.
 */
function applyAppEnv(path: string) {
  try {
    const changed = applyAppEnvTemplate(path, appIdentity(path))
    if (changed.length > 0)
      log.success(`Named the app in .env.example (${changed.join(', ')})`)
  }
  catch (error) {
    log.warn(`Could not name the app in .env.example: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Give the app its own `package.json` identity: its name, a 0.0.0 version,
 * and no repository, bugs, homepage or funding links pointing at
 * stacksjs/stacks. `appPackageValues` in `../scaffold-app` lists the keys.
 * Its CHANGELOG.md starts empty rather than as the framework's history.
 */
function applyAppPackage(path: string) {
  try {
    const identity = appIdentity(path)
    const changed = applyAppPackageTemplate(path, identity)
    if (changed.length > 0)
      log.success(`Named the app in package.json (${changed.join(', ')})`)
    if (applyAppChangelogTemplate(path, identity))
      log.success('Started the app its own CHANGELOG.md')
    if (removeFrameworkLicense(path))
      log.success('Removed the framework\'s LICENSE.md - choose the app\'s own licence')
  }
  catch (error) {
    log.warn(`Could not name the app in package.json: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Install the app's packages from the Pantry registry, before anything is
 * installed. See `applyAppRegistryTemplate` in `../scaffold-app`.
 */
function applyAppRegistry(path: string) {
  try {
    const changed = applyAppRegistryTemplate(path)
    if (changed.length > 0)
      log.success(`Pointed the app's installs at the Pantry registry (${changed.join(', ')})`)
  }
  catch (error) {
    log.warn(`Could not point the app's installs at the Pantry registry: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Take the framework maintainers' publishing rule out of the app's AGENTS.md.
 * See `applyAppAgentsTemplate` in `../scaffold-app`.
 */
function applyAppAgents(path: string) {
  try {
    if (applyAppAgentsTemplate(path))
      log.success('AGENTS.md no longer tells agents to publish as the framework\'s author')
  }
  catch (error) {
    log.warn(`Could not update AGENTS.md: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Replace the framework's README (badges, npm links, the framework's feature
 * tour) with a short one about the app: how to start it, the everyday
 * commands, and where things live. Runs before unvendoring because the
 * template lives under the defaults tree.
 */
function applyAppReadme(path: string) {
  const source = resolve(path, 'storage/framework/defaults/scaffold/README.md')
  if (!existsSync(source))
    return

  try {
    writeFileSync(resolve(path, 'README.md'), renderTemplate(readFileSync(source, 'utf8'), appIdentity(path)))
  }
  catch (error) {
    log.warn(`Could not write the app README: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Swap stacksjs.com for a neutral starter page.
 *
 * Same root as the two templates above: the download IS this repository, and
 * its `resources/` and `public/` are the stacksjs.com marketing site. An app
 * deployed untouched served a canonical URL and an Organization graph for
 * stacksjs.com, and every new app had ~3MB of its brand fonts and park art to
 * delete by hand (found scaffolding marioadrion). `SITE_ONLY_PATHS` in
 * `../scaffold-site` says what goes; `scaffold-site.test.ts` holds it to the
 * repository's real tree.
 *
 * Runs before unvendoring because the starter lives under the defaults tree.
 */
function replaceFrameworkSite(path: string) {
  log.info('Replacing the stacksjs.com site with a starter page...')

  try {
    const removed = applyAppSiteTemplate(path)
    log.success(`Starter page installed (${removed.length} stacksjs.com path${removed.length === 1 ? '' : 's'} removed)`)
  }
  catch (error) {
    log.warn(`Could not install the starter page: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Drop the framework's own test suite.
 *
 * Same root as `applyAppVcsTemplate` above: the template IS this repository,
 * so the download carries `tests/` — 41 files asserting on `storage/framework/
 * defaults/...` and on the layout of `core/`. `unvendorCore` deletes both a
 * few steps later, so every one of them fails on ENOENT, in an app that never
 * asked for them and cannot fix them.
 *
 * erbamarkets shipped that way and ran 117 red tests from its first commit.
 * The cost is not the failures themselves — it is that a suite which is always
 * red is read exactly as often as no suite, so the app's own first real test
 * would have landed in a list nobody looks at.
 *
 * `tests/setup.ts` stays. It is harness rather than assertion: it seeds the
 * env vars config reads at module scope and shims `requestAnimationFrame`,
 * and `bunfig.toml` preloads it by name for the app's own tests.
 */
function removeFrameworkTests(path: string) {
  const tests = resolve(path, 'tests')

  if (!existsSync(tests))
    return

  log.info('Removing the framework\'s own test suite...')

  for (const entry of readdirSync(tests)) {
    if (entry === 'setup.ts')
      continue

    rmSync(resolve(tests, entry), { recursive: true, force: true })
  }

  // Ship a minimal starter test so `./buddy test` passes immediately on day 1
  // instead of printing "No matching tests found."
  const starterTestDir = resolve(tests, 'unit')
  mkdirSync(starterTestDir, { recursive: true })
  writeFileSync(
    resolve(starterTestDir, 'example.test.ts'),
    `import { describe, expect, it } from 'bun:test'\n\ndescribe('example', () => {\n  it('runs the test suite', () => {\n    expect(true).toBe(true)\n  })\n})\n`,
    'utf8',
  )

  log.success('App starts with a clean test suite')
}

/**
 * End on one commit holding the generated app.
 *
 * `git init` used to be the last thing done to the repository, so a new app
 * started as a few hundred untracked files: the first change someone made had
 * nothing to be compared with, and the first commit mixed their work with the
 * scaffold. Only for a repository this run created. A cloned one has a history
 * and an owner, and what goes into it is theirs to decide.
 *
 * Never fatal: the app is complete either way, and a machine with no git
 * identity is the ordinary reason this cannot be done.
 */
function recordScaffold(path: string) {
  const reason = commitScaffold(path, appIdentity(path).displayName)
  if (reason === null)
    log.success('Committed the generated app')
  else
    log.warn(`Left the generated app uncommitted (${reason}). Make the first commit yourself.`)
}

function ensureExecutableScripts(path: string) {
  for (const script of ['buddy', 'bootstrap']) {
    try {
      chmodSync(resolve(path, script), 0o755)
    }
    catch {
      // If the template changes and a script is not present, install() will
      // surface the missing executable in the command that needs it.
    }
  }
}

/**
 * Install the new project's system dependencies and JavaScript packages.
 *
 * Resolves to why the system dependencies are missing, or `null` when
 * everything is installed. A Pantry failure no longer ends the scaffold
 * halfway (stacksjs/stacks#3209): the JavaScript packages, which every later
 * step needs, are installed with Bun instead, and the caller reports what is
 * left. Only a scaffold with no `node_modules` at all stops here.
 */
async function ensureEnv(path: string, options: NewOptions): Promise<string | null> {
  log.info('Ensuring your environment is ready...')
  if (options.provision === false) {
    const installed = await runCommand(['bun', 'install'], { cwd: path })
    if (resultFailed(installed)) throw installed.error
    log.success('JavaScript dependencies installed; system provisioning skipped')
    // Nothing is missing: skipping the system packages is what was asked for.
    return null
  }

  const outcome = await installScaffoldDependencies({
    pantry: async () => {
      const failure = await attemptPantryDependencies(path)
      return failure === null ? null : failureReason(failure.error)
    },
    hasNodeModules: () => existsSync(resolve(path, 'node_modules')),
    bunInstall: async () => {
      const bun = bunExecutable(Bun.which('bun'), process.execPath, isCompiledBinary())
      if (bun === null)
        return 'Bun is not on PATH, and this buddy is a compiled binary, so it cannot run Bun itself.'
      log.info('Installing the JavaScript packages with Bun...')
      const result = await runCommand([bun, 'install'], { cwd: path })
      return resultFailed(result) ? failureReason(result.error) : null
    },
  })

  if (outcome.status === 'complete') {
    log.success('Environment is ready')
    return null
  }

  if (outcome.status === 'system-dependencies-missing') {
    log.warn(`Pantry could not install the system dependencies (${outcome.pantryFailure}). Continuing with the JavaScript packages Bun installed.`)
    return outcome.pantryFailure
  }

  if (outcome.pantryFailure !== null)
    await log.error(`Pantry could not install the dependencies: ${outcome.pantryFailure}`)
  await log.error(`Bun could not install the JavaScript packages either: ${outcome.bunFailure}`)
  await log.error(`${path} is only partly scaffolded. Delete it and run \`buddy new\` again once the installers can reach their registries.`)
  process.exit(ExitCode.FatalError)
}

/** Resolves to whether it ran `git init`, which is what decides the first commit. */
async function install(path: string, options: CreateOptions): Promise<boolean> {
  log.info('Installing & setting up Stacks')

  log.info('Copying .env.example → .env')
  let result = await runCommand('cp .env.example .env', { ...options, cwd: path })

  if (resultFailed(result)) {
    await log.error(result.error)
    process.exit(ExitCode.FatalError)
  }

  // The template ships .env.development/.staging/.production encrypted with
  // the UPSTREAM repo's dotenvx keys (and no .env.keys), so a fresh app can
  // never decrypt them — they only leak "encrypted:..." garbage into config
  // (e.g. `email.default: expected one of [...], got "encrypted:..."`).
  // Drop them; `buddy env:encrypt` regenerates per-project files when needed.
  log.info('Removing template-encrypted env files...')
  const { rm } = await import('node:fs/promises')
  for (const stale of ['.env.development', '.env.staging', '.env.production', '.env.keys'])
    await rm(`${path}/${stale}`, { force: true })

  log.info('Generating application key...')
  const keyResult = await runAction(Action.KeyGenerate, { ...options, cwd: path })
  if (resultFailed(keyResult)) {
    await log.error(keyResult.error)
    process.exit(ExitCode.FatalError)
  }

  // Scaffolding into a cloned repository is supported (see isFolderCheck), and
  // re-running `git init` there would be pointless noise at best.
  const createdRepository = !existsSync(resolve(path, '.git'))
  if (!createdRepository) {
    log.info('Existing git repository detected, skipping git init')
  }
  else {
    log.info('Initializing git repository...')
    result = await runCommand('git init', { ...options, cwd: path })
    if (resultFailed(result)) {
      await log.error(result.error)
      process.exit(ExitCode.FatalError)
    }
  }

  log.success('Installed & set-up 🚀')
  return createdRepository
}

/**
 * The template ships the whole framework source under `storage/framework/core`
 * wired up as a Bun workspace. That layout is for working ON Stacks; an app that
 * only works WITH Stacks wants the same packages from the Pantry registry, which is what the
 * single `stacks` dependency in package.json pulls in. So the default is to
 * unvendor right after install, and `--with-core` opts back into the workspace.
 *
 * Delegating to the new project's own `./buddy` keeps the whole rewrite (root
 * manifest, workspace globs, bunfig preloads, symlink pruning, reinstall) in the
 * one implementation that owns it, and runs it with the new project as cwd,
 * which is what it resolves paths against.
 *
 * `--force` is required and safe here: the check it bypasses exists to protect
 * local edits to vendored packages, and this tree is a pristine template
 * download seconds old. Unvendoring before the first commit also keeps ~2,000
 * vendored framework files out of the repository's history for good.
 */
async function unvendorCore(path: string, options: NewOptions, withBun: boolean) {
  log.info('Resolving the framework from the Pantry registry (pass --with-core to keep it vendored)...')

  // Pantry already failed on the system dependencies, so install the published
  // packages with Bun rather than retrying Pantry for eight minutes (#3209).
  const command = withBun ? './buddy unpublish:core --all --force --installer bun' : './buddy unpublish:core --all --force'
  const result = await runCommand(command, { ...options, cwd: path })

  if (resultFailed(result)) {
    const reason = result.error instanceof Error
      ? (result.error.stack ?? result.error.message)
      : String(result.error ?? '').trim()

    log.error('Could not resolve the framework from the Pantry registry.')
    log.error(reason.length > 0 ? reason : 'The step failed without reporting a reason.')
    log.error('')
    log.error(`The project at ${path} is half converted: the vendored framework has been`)
    log.error('removed and the published packages are not in place yet, so ./buddy cannot')
    log.error('boot there. Finish it by hand with:')
    log.error('')
    await log.error(`  cd ${path} && rm -f node_modules/stacks && bun install`)
    await log.error('')
    await log.error('Or start over with `--with-core` to keep the framework vendored.')
    process.exit(ExitCode.FatalError)
  }

  log.success('Framework resolved from the Pantry registry')
}

/**
 * Generate `deps.yaml` from `config/deps.ts`, and drop the template's
 * `deps.yml`.
 *
 * The config is the one place a project declares its system dependencies;
 * Pantry needs them as YAML because evaluating the config takes Bun, which is
 * one of the dependencies. The template shipped a hand-kept `deps.yml` beside
 * the config, and the two had drifted: it lacked the mail server the config
 * declares on purpose, so a new app's password resets failed silently in
 * development until someone ran `buddy setup`. `buddy setup` regenerates the
 * same file from the same config, so they stay one source.
 */
export async function generatePantryDeps(path: string): Promise<void> {
  try {
    if (await optimizePantryDeps(path, { preferYaml: true }) && existsSync(resolve(path, 'deps.yaml')))
      rmSync(resolve(path, 'deps.yml'), { force: true })
  }
  catch (error) {
    log.warn(`Could not generate deps.yaml from config/deps.ts, keeping the template's deps.yml: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Remove what builds, benchmarks or publishes the framework itself - `bench/`,
 * the publish scripts, the framework's tsconfigs and package.json scripts - and
 * repoint content globs at the published packages. See
 * `../scaffold-package-app`. Runs before `unvendorCore`, which otherwise
 * reports every one of those files as a broken reference to the core it is
 * about to remove.
 */
function trimFrameworkOnlyFiles(path: string) {
  try {
    const removed = pruneFrameworkOnlyFiles(path)
    const scripts = applyAppPackageScripts(path)
    // The framework's own hold on the STX packages is for its workspace, not for an app.
    applyAppPackageOverrides(path)
    rewriteCoreContentPaths(path)
    stripFrameworkManifestCredits(path)
    log.success(`Removed ${removed.length} framework-only path${removed.length === 1 ? '' : 's'} and ${scripts.removed.length} framework-only script${scripts.removed.length === 1 ? '' : 's'}`)
  }
  catch (error) {
    log.warn(`Could not remove the framework-only files: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Leave out the migrations of the features this app has off; `<feature>:install`
 * copies them in from `@stacksjs/defaults`. `--with-core` keeps them, because
 * its workspace `@stacksjs/defaults` is unbuilt and has none to copy back.
 */
async function dropDisabledFeatureMigrations(path: string) {
  try {
    const removed = await deleteDisabledFeatureMigrations(path)
    log.success(`Left out ${removed.length} migration${removed.length === 1 ? '' : 's'} of the features this app has off`)
  }
  catch (error) {
    log.warn(`Could not remove the migrations of the features this app has off: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Collapse the remaining framework SQLite migrations into one baseline
 * `database/schema/sqlite-schema.sql` using a scratch SQLite database, leaving
 * `database/migrations/` clean for the app's own migrations.
 *
 * `buddy migrate` loads the dump on fresh SQLite databases, `<feature>:install`
 * copies any later bundle's migrations on top of it, and `buddy migrate:switch`
 * regenerates dialect-specific SQL from models when moving to Postgres/MySQL.
 */
export async function squashStarterMigrations(path: string, buddyCmd: string[] = ['./buddy']): Promise<{ squashed: number, schemaPath: string } | null> {
  const migrationsDir = join(path, 'database/migrations')
  if (!existsSync(migrationsDir))
    return null

  const before = readdirSync(migrationsDir).filter(file => file.endsWith('.sql'))
  if (before.length === 0)
    return null

  const scratch = mkdtempSync(join(tmpdir(), 'stacks-starter-squash-'))
  const dbPath = join(scratch, 'squash.sqlite')
  const env = {
    ...process.env,
    APP_ENV: 'local',
    APP_KEY: process.env.APP_KEY || 'base64:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    DB_CONNECTION: 'sqlite',
    DB_DATABASE_PATH: dbPath,
    CI: '1',
  }

  try {
    for (const args of [['migrate'], ['schema:dump', '--prune']]) {
      const child = Bun.spawn([...buddyCmd, ...args], {
        cwd: path,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      if (code !== 0)
        throw new Error(`buddy ${args.join(' ')} exited ${code}: ${(stderr || stdout).trim().slice(0, 400)}`)
    }

    const after = existsSync(migrationsDir) ? readdirSync(migrationsDir).filter(file => file.endsWith('.sql')).length : 0
    const squashed = before.length - after
    const schemaPath = join(path, 'database/schema/sqlite-schema.sql')
    if (squashed > 0 && existsSync(schemaPath)) {
      log.success(`Squashed ${squashed} framework migrations into database/schema/sqlite-schema.sql`)
      return { squashed, schemaPath }
    }
    return null
  }
  catch (error) {
    log.warn(`Could not squash starter migrations into database/schema/sqlite-schema.sql: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
  finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * Run the framework defaults from `node_modules/@stacksjs/defaults` through a
 * gitignored `storage/framework/defaults` link, instead of committing the
 * 2,600-odd files the template vendored there. They are identical to the
 * installed package, and the copy was the one thing `buddy upgrade` had to
 * keep in step by hand. `--vendor-defaults` keeps the copy.
 */
function linkFrameworkDefaults(path: string) {
  log.info('Linking the framework defaults from node_modules (pass --vendor-defaults to commit a copy)...')
  try {
    const adopted = adoptPackagedDefaults(path)
    log.success(`storage/framework/defaults now links to ${relative(path, adopted.packageRoot)}`)
  }
  catch (error) {
    log.warn(`Could not move the framework defaults to node_modules: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Rebuild the auto-import barrels after `--minimal` has stripped features, or
 * after the defaults moved to node_modules.
 *
 * The template ships its generated barrels (`storage/framework/auto-imports/
 * jobs.ts`, `functions.ts`, ...) for the full kitchen-sink tree, so they name
 * files the strip just deleted. Every boot
 * of a minimal app then warned that `jobs.ts failed to load` and dropped
 * every job it exports, before the user had written a line. Runs last, once
 * `./buddy` boots from whichever framework the project ended up on.
 */
async function regenerateAutoImports(path: string, options: NewOptions) {
  const result = await runCommand('./buddy generate --types', { ...options, cwd: path })
  if (resultFailed(result))
    log.warn('Could not regenerate the auto-import barrels. Run `./buddy generate --types` in the project before `./buddy dev`.')
}

function applyAppGeneratedFiles(path: string) {
  try {
    const changed = applyAppGeneratedFilesTemplate(path)
    if (changed.length > 0)
      log.success(`Left the generated files out of git; \`bun install\` rebuilds them (${changed.join(', ')})`)
  }
  catch (error) {
    log.warn(`Could not leave the generated files out of git: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Implements `./buddy new --minimal` (stacksjs/stacks#1854): the
 * `@stacksjs/gitit` template clones the kitchen-sink layout (every
 * feature's actions, models, views, config), so the minimal pass
 * disables each feature flag and removes its stamped scaffolding right
 * after install. Users can re-add features later via
 * `./buddy <feature>:install`.
 */
async function stripFeatures(path: string) {
  log.info('Stripping optional feature bundles (--minimal)...')
  const results = await uninstallAllFeatures({ root: path })

  // The dashboard carried the login routes; keep them without it.
  const authEnv = ensureAuthRoutesEnv(path)
  if (authEnv.length > 0)
    log.info(`  - kept the auth routes mounted (STACKS_DEFAULT_ROUTES=auth in ${authEnv.join(', ')})`)

  // Minimal apps don't boot a Meilisearch daemon; use the built-in SQL search driver.
  const searchEnv = ensureMinimalSearchDriverEnv(path)
  if (searchEnv.length > 0)
    log.info(`  - set zero-dependency search driver (SEARCH_ENGINE_DRIVER=database in ${searchEnv.join(', ')})`)

  let strippedAny = false
  for (const { feature, configOutcome, filesRemoved } of results) {
    if (configOutcome === 'flipped' || filesRemoved.length > 0) {
      strippedAny = true
      const fileSummary = filesRemoved.length > 0 ? ` (${filesRemoved.length} path${filesRemoved.length === 1 ? '' : 's'})` : ''
      log.info(`  - ${feature}${fileSummary}`)
    }
  }

  if (!strippedAny)
    log.info('  → no feature scaffolding present; nothing to strip.')
  else
    log.success('Minimal skeleton ready - run `./buddy <feature>:install` to add features back.')
}
