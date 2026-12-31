// Node-modules app upgrade path. Unlike `framework.ts` (which syncs vendored
// framework *source* into storage/framework/core), an app that consumes the
// published framework from node_modules upgrades by bumping its `stacks` +
// `@stacksjs/*` dependency versions and reinstalling — the "Laravel Shift"
// style framework bump. We deliberately use `console.*` + `process.exit` here
// (same as framework.ts) because the calling script exits synchronously.
/* eslint-disable no-console */
import type { PackageMetadata } from './package-metadata'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import process from 'node:process'
import { buddyOptionArgs, runCommand } from '@stacksjs/cli'
import { DEFAULTS_SYNC_MARKER, installedDefaultsVersion } from '@stacksjs/path'
import { runPostSyncAiRefresh, runPostSyncDatabaseTypesRefresh } from './framework-hooks'
import { pantryExecutable } from '../build/ios-toolchain'
import {
  dropMissingFrameworkWorkspaces,
  measureDefaultsDrift,
  migrateAppGatesUser,
  migrateAppPathAliases,
  migrateBuddyBotConfig,
  migratePackageProjectManifest,
  migratePackageProjectTsconfig,
  summarizeStructureChanges,
  syncPackageProjectFiles,
} from './package-project'
import { bunPackageMetadata, frameworkPackageMetadata } from './package-metadata'
import type { LocalSource } from './local-source'
import { applyLocalSourceUpgrade, previewLocalSourceUpgrade, previewRegistryReturn, readLocalSourceRecord, resolveLocalSource, returnToRegistryPackages } from './local-source'
import { describeDanglingRouteActions, findDanglingRouteActions, pruneRetiredScaffoldRoutes } from './route-actions'

export interface PackageUpgradeOptions {
  /** Pin an exact target version (e.g. 0.70.70). Overrides channel. */
  version?: string
  /** Track the `canary` dist-tag instead of `latest`. */
  canary?: boolean
  /** Track the `latest` (stable) dist-tag. Default. */
  stable?: boolean
  /** Re-write + reinstall even if already at the target version. */
  force?: boolean
  /** Preview the changes without writing package.json or installing. */
  dryRun?: boolean
  /** Skip the post-bump `bun install`. */
  noPostinstall?: boolean
  /**
   * Accept a target that moves a dependency the app already declares to an
   * older version. Refused by default: an upgrade that goes backwards is not
   * expected, not diagnosable from its symptoms, and nobody re-reads an
   * upgrade's output looking for smaller numbers (stacksjs/stacks#3011).
   */
  allowDowngrade?: boolean
  /**
   * A Stacks checkout to build the framework packages from instead of the
   * registry (stacksjs/stacks#3539). A later upgrade without it returns to the
   * published packages.
   */
  from?: string
  /** Internal one-shot handoff, shared with the vendored upgrader's restart protocol. */
  restarted?: boolean
  /** The bootstrap installed or changed manifests before its one-shot handoff. */
  changedBeforeRestart?: boolean
}

export interface PkgJson {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  overrides?: Record<string, unknown>
  resolutions?: Record<string, unknown>
  [key: string]: unknown
}

export function hasStacksDependency(pkg: PkgJson): boolean {
  return Boolean(pkg.dependencies?.stacks || pkg.devDependencies?.stacks)
}

export function standalonePackageUpdateCommand(): string {
  return 'bun update'
}

/**
 * Refresh the framework through its declared meta-package only.
 *
 * Passing every transitive `@stacksjs/*` name to `bun update` makes Bun promote
 * those packages into the application's direct dependencies. Updating the
 * already-declared `stacks` package refreshes its dependency graph without
 * rewriting the application's ownership boundary.
 */
export function frameworkPackageUpdateCommand(target: string, force = false): string {
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(target))
    throw new Error('The framework install target must be a published version.')
  // A bare `bun update stacks` follows the app's caret/tilde range and can
  // advance past the release whose metadata and project files we selected.
  return `bun update stacks@${target}${force ? ' --force' : ''}`
}

/** The installed meta-package version, or null when dependencies are absent/incomplete. */
export function installedStacksVersion(projectRoot: string): string | null {
  try {
    const manifest = JSON.parse(readFileSync(join(projectRoot, 'node_modules/stacks/package.json'), 'utf-8')) as { version?: unknown }
    return typeof manifest.version === 'string' ? manifest.version : null
  }
  catch {
    return null
  }
}

/** Whether the declared target still needs to be installed locally. */
export function needsFrameworkInstall(projectRoot: string, target: string, runtimePins: Record<string, string> = {}): boolean {
  try {
    const metaRoot = join(projectRoot, 'node_modules/stacks')
    const installed = JSON.parse(readFileSync(join(metaRoot, 'package.json'), 'utf8')) as { version?: string, dependencies?: Record<string, string> }
    if (installed.version !== target) return true

    const projectPath = join(projectRoot, 'package.json')
    const project = existsSync(projectPath) ? JSON.parse(readFileSync(projectPath, 'utf8')) as PkgJson : {}
    const publishedRange = /^[\^~]?\d+\.\d+\.\d+(?:-[\w.-]+)?$/
    const customResolution = (name: string): boolean => {
      const rule = project.overrides?.[name] ?? project.resolutions?.[name]
      return rule !== undefined && (typeof rule !== 'string' || !publishedRange.test(rule))
    }

    // Bun can replace the meta-package before a later download fails. Its
    // version alone does not prove the transaction or lockfile completed.
    const lockPath = join(projectRoot, 'bun.lock')

    if (existsSync(lockPath)) {
      const lock = Bun.JSONC.parse(readFileSync(lockPath, 'utf8')) as { packages?: Record<string, unknown[]> }
      if (lock.packages?.stacks?.[0] !== `stacks@${target}`) return true
    }

    for (const [name, version] of Object.entries(installed.dependencies ?? {})) {
      if (!name.startsWith('@stacksjs/') || version !== target || customResolution(name)) continue

      const manifest = JSON.parse(readFileSync(Bun.resolveSync(`${name}/package.json`, metaRoot), 'utf8')) as { version?: string }
      if (manifest.version !== target) return true
    }

    if (Object.keys(runtimePins).length) {
      const declared = { ...project.dependencies, ...project.devDependencies }

      for (const [name, version] of Object.entries(runtimePins)) {
        const spec = declared[name]
        if (typeof spec !== 'string' || !publishedRange.test(spec) || customResolution(name)) continue

        const manifest = JSON.parse(readFileSync(Bun.resolveSync(`${name}/package.json`, projectRoot), 'utf8')) as { version?: string }
        // What the manifest declares, not its base: `^0.2.908` installs the
        // newest 0.2.x, and demanding 0.2.908 exactly failed every upgrade of
        // an app whose runtime had published a patch since the release.
        const installedVersion = manifest.version ?? ''
        if (!Bun.semver.satisfies(installedVersion, spec) || Bun.semver.order(installedVersion, baseVersion(version)) < 0) return true
      }
    }

    return false
  }
  catch {
    return true
  }
}

/** Native-only locks have no JavaScript workspace declarations to synchronize. */
function pantryWorkspaceMetadataState(projectRoot: string): 'native-only' | 'current' | 'stale' {
  try {
    const lock = JSON.parse(readFileSync(join(projectRoot, 'pantry.lock'), 'utf8')) as { workspaces?: Record<string, Record<string, unknown>> }

    if (!Object.hasOwn(lock, 'workspaces')) {
      const declared = ['package.json', 'pantry.json', 'pantry.jsonc'].some(name => {
        const file = join(projectRoot, name)
        if (!existsSync(file)) return false

        const configuration = Bun.JSONC.parse(readFileSync(file, 'utf8'))
        if (!configuration || typeof configuration !== 'object' || Array.isArray(configuration))
          throw new TypeError(`Invalid workspace configuration: ${name}`)

        return Object.hasOwn(configuration, 'workspaces')
      })
      return declared ? 'stale' : 'native-only'
    }

    if (!lock.workspaces || typeof lock.workspaces !== 'object' || Array.isArray(lock.workspaces)) return 'stale'

    for (const [workspace, recorded] of Object.entries(lock.workspaces)) {
      if (isAbsolute(workspace) || workspace.split(/[\\/]/).includes('..')) return 'stale'

      const manifest = JSON.parse(readFileSync(join(projectRoot, workspace, 'package.json'), 'utf8')) as Record<string, unknown>

      for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
        const entries = (value: unknown) => Object.entries((value ?? {}) as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
        if (JSON.stringify(entries(recorded[field])) !== JSON.stringify(entries(manifest[field]))) return 'stale'
      }
    }

    return 'current'
  }
  catch { return 'stale' }
}

const PANTRY_REFRESH_COMMAND = 'pantry install --ignore-scripts'

/**
 * How long the upgrade's `pantry install` may run, in milliseconds.
 *
 * It is there to refresh pantry.lock's workspace metadata, but it is a whole
 * install. In a checkout with no `pantry/` directory (a fresh clone, a new
 * worktree) it first downloads every system package deps.yaml names, about
 * 1.1 GB for a default app. It had 120 seconds, was killed part-way through
 * that download, and the upgrade stopped before its target migrations.
 *
 * `buddy setup` gives the same install 20 minutes and reads
 * `PANTRY_DEPENDENCIES_TIMEOUT_MS` to change that; so does this.
 */
export function pantryRefreshTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  const value = Number(env.PANTRY_DEPENDENCIES_TIMEOUT_MS)
  return Number.isFinite(value) && value > 0 ? value : 20 * 60_000
}

/** What stopped the Pantry refresh, and the command that finishes it by hand. */
export function pantryRefreshFailure(failure: { timedOutAfterMs?: number } = {}): string {
  const limit = failure.timedOutAfterMs
  const minutes = limit !== undefined && limit >= 60_000 && limit % 60_000 === 0 ? limit / 60_000 : null
  const reason = limit === undefined
    ? `\`${PANTRY_REFRESH_COMMAND}\` failed, or left pantry.lock out of step with the workspace manifests.`
    : `\`${PANTRY_REFRESH_COMMAND}\` was stopped after ${minutes === null ? `${Math.ceil(limit / 1000)} seconds` : `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`}. In a checkout without a pantry/ directory it downloads the system packages deps.yaml names first; PANTRY_DEPENDENCIES_TIMEOUT_MS (milliseconds) allows it longer.`
  return `The framework was installed, but Pantry workspace metadata is not current: ${reason} Run \`${PANTRY_REFRESH_COMMAND}\` in the project root, then re-run \`buddy upgrade\` before committing the lockfiles.`
}

export async function refreshPantryWorkspaceMetadata(projectRoot: string, changed: boolean): Promise<void> {
  if (!existsSync(join(projectRoot, 'pantry.lock'))) return

  const state = pantryWorkspaceMetadataState(projectRoot)
  if (state === 'native-only' || (!changed && state === 'current')) return

  const pantry = pantryExecutable(projectRoot)
  const timeoutMs = pantryRefreshTimeoutMs()
  console.log(`  Refreshing Pantry workspace metadata with \`${PANTRY_REFRESH_COMMAND}\`...`)
  const result = await runCommand([pantry, 'install', '--ignore-scripts'], {
    cwd: projectRoot,
    env: { PANTRY_ENV_DEPS: '0' },
    timeoutMs,
  })
  if (result.isErr && /timed out after/i.test(String((result.error as Error | undefined)?.message ?? result.error)))
    throw new Error(pantryRefreshFailure({ timedOutAfterMs: timeoutMs }))
  if (result.isErr || pantryWorkspaceMetadataState(projectRoot) === 'stale')
    throw new Error(pantryRefreshFailure())
}

async function updateStandalonePackage(projectRoot: string, options: PackageUpgradeOptions): Promise<void> {
  console.log('\n  Standalone package detected. No Stacks framework source is installed.')

  if (options.dryRun) {
    console.log('  --dry-run: would refresh the package dependencies with `bun update`. No files were changed.\n')
    return
  }

  if (options.noPostinstall) {
    console.log('  --no-postinstall: skipping the dependency refresh. Run `bun update` when ready.\n')
    return
  }

  console.log('  Refreshing declared dependencies...\n')
  const result = await runCommand(standalonePackageUpdateCommand(), { cwd: projectRoot })

  if (result.isErr) {
    console.error('\n✗ The dependency refresh failed. Resolve the reported error and re-run `buddy update`.\n')
    process.exit(1)
  }

  console.log('\n✔ Standalone package dependencies are up to date.\n')
  return
}

/** The plain versions the manifest declares for `names` (direct declarations only). */
export function declaredPins(pkg: PkgJson, names: string[]): Record<string, string> {
  const declared = { ...pkg.devDependencies, ...pkg.dependencies }
  const pins: Record<string, string> = {}

  for (const name of names) {
    const spec = declared[name]
    if (typeof spec === 'string' && /^[\^~]?\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(spec)) pins[name] = baseVersion(spec)
  }

  return pins
}

/** Resolve the target version + the `stacks` meta's declared dependency ranges. */
async function resolveTarget(options: PackageUpgradeOptions, metadata: PackageMetadata): Promise<{ version: string, metaDeps: Record<string, string>, runtimePins: Record<string, string>, craftFloor?: string }> {
  const selector = options.version || (options.canary ? 'canary' : 'latest')
  const meta = await metadata.manifest('stacks', selector)
  const version = meta?.version
  if (meta?.name !== 'stacks' || !version || (options.version && version !== options.version))
    throw new Error(`Could not resolve stacks@${selector} from the application's Bun registry.`)

  // The actions manifest for this release names the frontend runtimes it
  // uses, which publish on separate version lines.
  const manifest = await metadata.manifest('@stacksjs/actions', version)
  if (manifest?.name !== '@stacksjs/actions' || manifest.version !== version)
    throw new Error(`Could not resolve the frontend dependencies shipped by @stacksjs/actions@${version}.`)

  return { version, metaDeps: meta.dependencies ?? {}, runtimePins: await resolveRuntimePins(manifest.dependencies ?? {}, metadata), craftFloor: craftFloor(manifest) }
}

const RUNTIME_PACKAGES = ['@stacksjs/stx', '@stacksjs/components', 'bun-plugin-stx', '@stacksjs/desktop', '@stacksjs/sanitizer', 'stx-router'] as const
type RuntimeLock = { packages?: Record<string, unknown>, workspaces?: Record<string, unknown> }

/**
 * Find split runtime versions without deleting any resolution. Bun needs the
 * complete dependency graph for a targeted update. A dangling dependency can
 * cause it to discard the whole lock and upgrade unrelated packages (#3694).
 */
export function splitRuntimeFromLock(lock: RuntimeLock): string[] {
  const packages = lock.packages ?? {}
  const entriesOf = (name: string): string[] => Object.keys(packages).filter(key => key === name || key.endsWith(`/${name}`))
  const versionOf = (key: string): string | undefined => {
    const entry = packages[key]
    return Array.isArray(entry) && typeof entry[0] === 'string' ? entry[0].slice(entry[0].lastIndexOf('@') + 1) : undefined
  }

  return RUNTIME_PACKAGES.filter(name => new Set(entriesOf(name).map(versionOf)).size > 1)
}

/** Remove older workspace installs that would shadow the sole hoisted lock entry. */
export function pruneStaleWorkspaceRuntime(projectRoot: string, lock: RuntimeLock): string[] {
  const packages = lock.packages ?? {}
  const root = realpathSync(projectRoot)
  const removed: string[] = []
  const installedVersion = (directory: string, name: string): string | undefined => {
    try {
      // Skip linked local overrides and linked install directories.
      if (realpathSync(directory) !== directory) return

      const manifestPath = join(directory, 'package.json')
      if (!lstatSync(manifestPath).isFile()) return

      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: string, version?: string }
      if (manifest.name === name && manifest.version && Bun.semver.satisfies(manifest.version, '>=0.0.0-0')) return manifest.version
    }
    catch {
      // Missing directories and incomplete manifests cannot identify a stale install.
    }
  }

  for (const name of RUNTIME_PACKAGES) {
    if (Object.keys(packages).some(key => key.endsWith(`/${name}`))) continue

    const entry = packages[name]
    const version = installedVersion(join(root, 'node_modules', name), name)
    if (!version || !Array.isArray(entry) || entry[0] !== `${name}@${version}` || typeof entry[3] !== 'string' || !entry[3].startsWith('sha')) continue

    for (const workspace of Object.keys(lock.workspaces ?? {})) {
      const directory = join(workspace, 'node_modules', name)
      if (!workspace || isAbsolute(workspace) || workspace.split(/[\\/]/).includes('..') || workspace.split(/[\\/]/).includes('node_modules')) continue

      const nestedVersion = installedVersion(join(root, directory), name)
      if (!nestedVersion || Bun.semver.order(nestedVersion, version) >= 0) continue

      rmSync(join(root, directory), { recursive: true, force: true })
      removed.push(directory)
    }
  }

  return removed
}

/** Refresh only duplicated runtime packages, preserving the app's declared dependencies. */
export async function installOneRuntime(
  projectRoot: string,
  run: (command: string, options: { cwd: string }) => Promise<{ isErr: boolean }> = runCommand,
): Promise<string[]> {
  const lockPath = join(projectRoot, 'bun.lock')
  if (!existsSync(lockPath))
    return []

  const lock = Bun.JSONC.parse(readFileSync(lockPath, 'utf8')) as RuntimeLock
  const split = splitRuntimeFromLock(lock)

  if (split.length > 0) {
    const originalLock = readFileSync(lockPath)
    const manifestPath = join(projectRoot, 'package.json')
    const manifest = readFileSync(manifestPath)

    try {
      const updated = await run(`bun update ${split.join(' ')} --lockfile-only`, { cwd: projectRoot })
      if (!readFileSync(manifestPath).equals(manifest))
        throw new Error('Updating split STX runtime packages changed the application manifest.')
      if (updated.isErr)
        throw new Error(`Could not update ${split.join(', ')} in bun.lock.`)

      const installed = await run('bun install --frozen-lockfile', { cwd: projectRoot })
      if (installed.isErr)
        throw new Error(`Installing the updated runtime failed for ${split.join(', ')}.`)
    }
    catch (error) {
      if (!existsSync(manifestPath) || !readFileSync(manifestPath).equals(manifest))
        writeFileSync(manifestPath, manifest)
      writeFileSync(lockPath, originalLock)
      throw error
    }
  }

  // What a re-resolution cannot join is a dependency pinning a release the
  // framework does not accept; that belongs to the dependency, not this app.
  const after = split.length ? Bun.JSONC.parse(readFileSync(lockPath, 'utf8')) as RuntimeLock : lock
  const removed = pruneStaleWorkspaceRuntime(projectRoot, after)
  if (removed.length > 0)
    console.log(`  Removed stale workspace runtime installs: ${removed.join(', ')}.\n`)
  const still = splitRuntimeFromLock(after)
  if (still.length > 0)
    console.warn(`  ${still.join(', ')} still resolve to more than one version: a dependency pins an STX release outside the framework's range. \`bun why ${still[0]}\` names it.`)
  return split.filter(name => !still.includes(name))
}
/** The three every framework release declares: the runtime, its components, its compiler. */
const RUNTIME_COHORT = ['@stacksjs/stx', '@stacksjs/components', 'bun-plugin-stx'] as const

/**
 * Independently versioned frontend packages paired with a published framework:
 * the release the framework was built and tested against.
 *
 * A framework release names that release one of two ways. Exactly
 * (`0.2.807`), as releases did for a while. Or as the floor of a range
 * (`^0.2.842`), so that an app on a newer STX patch installs one copy of STX
 * and not the framework's beside its own (stacksjs/stacks#3260); the release
 * it was tested against is then the floor.
 *
 * A range is only read that way when the runtime, its components and its
 * compiler all name the same floor. Older releases declared loose ranges with
 * a different floor each (`^0.2.408` beside `^0.2.406`), which described no
 * tested release, and taking a pin from one of those would align an app to a
 * version nobody chose.
 */
export function publishedRuntimePins(dependencies: Record<string, string>): Record<string, string> {
  const exact = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/
  const pins: Record<string, string> = {}

  for (const name of RUNTIME_PACKAGES) {
    const version = dependencies[name]
    if (version && exact.test(version))
      pins[name] = version
  }

  const floors = RUNTIME_COHORT.map(name => /^\^(\d+\.\d+\.\d+(?:-[\w.-]+)?)$/.exec(dependencies[name] ?? '')?.[1])
  const floor = floors[0]

  if (floor && floors.every(candidate => candidate === floor)) {
    for (const name of RUNTIME_PACKAGES) {
      if (dependencies[name] === `^${floor}`)
        pins[name] = floor
    }
  }

  return pins
}

/**
 * The newest release at or past `floor`, within its minor line, that every one
 * of `names` has published.
 *
 * The framework's packages ask for the STX release they were tested against
 * "or newer", so an install resolves each of them to the newest patch. An app
 * that pins the tested release itself then holds a second, older copy at the
 * top while fifteen framework packages nest the newer one: two runtimes that do
 * not share what they register. Pinned to what the framework's ranges resolve
 * to, the app and the framework install one copy.
 */
async function newestRuntimeRelease(floor: string, names: string[], metadata: PackageMetadata): Promise<string> {
  const published = await Promise.all(names.map(name => metadata.releases(name)))

  const prerelease = floor.includes('-')
  const candidates = [...published[0]?.versions ?? []]
    .filter(version => Bun.semver.satisfies(version, `^${floor}`) && (prerelease || !version.includes('-')))
    // Never past what a package calls its latest: a release still being promoted is not one yet.
    .filter(version => published.every(({ latest }) => !latest || Bun.semver.order(version, latest) <= 0))
    .sort((a, b) => Bun.semver.order(b, a))

  return candidates.find(version => published.every(({ versions }) => versions.has(version))) ?? floor
}

/** Read the STX release's nested runtime pins before changing an app. */
export async function resolvePublishedRuntimePins(dependencies: Record<string, string>, read?: typeof fetch): Promise<Record<string, string>> {
  return resolveRuntimePins(dependencies, frameworkPackageMetadata(read))
}

async function resolveRuntimePins(dependencies: Record<string, string>, metadata: PackageMetadata): Promise<Record<string, string>> {
  const pins = publishedRuntimePins(dependencies)
  const floor = pins['@stacksjs/stx']
  if (!floor)
    return pins

  // The cohort released with the runtime moves with it to the newest release
  // they all published (see `newestRuntimeRelease`).
  const cohort = Object.keys(pins).filter(name => pins[name] === floor)
  const version = await newestRuntimeRelease(floor, cohort, metadata)
  for (const name of cohort)
    pins[name] = version

  const manifest = await metadata.manifest('@stacksjs/stx', version)
  if (manifest?.name !== '@stacksjs/stx' || manifest.version !== version)
    throw new Error(`Could not resolve the runtime dependencies shipped by @stacksjs/stx@${version}.`)

  for (const [name, target] of Object.entries(publishedRuntimePins(manifest.dependencies ?? {}))) {
    if (pins[name] && pins[name] !== target)
      throw new Error(`The published framework and STX manifests disagree on ${name}.`)

    pins[name] = target
  }

  return pins
}

/**
 * Whether the app already declares a compatible release at or past `target`:
 * the same minor line for a 0.x package (`^target` in semver terms). STX ships
 * patches ahead of the framework, and an app that took one keeps it rather than
 * being pulled back to the release the framework last pinned.
 */
export function keepsNewerRelease(spec: string, target: string): boolean {
  const declared = baseVersion(spec)
  const plain = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/
  return plain.test(declared) && plain.test(target)
    && Bun.semver.order(declared, target) >= 0 && Bun.semver.satisfies(declared, `^${target}`)
}

/**
 * Align existing direct declarations and flat installer rules; never add
 * dependencies. A newer compatible patch the app already declares is kept
 * unless `exact` asks for the framework's own pins (`--allow-downgrade`).
 */
export function applyRuntimePins(pkg: PkgJson, pins: Record<string, string>, options: { exact?: boolean } = {}): Array<{ name: string, from: string, to: string, field?: 'overrides' | 'resolutions' }> {
  const changes: Array<{ name: string, from: string, to: string, field?: 'overrides' | 'resolutions' }> = []

  for (const field of ['dependencies', 'devDependencies', 'overrides', 'resolutions'] as const) {
    const declarations = pkg[field]
    if (!declarations || typeof declarations !== 'object' || Array.isArray(declarations))
      continue

    for (const [name, target] of Object.entries(pins)) {
      const spec = declarations[name]
      if (typeof spec !== 'string' || !/^[\^~]?\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(spec))
        continue
      if (!options.exact && keepsNewerRelease(spec, target))
        continue

      const next = `${/^[\^~]/.test(spec) ? spec[0] : ''}${target}`
      if (next === spec)
        continue

      changes.push({ name, from: spec, to: next, ...(field === 'overrides' || field === 'resolutions' ? { field } : {}) })
      declarations[name] = next
    }
  }

  return changes
}

/**
 * Independently-versioned packages an app is meant to get through `stacks`.
 *
 * Every framework package asks for the same ts-cloud range, so an app that
 * declares nothing gets the one copy its Stacks release was built with. A
 * second declaration in the app only holds deploys back: the override wins
 * over the framework's range, and an old exact pin installs a second copy.
 */
export const SUPPLIED_BY_STACKS = ['@stacksjs/ts-cloud'] as const

/**
 * Packages released with a supplied one, at the same version. ts-cloud asks for
 * its own exact copy of these, so an override left behind gives it an older one.
 */
const RELEASED_WITH: Record<(typeof SUPPLIED_BY_STACKS)[number], readonly string[]> = {
  '@stacksjs/ts-cloud': ['@ts-cloud/core', '@ts-cloud/aws-types'],
}

export interface SuppliedChange { name: string, from: string, to: string, field?: 'overrides' | 'resolutions', removed: true }

/**
 * Drop the app's own declaration of a package its Stacks release supplies.
 *
 * Only a plain version at or below the release's own is redundant. A newer one
 * was chosen ahead of the framework, and a link, alias, tag or nested rule was
 * chosen deliberately, so all of those stay. Returns what was dropped, and the
 * newer declarations that were kept.
 */
export function dropSuppliedPins(pkg: PkgJson, metaDeps: Record<string, string>): { changes: SuppliedChange[], kept: Array<{ name: string, spec: string }> } {
  const changes: SuppliedChange[] = []
  const kept: Array<{ name: string, spec: string }> = []
  const plain = /^[\^~]?\d+\.\d+\.\d+(?:-[\w.-]+)?$/
  const forced = ['overrides', 'resolutions'] as const
  const targets = SUPPLIED_BY_STACKS.flatMap(name => [
    { name, supplied: metaDeps[name], fields: ['dependencies', 'devDependencies', ...forced] as const },
    // The app may import a part itself, so only what forces its version goes.
    ...RELEASED_WITH[name].map(part => ({ name: part, supplied: metaDeps[name], fields: forced })),
  ])

  for (const { name, supplied, fields } of targets) {
    if (!supplied || !plain.test(supplied))
      continue

    for (const field of fields) {
      const declarations = pkg[field]
      if (!declarations || typeof declarations !== 'object' || Array.isArray(declarations))
        continue

      const spec = declarations[name]
      if (typeof spec !== 'string' || !plain.test(spec))
        continue

      if (Bun.semver.order(baseVersion(spec), baseVersion(supplied)) > 0) {
        kept.push({ name, spec })
        continue
      }

      changes.push({ name, from: spec, to: `from stacks (${supplied})`, ...(field === 'overrides' || field === 'resolutions' ? { field } : {}), removed: true })
      delete declarations[name]
      if (Object.keys(declarations).length === 0)
        delete pkg[field]
    }
  }

  return { changes, kept }
}

/** Craft's packages: the SDK and its per-platform builders, released together. */
export function isCraftPackage(name: string): boolean {
  return name === 'craft-native' || /^@craft-native\/[a-z0-9][\w.-]*$/.test(name)
}

/**
 * The Craft release the framework needs, from its published actions manifest:
 * `craft-native: ">=0.0.443"` gives `0.0.443`. Only a plain `>=` floor counts.
 */
export function craftFloor(manifest: { peerDependencies?: Record<string, string>, dependencies?: Record<string, string> }): string | undefined {
  const range = manifest.peerDependencies?.['craft-native'] ?? manifest.dependencies?.['craft-native']
  return range?.match(/^>=\s*(\d+\.\d+\.\d+)$/)?.[1]
}

/** Every Craft package the app declares directly or in a flat installer rule. */
export function declaredCraftPackages(pkg: PkgJson): string[] {
  const names = new Set<string>()

  for (const field of ['dependencies', 'devDependencies', 'overrides', 'resolutions'] as const) {
    const declarations = pkg[field]
    if (declarations && typeof declarations === 'object' && !Array.isArray(declarations))
      Object.keys(declarations).filter(isCraftPackage).forEach(name => names.add(name))
  }

  return [...names].sort()
}

/**
 * The Craft pins to raise an app to: the framework's floor for each Craft
 * package the app declares, when that package publishes the floor version.
 * The platform builders share Craft's version, but one that never published
 * it is left alone rather than pinned to a version that cannot install.
 */
export async function resolveCraftPins(pkg: PkgJson, floor: string | undefined, read?: typeof fetch): Promise<Record<string, string>> {
  return resolveCraftVersions(pkg, floor, frameworkPackageMetadata(read))
}

async function resolveCraftVersions(pkg: PkgJson, floor: string | undefined, metadata: PackageMetadata): Promise<Record<string, string>> {
  const pins: Record<string, string> = {}
  if (!floor) return pins

  for (const name of declaredCraftPackages(pkg)) {
    const manifest = await metadata.manifest(name, floor)
    if (manifest?.name === name && manifest.version === floor) pins[name] = floor
    else console.warn(`  ${name}@${floor} is not published; leaving ${name} as declared.`)
  }

  return pins
}

/**
 * Raise Craft declarations below the framework's floor, keeping each spec's
 * operator (`0.0.435` → `0.0.443`, `^0.0.435` → `^0.0.443`, `>=0.0.424` →
 * `>=0.0.443`), in dependencies and in flat overrides/resolutions alike: an
 * override left at the old Craft would win over the raised dependency. Never
 * lowers a declaration and never adds one.
 */
export function applyCraftFloor(pkg: PkgJson, pins: Record<string, string>): Array<{ name: string, from: string, to: string, field?: 'overrides' | 'resolutions' }> {
  const changes: Array<{ name: string, from: string, to: string, field?: 'overrides' | 'resolutions' }> = []

  for (const field of ['dependencies', 'devDependencies', 'overrides', 'resolutions'] as const) {
    const declarations = pkg[field]
    if (!declarations || typeof declarations !== 'object' || Array.isArray(declarations))
      continue

    for (const [name, floor] of Object.entries(pins)) {
      const spec = declarations[name]
      const match = typeof spec === 'string' ? /^(\^|~|>=\s*)?(\d+\.\d+\.\d+(?:-[\w.-]+)?)$/.exec(spec) : null
      if (!match || Bun.semver.order(match[2]!, floor) >= 0)
        continue

      const next = `${(match[1] ?? '').replace(/\s+/, '')}${floor}`
      changes.push({ name, from: spec as string, to: next, ...(field === 'overrides' || field === 'resolutions' ? { field } : {}) })
      declarations[name] = next
    }
  }

  return changes
}

/** The `lockfileVersion` of the app's bun.lock, or null without one. */
export function lockfileVersion(projectRoot: string): number | null {
  const path = join(projectRoot, 'bun.lock')
  if (!existsSync(path)) return null

  const match = /"lockfileVersion"\s*:\s*(\d+)/.exec(readFileSync(path, 'utf8'))
  return match ? Number(match[1]) : null
}

/**
 * Re-resolve exact pins the upgrade raised without rebuilding bun.lock.
 *
 * Deleting lock entries and installing makes Bun 1.4 write the whole lockfile
 * again in its newer format (lockfileVersion 2), which an app still on v1 and
 * its CI's Bun may not want; HQ hand-edited entries back after that. `bun add
 * --exact --lockfile-only` resolves just the named packages and keeps the
 * existing format. Ranged declarations are left to the framework install.
 */
export function lockfileOnlyAddCommands(pkg: PkgJson, names: Iterable<string>): string[] {
  const wanted = new Set(names)
  const commands: string[] = []

  for (const [field, flag] of [['dependencies', ''], ['devDependencies', ' --dev']] as const) {
    const specs = Object.entries(pkg[field] ?? {})
      .filter(([name, spec]) => wanted.has(name) && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(spec) && /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/.test(name))
      .map(([name, spec]) => `${name}@${spec}`)
    if (specs.length) commands.push(`bun add --exact --lockfile-only${flag} ${specs.join(' ')}`)
  }

  return commands
}

export interface PackageInstallPlan {
  /** True when `stacks` or its lockstep cohort needs a full framework update. */
  frameworkNeedsUpdate: boolean
  /** Exact lockfile-only add commands run before the install step. */
  lockfileCommands: string[]
  /** Install command that materializes the updated packages. */
  installCommand: string
}

/**
 * Choose the narrowest install sequence for the manifest changes.
 *
 * When `stacks@target` and its lockstep `@stacksjs/*` cohort are already
 * installed and locked at `target` and only non-lockstep direct runtime/Craft
 * packages changed (e.g. an STX patch on the same stable framework release,
 * stacksjs/stacks#3538), avoid running `bun update stacks@<target>`, which
 * re-resolves the whole framework graph and can discard valid lock entries.
 * Instead update only the targeted entries and materialize with
 * `bun install --frozen-lockfile` (for exact pins) or targeted `bun update`
 * (for ranged specs).
 */
export function planPackageInstall(
  projectRoot: string,
  pkg: PkgJson,
  target: string,
  changes: Array<{ name: string, from: string, to: string, field?: 'overrides' | 'resolutions', removed?: boolean }>,
  lockstep: Set<string>,
  installedPins: Record<string, string>,
  options: { force?: boolean, restarted?: boolean, manifestChangesCount?: number, projectManifestChangesCount?: number } = {},
): PackageInstallPlan {
  const frameworkCohortNeedsInstall = needsFrameworkInstall(projectRoot, target)
  const frameworkNeedsUpdate = frameworkCohortNeedsInstall
    || changes.some(change => lockstep.has(change.name) || Boolean(change.field) || Boolean(change.removed))
    || (options.manifestChangesCount ?? 0) > 0
    || (options.projectManifestChangesCount ?? 0) > 0
    || Boolean(options.force && !options.restarted)

  const lockBefore = lockfileVersion(projectRoot)

  if (frameworkNeedsUpdate) {
    const lockfileCommands = lockBefore !== null
      ? lockfileOnlyAddCommands(pkg, changes.filter(change => !change.field && !lockstep.has(change.name)).map(change => change.name))
      : []
    return {
      frameworkNeedsUpdate: true,
      lockfileCommands,
      installCommand: frameworkPackageUpdateCommand(target, options.force),
    }
  }

  const targetedNames = new Set<string>(
    changes.filter(change => !change.field && !lockstep.has(change.name)).map(change => change.name),
  )

  for (const [name, version] of Object.entries(installedPins)) {
    if (!targetedNames.has(name) && needsFrameworkInstall(projectRoot, target, { [name]: version }))
      targetedNames.add(name)
  }

  if (targetedNames.size === 0)
    return { frameworkNeedsUpdate: false, lockfileCommands: [], installCommand: '' }

  if (lockBefore === null)
    return { frameworkNeedsUpdate: false, lockfileCommands: [], installCommand: 'bun install' }

  const lockfileCommands = lockfileOnlyAddCommands(pkg, targetedNames)
  const declared = { ...pkg.devDependencies, ...pkg.dependencies }
  const exactPattern = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/
  const safeName = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/
  const rangedSpecs = [...targetedNames]
    .filter(name => safeName.test(name) && typeof declared[name] === 'string' && !exactPattern.test(declared[name]!))
    .map(name => `${name}@${baseVersion(declared[name]!)}`)

  return {
    frameworkNeedsUpdate: false,
    lockfileCommands,
    installCommand: rangedSpecs.length > 0 ? `bun update ${rangedSpecs.join(' ')}` : 'bun install --frozen-lockfile',
  }
}

/** Strip a range operator (`^`, `~`, `>=`, …) so a declared range compares to a bare version. */
export function baseVersion(range: string): string {
  return range.replace(/^[\^~>=<\s]+/, '').trim()
}

/**
 * Whether rewriting a declaration from `from` to `to` lowers the version it
 * names. Only plain versions under an optional range operator are compared, so
 * a `workspace:` reference, a link or a tag is never called a downgrade.
 */
export function isDowngrade(from: string, to: string): boolean {
  const before = baseVersion(from)
  const after = baseVersion(to)
  const plain = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/
  return plain.test(before) && plain.test(after) && Bun.semver.order(after, before) < 0
}

/**
 * The packages `buddy upgrade` may move to the framework `target`: the `stacks`
 * meta itself, plus every `@stacksjs/*` dependency the meta declares AT that
 * target version. Independently-versioned `@stacksjs/*` packages — the ones the
 * meta pins on their own line (tlsx, ts-cloud, …) — and non-`@stacksjs/*` tooling
 * (e.g. `better-dx`) are excluded, so they are never force-bumped to a framework
 * version they don't publish (stacksjs/stacks#2078).
 */
export function lockstepPackages(metaDeps: Record<string, string>, target: string): Set<string> {
  const lockstep = new Set<string>(['stacks'])

  for (const [name, range] of Object.entries(metaDeps)) {
    if (name.startsWith('@stacksjs/') && baseVersion(range) === target)
      lockstep.add(name)
  }

  return lockstep
}

/**
 * Bump the lockstep packages in the app's package.json to `target`, preserving
 * each spec's existing range prefix (`^`, `~`, or exact pin). Anything not in
 * `lockstep` — including independently-versioned `@stacksjs/*` packages — is left
 * untouched. Returns the set of applied changes.
 */
export function applyBumps(pkg: PkgJson, target: string, lockstep: Set<string>): Array<{ name: string, from: string, to: string, field?: 'overrides' | 'resolutions' }> {
  const changes: Array<{ name: string, from: string, to: string, field?: 'overrides' | 'resolutions' }> = []

  for (const field of ['dependencies', 'devDependencies'] as const) {
    const deps = pkg[field]
    if (!deps)
      continue

    for (const [name, spec] of Object.entries(deps)) {
      if (!lockstep.has(name))
        continue

      // Preserve the range operator the app already uses; default to caret.
      const prefix = /^[\^~]/.test(spec) ? spec[0] : (/^\d/.test(spec) ? '' : '^')
      const next = `${prefix}${target}`

      if (spec !== next) {
        changes.push({ name, from: spec, to: next })
        deps[name] = next
      }
    }
  }

  // Root installer rules win over the direct declaration. Leaving a stale
  // pin here installs the old runtime even after the requested release was
  // written above. Only plain lockstep version rules follow the upgrade;
  // scoped/nested rules and explicit links/aliases/references stay app-owned.
  for (const field of ['overrides', 'resolutions'] as const) {
    const rules = pkg[field]
    if (!rules || typeof rules !== 'object' || Array.isArray(rules))
      continue

    for (const [name, spec] of Object.entries(rules)) {
      if (!lockstep.has(name) || typeof spec !== 'string' || !/^[\^~]?\d/.test(spec))
        continue

      const next = resolveManifestSpec(name, spec, target)
      if (!next)
        continue

      changes.push({ name, from: spec, to: next, field })
      rules[name] = next
    }
  }

  return changes
}

/**
 * Upgrade a node_modules app to a published framework version. Called by the
 * framework upgrade script when no vendored `storage/framework/core` exists.
 * Handles resolution, package.json rewrite, reinstall and target-owned migration.
 * Returns after success so a native action sequence can continue its next stage.
 */
export async function upgradeStacksPackages(projectRoot: string, options: PackageUpgradeOptions): Promise<void> {
  const pkgPath = join(projectRoot, 'package.json')

  if (!existsSync(pkgPath)) {
    console.error('No package.json found - nothing to upgrade.')
    process.exit(1)
  }

  if (options.from)
    return upgradeFromLocalSource(projectRoot, { ...options, from: options.from })

  if (readLocalSourceRecord(projectRoot)) {
    // A registry upgrade starts from the registry: put back what `--from` replaced.
    if (options.dryRun)
      return previewRegistryReturn(projectRoot)

    try {
      await returnToRegistryPackages(projectRoot)
    }
    catch (error) {
      console.error(`\n✗ ${(error as Error).message}\n`)
      process.exit(1)
    }
  }

  const raw = readFileSync(pkgPath, 'utf-8')
  const pkg = JSON.parse(raw) as PkgJson
  const current = pkg.dependencies?.stacks ?? pkg.devDependencies?.stacks

  if (!hasStacksDependency(pkg))
    return updateStandalonePackage(projectRoot, options)

  const metadata = bunPackageMetadata(projectRoot)
  const { version: target, metaDeps, runtimePins, craftFloor: floor } = await resolveTarget(options, metadata).catch((err: Error) => {
    console.error(`✗ ${err.message}`)
    process.exit(1)
  })
  const craftPins = await resolveCraftVersions(pkg, floor, metadata)

  console.log(`\n  Upgrading the Stacks framework${options.canary ? ' (canary)' : ''} → ${target}`)
  if (current)
    console.log(`  current \`stacks\` constraint: ${current}\n`)

  const lockstep = lockstepPackages(metaDeps, target)
  const supplied = dropSuppliedPins(pkg, metaDeps)
  const changes = [
    ...applyBumps(pkg, target, lockstep),
    ...supplied.changes,
    ...applyRuntimePins(pkg, runtimePins, { exact: options.allowDowngrade }),
    ...applyCraftFloor(pkg, craftPins),
  ]
  // What the install must leave in node_modules: each runtime and Craft
  // package at the version the manifest now declares (a newer patch the app
  // kept, or the release's own pin).
  const installedPins = declaredPins(pkg, [...Object.keys(runtimePins), ...Object.keys(craftPins)])
  // Dependency declarations bootstrap installation. Normal runs leave script
  // and workspace migrations to the installed target, which may be newer than
  // this CLI. A preview or manifest-only run cannot load an uninstalled target.
  const projectManifestChanges = [
    // Before the install, always: with the stale workspace still listed the
    // install below cannot run at all.
    ...dropMissingFrameworkWorkspaces(projectRoot, pkg),
    ...(options.restarted || options.dryRun || options.noPostinstall
      ? migratePackageProjectManifest(pkg)
      : []),
  ]

  // The root manifest is not the whole story. An app that keeps parts of the
  // framework in its own tree has manifests under storage/framework that
  // declare their own @stacksjs/* dependencies, and an upgrade that ignores
  // them leaves the app describing two framework versions at once — or, once
  // a vendored core is removed, unable to install at all. Previewed here and
  // written below, so a refused downgrade leaves every manifest as it was.
  // The same lockstep knowledge the root manifest gets, so vendored manifests
  // cannot be bumped to a version their package never published.
  const manifestContext = { lockstep, metaDeps }
  const manifestChanges = reconcileVendoredManifests(projectRoot, target, { dryRun: true, context: manifestContext })

  // A downgrade is reported apart from the upgrades: printed as one list of
  // arrows, six of them going backwards read exactly like thirty-four going
  // forwards, and that is how an app lost fifteen STX releases (#3011).
  const backwards = (change: { from: string, to: string }): boolean => isDowngrade(change.from, change.to)
  const forwards = changes.filter(change => !backwards(change))
  const downgrades = [
    ...changes.filter(backwards).map(change => ({ ...change, label: change.field ? `${change.name} (${change.field})` : change.name, where: '' })),
    ...manifestChanges.filter(backwards).map(change => ({ ...change, label: change.name, where: `   ${change.file}` })),
  ]

  if (forwards.length > 0) {
    console.log('  The following dependencies will be updated:')
    const reported = forwards.map(change => ({ ...change, label: change.field ? `${change.name} (${change.field})` : change.name }))
    const width = Math.max(...reported.map(c => c.label.length))
    for (const c of reported)
      console.log(`    ${c.label.padEnd(width)}  ${c.from}  →  ${c.to}`)
    console.log('')
  }

  const vendoredForwards = manifestChanges.filter(change => !backwards(change))

  if (vendoredForwards.length > 0) {
    console.log(`  Vendored manifests under storage/framework (${vendoredForwards.length}):`)
    const width = Math.max(...vendoredForwards.map(c => c.name.length))
    for (const c of vendoredForwards)
      console.log(`    ${c.name.padEnd(width)}  ${c.from}  →  ${c.to}   ${c.file}`)
    console.log('')
  }

  if (downgrades.length > 0) {
    // Named, so it reads as the framework pulling the app back rather than
    // the app moving forward: the app's own declaration lost to the release.
    const verb = options.allowDowngrade ? 'will be downgraded' : 'would be downgraded'
    console.log(`  The following dependencies ${verb}, because stacks@${target} declares older versions than this app does:`)
    const width = Math.max(...downgrades.map(c => c.label.length))
    for (const c of downgrades)
      console.log(`    ${c.label.padEnd(width)}  ${c.from}  →  ${c.to}   (downgrade)${c.where}`)
    console.log('')

    if (!options.allowDowngrade) {
      const advice = options.version
        ? [`  --version ${target} asks for an older release than this app declares. Re-run with --allow-downgrade to confirm it.\n`]
        : [
            `  Wait for a framework release that declares these versions or newer, or re-run with --allow-downgrade to accept them.`,
            `  Checking for one: \`npm view stacks versions\`, then \`buddy upgrade --version <version> --dry-run\`.\n`,
          ]

      if (options.dryRun) {
        console.log(`  A real run refuses this upgrade unless --allow-downgrade is passed.`)
        console.log(advice.join('\n'))
      }
      else {
        console.error(`✗ Refusing to downgrade ${downgrades.length} ${downgrades.length === 1 ? 'dependency' : 'dependencies'}. Nothing was written or installed.`)
        console.error(advice.join('\n'))
        process.exit(1)
      }
    }
  }

  for (const { name, spec } of supplied.kept)
    console.log(`  Kept your ${name} ${spec}: it is newer than the one stacks@${target} supplies.\n`)

  if (projectManifestChanges.length > 0)
    console.log(`  Project manifest migrations: ${projectManifestChanges.length}\n`)

  if (options.dryRun) {
    // Manifest rewrites are the small half of an upgrade. The large half is the
    // scaffold under storage/framework/defaults, and a preview that reports
    // only the former reads as "this upgrade touches four files" when it is
    // about to rewrite hundreds. The comparison is against the version
    // installed right now, because the target is not on disk yet.
    const pending = measureDefaultsDrift(projectRoot)

    if (pending && pending.length > 0) {
      const installed = installedDefaultsVersion(projectRoot)
      console.log(`  Managed project files, against the installed @stacksjs/defaults${installed ? ` (${installed})` : ''}:`)
      console.log(`    ${summarizeStructureChanges(pending)}   in storage/framework/defaults and project support files\n`)
    }

    reportRouteActions(projectRoot, true)

    console.log('  --dry-run: no files were written and nothing was installed.\n')
    return
  }

  // Bun's lockfile-only and install commands can fail after modifying the
  // manifest, lockfiles, or sync marker. Keep a byte-for-byte recovery point
  // until dependency resolution and installation have succeeded.
  const originalInputs = options.noPostinstall ? [] : [
    ...new Set([
      pkgPath,
      ...manifestChanges.map(change => join(projectRoot, change.file)),
      join(projectRoot, 'bun.lock'),
      join(projectRoot, 'bun.lockb'),
      join(projectRoot, 'storage/framework/defaults', DEFAULTS_SYNC_MARKER),
    ]),
  ].map(path => ({ path, contents: existsSync(path) ? readFileSync(path) : null }))

  function failInstall(message: string): never {
    const failedRestores: string[] = []

    for (const { path, contents } of originalInputs) {
      try {
        if (contents === null) rmSync(path, { force: true })
        else if (!existsSync(path) || !readFileSync(path).equals(contents)) writeFileSync(path, contents)
      }
      catch { failedRestores.push(relative(projectRoot, path)) }
    }

    const recovery = failedRestores.length
      ? `Could not restore: ${failedRestores.join(', ')}. Restore these files before reinstalling.`
      : 'Restored the package manifests and Bun lockfiles.'
    console.error(`\n✗ ${message} ${recovery} Run \`bun install --frozen-lockfile\` to reconcile installed packages, then retry the upgrade after resolving the install error.\n`)
    process.exit(1)
  }

  if (manifestChanges.length > 0) reconcileVendoredManifests(projectRoot, target, { context: manifestContext })

  if (changes.length > 0 || projectManifestChanges.length > 0) {
    // Preserve trailing newline convention of the original file.
    const trailing = raw.endsWith('\n') ? '\n' : ''
    writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}${trailing}`)
    console.log('✔ Updated package.json')
  }

  if (options.noPostinstall) {
    console.log('  --no-postinstall: skipping install. Run this to pull the new versions:')
    console.log(`    ${frameworkPackageUpdateCommand(target)}\n`)
    return
  }

  // The manifest is written before installation. If that install is
  // interrupted (or a just-published dependency has not propagated yet), the
  // next run sees the target constraint and used to skip `bun update`, leaving
  // package.json at the new version while bun.lock + node_modules stayed old.
  // Check the lockfile and installed core/frontend cohort as well as the meta
  // version, so the same command repairs even a partially completed install.
  const dependenciesNeedInstall = needsFrameworkInstall(projectRoot, target, installedPins)

  if (changes.length > 0 || manifestChanges.length > 0 || projectManifestChanges.length > 0 || dependenciesNeedInstall || (options.force && !options.restarted)) {
    const installPlan = planPackageInstall(projectRoot, pkg, target, changes, lockstep, installedPins, {
      force: options.force,
      restarted: options.restarted,
      manifestChangesCount: manifestChanges.length,
      projectManifestChangesCount: projectManifestChanges.length,
    })

    if (installPlan.lockfileCommands.length > 0 || installPlan.installCommand) {
      console.log('  Installing…\n')
      const lockBefore = lockfileVersion(projectRoot)

      for (const command of installPlan.lockfileCommands) {
        const added = await runCommand(command, { cwd: projectRoot })
        if (added.isErr) failInstall(`\`${command}\` failed.`)
      }

      if (installPlan.installCommand) {
        const result = await runCommand(installPlan.installCommand, { cwd: projectRoot })
        if (result.isErr) failInstall('The install step failed.')
      }

      const lockAfter = lockfileVersion(projectRoot)
      if (lockBefore !== null && lockAfter !== null && lockAfter !== lockBefore)
        console.warn(`  bun.lock moved from lockfileVersion ${lockBefore} to ${lockAfter}. If CI or the server runs an older Bun, restore it (\`git checkout bun.lock\`) and re-resolve only the changed packages with \`bun add --exact --lockfile-only <package>@<version>\`.`)
    }
  }

  const installed = installedStacksVersion(projectRoot)

  if (installed !== target) {
    console.error(`\n✗ Requested stacks@${target}, but the installed package reports ${installed ?? 'no readable version'}. The installed files are retained for diagnosis; managed defaults were not synchronized.\n`)
    process.exit(1)
  }

  // Installation can replace the package that this process already imported.
  // The installed target owns its scaffold migrations, not the bootstrap CLI
  // or a pre-install module cache. Restart once before interpreting those files.
  if (!options.restarted) {
    const forwarded = { ...options }
    delete forwarded.restarted
    delete forwarded.changedBeforeRestart
    const changed = changes.length > 0 || manifestChanges.length > 0 || projectManifestChanges.length > 0 || dependenciesNeedInstall
    const args = [...buddyOptionArgs({ ...forwarded, version: target }), '--__restarted', ...(changed ? ['--__upgrade-changed'] : [])]
    await continueWithInstalledActions(projectRoot, target, args)
    return
  }

  // Verify and reconcile dependencies BEFORE syncing defaults or writing the
  // defaults sync marker, so a failed dependency resolution never leaves a
  // partially synced defaults tree or a modified sync marker behind (#3538).
  await refreshPantryWorkspaceMetadata(projectRoot, Boolean(options.changedBeforeRestart || changes.length || manifestChanges.length || projectManifestChanges.length))
  const rejoined = await installOneRuntime(projectRoot)
  if (rejoined.length > 0)
    console.log(`  One STX runtime: ${rejoined.join(', ')} had resolved to more than one version and now resolve to one.\n`)
  if (needsFrameworkInstall(projectRoot, target, installedPins))
    throw new Error(`The dependency refresh did not preserve stacks@${target} and its published cohort. Re-run buddy upgrade before committing the lockfiles.`)

  const didChange = await syncInstalledProject(projectRoot, {
    frameworkMoved: changes.length > 0 || dependenciesNeedInstall || Boolean(options.changedBeforeRestart),
    manifestsChanged: manifestChanges.length > 0 || projectManifestChanges.length > 0,
    force: options.force,
  })

  if (!didChange && !options.force)
    console.log('\n✔ Already up to date - dependencies and managed project files match the target.\n')
  else
    console.log(`\n✔ Upgraded to stacks@${target}. Review the changelog: https://github.com/stacksjs/stacks/releases/tag/v${target}\n`)
  return
}

/**
 * `--from <checkout>` in a package-based app: install the checkout's own build
 * of the framework packages, then let that build finish the project sync, as a
 * registry upgrade lets the installed release (stacksjs/stacks#3539).
 */
async function upgradeFromLocalSource(projectRoot: string, options: PackageUpgradeOptions & { from: string }): Promise<void> {
  if (options.restarted) {
    const record = readLocalSourceRecord(projectRoot)
    const installed = installedStacksVersion(projectRoot)

    if (!record || installed !== record.version) {
      console.error(`\n✗ The local Stacks source is not what is installed (stacks ${installed ?? 'missing'}). Run \`buddy upgrade --from ${options.from}\` again.\n`)
      process.exit(1)
    }

    await syncInstalledProject(projectRoot, { frameworkMoved: true, manifestsChanged: Boolean(options.changedBeforeRestart), force: options.force })
    console.log(`\n✔ Running stacks ${record.version} from ${record.checkout} at ${record.revision.slice(0, 12)}. \`buddy upgrade\` returns to the published packages.\n`)
    return
  }

  let source: LocalSource

  try {
    source = resolveLocalSource(options.from, projectRoot)
  }
  catch (error) {
    console.error(`\n✗ ${(error as Error).message}\n`)
    process.exit(1)
  }

  if (options.dryRun)
    return previewLocalSourceUpgrade(projectRoot, source)

  console.log(`\n  Upgrading the Stacks framework from the local checkout ${source.checkout}`)

  try {
    await applyLocalSourceUpgrade(projectRoot, source)
  }
  catch (error) {
    console.error(`\n✗ ${(error as Error).message}\n`)
    process.exit(1)
  }

  if (options.noPostinstall) {
    console.log('  --no-postinstall: the project files the installed defaults own were not synchronized.\n')
    return
  }

  await continueWithInstalledActions(projectRoot, source.version, [...buddyOptionArgs({ from: source.checkout, force: options.force }), '--__restarted', '--__upgrade-changed'])
}

/**
 * Once the framework packages are installed: sync the project files the
 * installed defaults own, migrate configuration, regenerate the barrels and
 * table types, and refresh the AI files. Returns whether anything changed.
 */
async function syncInstalledProject(projectRoot: string, state: { frameworkMoved: boolean, manifestsChanged: boolean, force?: boolean }): Promise<boolean> {
  const defaultsPackageRoot = join(projectRoot, 'node_modules/@stacksjs/defaults')
  const structureChanges = existsSync(join(defaultsPackageRoot, 'package.json'))
    ? syncPackageProjectFiles(projectRoot, defaultsPackageRoot)
    : []
  const tsconfigChanges = [...migratePackageProjectTsconfig(projectRoot), ...migrateAppPathAliases(projectRoot), ...migrateAppGatesUser(projectRoot), ...migrateBuddyBotConfig(projectRoot)]

  const prunedRoutes = reportRouteActions(projectRoot, false)

  if (structureChanges.length > 0 || tsconfigChanges.length > 0) {
    const added = structureChanges.filter(change => change.action === 'add').length
    const updated = structureChanges.filter(change => change.action === 'update').length + tsconfigChanges.length
    const removed = structureChanges.filter(change => change.action === 'remove').length
    console.log(`  Project structure: +${added} ~${updated} -${removed}`)
  }

  // The auto-import barrels name files by path, and which tree they point at
  // (the vendored storage/framework/defaults or the installed package) is
  // decided by whether the vendored copy matches the installed version. Any
  // barrel written before the sync above - including the one this very
  // command's boot wrote, when `bun update` had already moved the package
  // ahead of the vendored tree - points at the wrong one. Regenerated in a
  // child process because this one may still hold the pre-install
  // @stacksjs/server and its memoised staleness verdict.
  if (structureChanges.length > 0)
    await regenerateAutoImports(projectRoot)

  // The generated table types cover the framework's default models too, so a
  // new framework version can change them without the app touching a model.
  // Rewritten whenever the framework moved, in a child process for the same
  // reason as the auto-imports: this one may still hold the pre-install ORM.
  if (state.frameworkMoved || structureChanges.length > 0 || state.force)
    await regenerateDatabaseTypes(projectRoot)

  try {
    await runPostSyncAiRefresh({
      cli: process.platform === 'win32' ? [process.execPath, join(projectRoot, 'storage/framework/core/buddy/src/cli.ts')] : ['./buddy'],
      projectRoot,
      spawn: spawnOptions => Bun.spawn(spawnOptions),
    })
  }
  catch (err) {
    console.error(`\n✗ ${(err as Error).message}\n`)
    process.exit(1)
  }


  return state.frameworkMoved
    || state.manifestsChanged
    || structureChanges.length > 0
    || tsconfigChanges.length > 0
    || prunedRoutes > 0
}

/**
 * Hand the rest of the upgrade to the `@stacksjs/actions` that was just
 * installed: it owns the target's scaffold migrations, not this process.
 */
async function continueWithInstalledActions(projectRoot: string, target: string, args: string[]): Promise<void> {
  // Discovery belongs in the fresh process too: Bun can retain a host
  // NODE_PATH resolution made before the target package was installed.
  const entrypoint = `
const { readFileSync, realpathSync } = await import('node:fs')
const { dirname, isAbsolute, join, relative, sep } = await import('node:path')
const target = ${JSON.stringify(target)}
try {
  const base = join(process.cwd(), 'node_modules/stacks')
  const manifestPath = Bun.resolveSync('@stacksjs/actions/package.json', base)
  const root = realpathSync(dirname(manifestPath))
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (manifest.name !== '@stacksjs/actions' || manifest.version !== target)
    throw new Error('Requested stacks@' + target + ', but the installed @stacksjs/actions reports ' + String(manifest.version) + ' at ' + manifestPath + '.')
  let entry
  try { entry = realpathSync(Bun.resolveSync('@stacksjs/actions/upgrade/framework', base)) }
  catch { throw new Error('The installed @stacksjs/actions@' + target + ' has no framework upgrade entry.') }
  const path = relative(root, entry)
  if (isAbsolute(path) || path.split(sep)[0] === '..')
    throw new Error('The installed @stacksjs/actions@' + target + ' upgrade entry escapes its package.')
  console.log('  Continuing with the installed upgrade actions at ' + target + '.\\n')
  process.argv = [process.argv[0], entry, ...${JSON.stringify(args)}]
  await import(entry)
}
catch (error) {
  console.error('\\n✗ ' + (error instanceof Error ? error.message : String(error)) + ' The installed files are retained; target migrations were not completed.\\n')
  process.exit(1)
}
`

  try {
    const child = Bun.spawn({
      cmd: ['bun', '-e', entrypoint],
      cwd: projectRoot,
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
    })
    const code = await child.exited
    if (code !== 0)
      process.exit(code)
    return
  }
  catch (error) {
    console.error(`\n✗ ${error instanceof Error ? error.message : String(error)} The installed files are retained; target migrations were not completed.\n`)
    process.exit(1)
  }
}

/**
 * Retire scaffold routes whose action the framework removed, and report every
 * other route that names a missing action. See `./route-actions`.
 *
 * Returns how many lines were (or would be) removed. Runs after the defaults
 * sync, so an action that merely moved into the new defaults resolves.
 */
function reportRouteActions(projectRoot: string, dryRun: boolean): number {
  const pruned = pruneRetiredScaffoldRoutes(projectRoot, { dryRun })
  for (const route of pruned)
    console.log(`  ${dryRun ? 'Would remove' : 'Removed'} ${route.file}:${route.line}, the scaffold route to ${route.action}: removed in ${route.removedIn}, ${route.reason}`)

  const dangling = findDanglingRouteActions(projectRoot)

  if (dangling.length > 0) {
    console.warn(`\n  ${dangling.length} route${dangling.length === 1 ? '' : 's'} name${dangling.length === 1 ? 's' : ''} an action this version does not ship. Point ${dangling.length === 1 ? 'it' : 'them'} at an action that exists, or delete ${dangling.length === 1 ? 'it' : 'them'}:`)
    for (const line of describeDanglingRouteActions(dangling).split('\n'))
      console.warn(`    ${line}`)
    console.warn('')
  }

  return pruned.length
}

/**
 * Rewrite storage/framework/auto-imports against the tree as it now stands.
 *
 * Not fatal: the dev server and every buddy boot regenerate stale barrels on
 * their own, so a failure here costs a slower next start, not a broken app.
 */
async function regenerateAutoImports(projectRoot: string): Promise<void> {
  const proc = Bun.spawn({
    cmd: [process.execPath, '-e', 'await (await import(\'@stacksjs/server\')).generateAutoImportFiles()'],
    cwd: projectRoot,
    stdout: 'ignore',
    stderr: 'pipe',
  })

  // Drain stderr concurrently with proc.exited to prevent pipe-buffer deadlock.
  const [exitCode, stderrRaw] = await Promise.all([
    proc.exited,
    new Response(proc.stderr).text(),
  ])

  if (exitCode !== 0) {
    const stderr = stderrRaw.trim()
    console.warn(`  auto-imports were not regenerated (non-fatal): ${stderr.split('\n').pop() || `exit ${exitCode}`}`)
    return
  }

  console.log('  Regenerated auto-imports')
}

/**
 * Rewrite `database/types.d.ts` against the upgraded models. Not fatal: the
 * app still runs, and `buddy generate:db-types` repairs it by hand.
 */
async function regenerateDatabaseTypes(projectRoot: string): Promise<void> {
  const buddy = join(projectRoot, 'buddy')
  if (!existsSync(buddy))
    return

  try {
    const refreshed = await runPostSyncDatabaseTypesRefresh({
      cmd: [buddy, 'generate:db-types'],
      projectRoot,
      spawn: spawnOptions => Bun.spawn(spawnOptions),
      exists: existsSync,
    })
    if (refreshed)
      console.log('  Regenerated database/types.d.ts')
  }
  catch (err) {
    console.warn(`  database/types.d.ts was not regenerated (non-fatal): ${(err as Error).message} Run \`./buddy generate:db-types\`.`)
  }
}

/** One manifest the reconcile rewrote, for reporting. */
export interface ManifestChange {
  /** Path relative to the project root. */
  file: string
  name: string
  from: string
  to: string
}

/** What the framework knows about the target release, for spec decisions. */
export interface ManifestSpecContext {
  /** Packages the framework publishes at `target` (see `lockstepPackages`). */
  lockstep: Set<string>
  /** The `stacks` meta's declared ranges, which carry the correct version for
   * independently-versioned packages (`@stacksjs/tlsx`, `@stacksjs/ts-cloud`). */
  metaDeps: Record<string, string>
}

/**
 * Decide the spec a vendored manifest's framework dependency should carry.
 *
 * Returns null when it is already correct, or when the dependency is not one
 * the framework versions in lockstep.
 *
 * `workspace:*` is the case that matters. An app that vendored
 * `storage/framework/core` had every `@stacksjs/*` package present locally, so
 * the manifests under `storage/framework/**` pointed at them by workspace
 * reference. Delete that directory to move onto published packages and those
 * references resolve to nothing: `bun install` fails outright with
 * "@stacksjs/utils@workspace:* failed to resolve", and the app cannot install
 * at all until every one of them is rewritten by hand.
 *
 * Not every `@stacksjs/*` package rides the framework version, though, and the
 * doc above used to describe a guard the code did not have: without `context`
 * this rewrote `@stacksjs/bun-router: ^0.0.20` to `^0.72.4`, a version that
 * package has never published, so the "upgrade" left the app unable to install
 * - the same trap #2078 fixed for the root manifest. Pass `context` and an
 * independently-versioned package takes the meta's declared range instead, or
 * is reported rather than guessed at.
 *
 * And a `workspace:` reference is only rewritten when it has nothing to
 * resolve to. Where the named package is still a member of the app's
 * workspace, the reference is correct as written - the workspace decides that
 * member's version - and rewriting it to a published range stops the local
 * member satisfying it. That is what `buddy upgrade` did to every vendored
 * manifest, 33 declarations in one app, so the command that delivers the
 * framework's types was also the one that broke the workspace
 * (stacksjs/stacks#2880). Pass `members` (see `workspaceMembers`) to say
 * which packages are present; without it every workspace reference is treated
 * as dangling, which is the un-vendoring case above.
 */
export function resolveManifestSpec(
  name: string,
  spec: string,
  target: string,
  context?: ManifestSpecContext,
  members?: ReadonlySet<string>,
): string | null {
  if (name !== 'stacks' && !name.startsWith('@stacksjs/'))
    return null

  // Set deliberately, by `buddy new`, and still resolvable: the same reason a
  // `file:` link is left alone below.
  if (spec.startsWith('workspace:') && members?.has(name))
    return null

  // Independently-versioned: the meta's own range is the only trustworthy
  // answer, and where it says nothing, saying nothing back beats a guess.
  if (context && !context.lockstep.has(name)) {
    const declared = context.metaDeps[name]
    if (!declared)
      return null

    return baseVersion(declared) === baseVersion(spec) ? null : declared
  }

  if (spec.startsWith('workspace:'))
    return `^${target}`

  // A pinned or ranged version that is already on target needs nothing.
  if (baseVersion(spec) === target)
    return null

  // Leave anything exotic (a git url, a file: link, a tag) alone: it was set
  // deliberately and guessing at it would be worse than leaving it.
  if (!/^[\^~]?\d/.test(spec))
    return null

  const prefix = /^[\^~]/.test(spec) ? spec[0] : ''
  return `${prefix}${target}`
}

/**
 * The package names the project's workspace resolves locally.
 *
 * Read from the root manifest's `workspaces` (the array form, or the
 * `{ packages }` object form), expanding each pattern to the `package.json`
 * files it matches, the way the installer does. A `!pattern` excludes. A
 * project with no workspaces has no members, so every `workspace:` reference
 * in it is dangling.
 */
export function workspaceMembers(projectRoot: string): Set<string> {
  const members = new Set<string>()

  let patterns: string[] = []

  try {
    const root = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf-8')) as { workspaces?: string[] | { packages?: string[] } }
    const declared = Array.isArray(root.workspaces) ? root.workspaces : root.workspaces?.packages
    patterns = (declared ?? []).filter((one): one is string => typeof one === 'string')
  }
  catch {
    return members
  }

  const manifestsFor = (pattern: string): string[] => {
    const glob = new Bun.Glob(`${pattern.replace(/\/+$/, '')}/package.json`)
    return [...glob.scanSync({ cwd: projectRoot, onlyFiles: true })]
      .filter(file => !file.split('/').includes('node_modules'))
  }

  const excluded = new Set(patterns.filter(one => one.startsWith('!')).flatMap(one => manifestsFor(one.slice(1))))

  for (const pattern of patterns.filter(one => !one.startsWith('!'))) {
    for (const file of manifestsFor(pattern)) {
      if (excluded.has(file))
        continue

      try {
        const name = (JSON.parse(readFileSync(join(projectRoot, file), 'utf-8')) as { name?: unknown }).name
        if (typeof name === 'string' && name)
          members.add(name)
      }
      catch {
        // A malformed member is the app's to fix, and it cannot satisfy a
        // workspace reference either way.
      }
    }
  }

  return members
}

/**
 * Point the vendored `storage/framework/**` manifests at the target version.
 *
 * The root package.json is not the whole story for an app that keeps parts of
 * the framework in its own tree. Those manifests declare their own
 * `@stacksjs/*` dependencies, and an upgrade that ignores them leaves the app
 * describing two different framework versions at once - or, after a vendored
 * core is removed, unable to install.
 *
 * Returns what changed so the caller can report it. Writes nothing when
 * `dryRun` is set.
 */
export function reconcileVendoredManifests(
  projectRoot: string,
  target: string,
  options: { dryRun?: boolean, context?: ManifestSpecContext } = {},
): ManifestChange[] {
  const root = join(projectRoot, 'storage/framework')
  // These paths and their descendants must be app-owned directories. A link
  // can lead into node_modules or another checkout whose manifests we cannot
  // rewrite, even when its lexical path is under storage/framework.
  try {
    if (![join(projectRoot, 'storage'), root].every(dir => lstatSync(dir).isDirectory()))
      return []
  }
  catch {
    return []
  }

  const changes: ManifestChange[] = []
  const members = workspaceMembers(projectRoot)

  const walk = (dir: string): void => {
    let entries: string[]

    try {
      entries = readdirSync(dir)
    }
    catch {
      return
    }

    for (const entry of entries) {
      // The framework's runtime directory stores machine-local output, including
      // production bundles. Only the top-level runtime directory is reserved.
      if (entry === 'node_modules' || entry === 'dist' || entry === '.git' || (dir === root && entry === 'runtime'))
        continue

      const full = join(dir, entry)
      let stat

      try {
        stat = lstatSync(full)
      }
      catch {
        continue
      }

      if (stat.isSymbolicLink())
        continue

      if (stat.isDirectory()) {
        walk(full)
        continue
      }

      if (entry !== 'package.json')
        continue

      let raw: string

      try {
        raw = readFileSync(full, 'utf-8')
      }
      catch {
        continue
      }

      let pkg: PkgJson

      try {
        pkg = JSON.parse(raw) as PkgJson
      }
      catch {
        // A malformed manifest is the app's to fix; skipping beats throwing
        // in the middle of an upgrade.
        continue
      }

      let touched = false

      for (const field of ['dependencies', 'devDependencies'] as const) {
        const deps = pkg[field]
        if (!deps)
          continue

        for (const [name, spec] of Object.entries(deps)) {
          const next = resolveManifestSpec(name, spec, target, options.context, members)
          if (!next)
            continue

          changes.push({ file: relative(projectRoot, full), name, from: spec, to: next })
          deps[name] = next
          touched = true
        }
      }

      if (touched && !options.dryRun) {
        // Match the trailing newline convention of the file we read.
        const suffix = raw.endsWith('\n') ? '\n' : ''
        writeFileSync(full, `${JSON.stringify(pkg, null, 2)}${suffix}`)
      }
    }
  }

  walk(root)
  return changes
}
