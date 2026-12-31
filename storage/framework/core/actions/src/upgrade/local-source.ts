import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import process from 'node:process'
import { DEFAULTS_SYNC_MARKER } from '@stacksjs/path'

/**
 * A package-based app on a Stacks checkout's own source (stacksjs/stacks#3539).
 *
 * Such an app gets its framework from `stacks` and the `@stacksjs/*` packages
 * the umbrella pins exactly, all from the registry. `buddy upgrade --from
 * <checkout>` builds that whole closure in the checkout, packs it, and points
 * the app at the tarballs through `overrides`, so a source change is what runs
 * even when the checkout and the registry share a version number.
 *
 * Everything machine-local lives under `storage/framework/runtime/`, which apps
 * ignore: the tarballs, a byte copy of the manifests and lockfiles as they were
 * on the registry, and a record of the source. A plain `buddy upgrade` puts that
 * copy back before doing anything else, so the overrides never have to be
 * committed or edited out by hand.
 */

/** Machine-local state for a local-source app, relative to the project. */
export const LOCAL_SOURCE_DIR = 'storage/framework/runtime/local-stacks'
const RECORD_FILE = 'source.json'
const SNAPSHOT_DIR = 'registry'
const SNAPSHOT_INDEX = 'files.json'
/** What a local-source upgrade can change, restored together on failure or return. */
const SNAPSHOT_FILES = ['package.json', 'bun.lock', 'bun.lockb', 'pantry.lock', `storage/framework/defaults/${DEFAULTS_SYNC_MARKER}`]

export class LocalSourceError extends Error {}

export interface LocalSourcePackage {
  name: string
  version: string
  /** The package's directory in the checkout. */
  directory: string
  /** The script that builds it, or null when it ships its sources. */
  build: string | null
}

export interface LocalSource {
  /** The checkout's root, absolute. */
  checkout: string
  /** The checkout's `HEAD`. */
  revision: string
  /** `git status --porcelain` lines: what the tarballs carry beyond the revision. */
  changes: string[]
  /** The umbrella's version, which every lockstep package shares. */
  version: string
  /** The umbrella's closure inside the checkout, dependencies first, `stacks` last. */
  packages: LocalSourcePackage[]
}

export interface LocalSourceRecord {
  checkout: string
  revision: string
  changes: number
  version: string
  directory: string
  packages: string[]
  appliedAt: string
}

export interface CommandResult { code: number, stdout: string, stderr: string }
export type CommandRunner = (command: string[], cwd: string) => Promise<CommandResult>

export const runCaptured: CommandRunner = async (command, cwd) => {
  const child = Bun.spawn(command, { cwd, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1' } })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { code, stdout, stderr }
}

interface Manifest {
  name?: string
  version?: string
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  overrides?: Record<string, string>
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T
}

function git(args: string[], cwd: string): string | null {
  const result = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })
  return result.exitCode === 0 ? result.stdout.toString().trimEnd() : null
}

function lastLines(text: string, count = 12): string {
  return text.trim().split('\n').slice(-count).join('\n')
}

/** The tarball a package packs to: `@stacksjs/actions` 0.75.1 → `stacksjs-actions-0.75.1.tgz`. */
export function tarballName(pkg: Pick<LocalSourcePackage, 'name' | 'version'>): string {
  return `${pkg.name.replace(/^@/, '').replace('/', '-')}-${pkg.version}.tgz`
}

/**
 * Read `from` as a Stacks checkout, without writing anything. Every refusal
 * names what to do, and happens before the project or the checkout changes.
 */
export function resolveLocalSource(from: string, projectRoot: string): LocalSource {
  const checkout = resolve(projectRoot, from)
  const core = join(checkout, 'storage/framework/core')
  const umbrellaPath = join(core, 'package.json')
  if (!existsSync(umbrellaPath))
    throw new LocalSourceError(`${checkout} is not a Stacks checkout: storage/framework/core/package.json is missing. Pass the root of a clone of github.com/stacksjs/stacks to --from.`)

  const umbrella = readJson<Manifest>(umbrellaPath)
  if (umbrella.name !== 'stacks' || !umbrella.version)
    throw new LocalSourceError(`${umbrellaPath} is not the \`stacks\` package. Pass the root of a Stacks checkout to --from.`)

  const revision = git(['rev-parse', 'HEAD'], checkout)
  if (!revision)
    throw new LocalSourceError(`${checkout} is not a git checkout. The upgrade records the source revision it used; clone github.com/stacksjs/stacks instead of copying it.`)
  if (!existsSync(join(checkout, 'node_modules')))
    throw new LocalSourceError(`${checkout} has no node_modules. Run \`bun install\` there first: its packages are built in the checkout.`)

  const candidates = new Map<string, { directory: string, manifest: Manifest }>([['stacks', { directory: core, manifest: umbrella }]])

  for (const entry of readdirSync(core, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue

    const path = join(core, entry.name, 'package.json')
    if (!existsSync(path)) continue

    const manifest = readJson<Manifest>(path)
    if (manifest.name && manifest.name !== 'stacks') candidates.set(manifest.name, { directory: join(core, entry.name), manifest })
  }

  const packages: LocalSourcePackage[] = []
  const seen = new Set<string>()
  const visit = (name: string): void => {
    if (seen.has(name)) return

    seen.add(name)
    const candidate = candidates.get(name)!

    for (const dependency of Object.keys({ ...candidate.manifest.dependencies, ...candidate.manifest.optionalDependencies })) {
      if (candidates.has(dependency)) visit(dependency)
    }

    const scripts = candidate.manifest.scripts ?? {}
    packages.push({
      name,
      version: candidate.manifest.version ?? umbrella.version!,
      directory: candidate.directory,
      build: name === 'stacks' && scripts['build:exports'] ? 'build:exports' : scripts.build ? 'build' : null,
    })
  }
  visit('stacks')

  const status = git(['status', '--porcelain'], checkout) ?? ''
  return { checkout, revision, changes: status ? status.split('\n') : [], version: umbrella.version, packages }
}

export function readLocalSourceRecord(projectRoot: string): LocalSourceRecord | null {
  const path = join(projectRoot, LOCAL_SOURCE_DIR, RECORD_FILE)
  return existsSync(path) ? readJson<LocalSourceRecord>(path) : null
}

function overrideSpec(directory: string, pkg: Pick<LocalSourcePackage, 'name' | 'version'>): string {
  return `file:./${LOCAL_SOURCE_DIR}/${directory}/${tarballName(pkg)}`
}

function lockedSpecs(projectRoot: string): Record<string, string> {
  const path = join(projectRoot, 'bun.lock')
  if (!existsSync(path)) return {}

  const lock = Bun.JSONC.parse(readFileSync(path, 'utf8')) as { packages?: Record<string, unknown[]> }
  const specs: Record<string, string> = {}

  for (const [name, entry] of Object.entries(lock.packages ?? {})) {
    if (Array.isArray(entry) && typeof entry[0] === 'string') specs[name] = entry[0]
  }

  return specs
}

function short(revision: string): string {
  return revision.slice(0, 12)
}

function describeSource(source: Pick<LocalSource, 'checkout' | 'revision'> & { changes: number }): string {
  const state = source.changes ? `with ${source.changes} uncommitted change${source.changes === 1 ? '' : 's'}` : 'clean'
  return `${source.checkout} at ${short(source.revision)} (${state})`
}

/** What `--from <checkout> --dry-run` prints. Builds nothing and writes nothing. */
export function previewLocalSourceUpgrade(projectRoot: string, source: LocalSource, log: (line: string) => void = console.log): void {
  const pkg = readJson<Manifest>(join(projectRoot, 'package.json'))
  const existing = pkg.overrides ?? {}
  const replaced = source.packages.filter(item => item.name in existing)
  const kept = Object.keys(existing).filter(name => !source.packages.some(item => item.name === name))
  const locked = lockedSpecs(projectRoot)
  const moving = source.packages.filter(item => locked[item.name] && !locked[item.name]!.startsWith(`${item.name}@./`))
  const record = readLocalSourceRecord(projectRoot)

  log(`\n  Local Stacks source (dry run): ${describeSource({ ...source, changes: source.changes.length })}`)
  log(`  stacks ${source.version} and ${source.packages.length - 1} @stacksjs packages would be built in that checkout and packed into`)
  log(`    ${LOCAL_SOURCE_DIR}/${short(source.revision)}-<content hash>/`)
  log(`  package.json: ${source.packages.length} overrides point at those tarballs${kept.length ? `; your ${kept.length} other override${kept.length === 1 ? ' stays' : 's stay'}` : ''}.`)
  if (replaced.length)
    log(`    Your overrides of ${replaced.map(item => item.name).join(', ')} are set aside until you return to the registry.`)
  log(`  bun.lock: ${moving.length} entr${moving.length === 1 ? 'y moves' : 'ies move'} from the registry to the local tarballs${moving.length ? ` (${moving.slice(0, 3).map(item => locked[item.name]).join(', ')}${moving.length > 3 ? ', …' : ''})` : ''}.`)
  log(`  pantry.lock and the rest of the project stay as they are.`)
  if (record)
    log(`  This replaces the local source applied from ${describeSource(record)}.`)
  log(`  \`buddy upgrade\` returns to the published packages afterwards (add \`--version ${record?.version ?? source.version}\` to stay on that release).`)
  log(`  Nothing was built, written or installed.\n`)
}

/** What a plain `buddy upgrade --dry-run` prints for an app on local source. */
export function previewRegistryReturn(projectRoot: string, log: (line: string) => void = console.log): void {
  const record = readLocalSourceRecord(projectRoot)
  if (!record) return

  log(`\n  This app runs Stacks from ${describeSource(record)}.`)
  log(`  \`buddy upgrade\` first restores package.json, bun.lock and pantry.lock as they were on the registry`)
  log(`  and reinstalls ${record.packages.length} packages from it, then upgrades as usual.`)
  log(`  Nothing was written or installed.\n`)
}

function snapshotRoot(projectRoot: string): string {
  return join(projectRoot, LOCAL_SOURCE_DIR, SNAPSHOT_DIR)
}

/** The project's files as they are now, byte for byte, for an in-process undo. */
function captureFiles(projectRoot: string): Array<{ path: string, contents: Buffer | null }> {
  return SNAPSHOT_FILES.map((file) => {
    const path = join(projectRoot, file)
    return { path, contents: existsSync(path) ? readFileSync(path) : null }
  })
}

function restoreFiles(files: Array<{ path: string, contents: Buffer | null }>): void {
  for (const { path, contents } of files) {
    if (contents === null) rmSync(path, { force: true })
    else if (!existsSync(path) || !readFileSync(path).equals(contents)) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, contents)
    }
  }
}

/** Keep the registry state on disk: it outlives this process, and the app's return reads it. */
function writeSnapshot(projectRoot: string): void {
  const root = snapshotRoot(projectRoot)
  const present: string[] = []

  for (const file of SNAPSHOT_FILES) {
    const path = join(projectRoot, file)
    if (!existsSync(path)) continue

    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), readFileSync(path))
    present.push(file)
  }

  writeFileSync(join(root, SNAPSHOT_INDEX), `${JSON.stringify(present, null, 2)}\n`)
}

function readSnapshot(projectRoot: string): Array<{ path: string, contents: Buffer | null }> {
  const root = snapshotRoot(projectRoot)
  const index = join(root, SNAPSHOT_INDEX)
  if (!existsSync(index))
    throw new LocalSourceError(`${relative(projectRoot, index)} is missing, so the registry state cannot be restored. Restore package.json, bun.lock and pantry.lock from git, delete ${LOCAL_SOURCE_DIR}, then run \`bun install\`.`)

  const present = new Set(readJson<string[]>(index))
  return SNAPSHOT_FILES.map(file => ({ path: join(projectRoot, file), contents: present.has(file) ? readFileSync(join(root, file)) : null }))
}

/**
 * Remove installed copies so an install takes the packages its lockfile names.
 * Bun keeps a package already at the locked version, and a local build has the
 * same version as the release, so neither direction would otherwise move.
 */
function removeInstalled(projectRoot: string, names: string[]): void {
  const modules = join(projectRoot, 'node_modules')

  for (const name of names) {
    const path = join(modules, name)
    if (relative(modules, path).startsWith('..')) continue

    try {
      lstatSync(path)
      rmSync(path, { recursive: true, force: true })
    }
    catch {}
  }
}

function installedVersion(projectRoot: string, name: string): string | null {
  const path = join(projectRoot, 'node_modules', name, 'package.json')
  return existsSync(path) ? readJson<Manifest>(path).version ?? null : null
}

function writeManifest(path: string, manifest: Manifest, original: string): void {
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}${original.endsWith('\n') ? '\n' : ''}`)
}

export interface ApplyLocalSourceOptions {
  run?: CommandRunner
  log?: (line: string) => void
}

/**
 * Build and pack the checkout's closure, point the app's overrides at the
 * tarballs and install them. Nothing in the project changes until every
 * package has built and packed and the checkout's status is what it was;
 * a failed install puts the project's files and packages back.
 */
export async function applyLocalSourceUpgrade(projectRoot: string, source: LocalSource, options: ApplyLocalSourceOptions = {}): Promise<LocalSourceRecord> {
  const run = options.run ?? runCaptured
  const log = options.log ?? console.log
  const base = join(projectRoot, LOCAL_SOURCE_DIR)

  if (git(['rev-parse', '--is-inside-work-tree'], projectRoot) === 'true' && Bun.spawnSync(['git', 'check-ignore', '-q', `${LOCAL_SOURCE_DIR}/probe.tgz`], { cwd: projectRoot }).exitCode !== 0)
    throw new LocalSourceError(`${LOCAL_SOURCE_DIR}/ is not ignored by git in this project, so the local tarballs could be committed. Add \`storage/framework/runtime/\` to .gitignore and run the upgrade again.`)

  const statusBefore = git(['status', '--porcelain'], source.checkout) ?? ''
  const staging = join(base, `.staging-${process.pid}`)
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(staging, { recursive: true })

  try {
    log(`  Building ${source.packages.length} packages in ${source.checkout}…`)

    for (const pkg of source.packages) {
      if (!pkg.build) continue

      const built = await run(['bun', 'run', pkg.build], pkg.directory)
      if (built.code !== 0)
        throw new LocalSourceError(`Building ${pkg.name} in the checkout failed (\`bun run ${pkg.build}\` in ${relative(source.checkout, pkg.directory) || '.'}):\n${lastLines(built.stderr || built.stdout)}\nIf the checkout's dependencies are behind its lockfile, run \`bun install\` there. Nothing in this project changed.`)
    }

    for (const pkg of source.packages) {
      const packed = await run(['bun', 'pm', 'pack', '--ignore-scripts', '--filename', join(staging, tarballName(pkg))], pkg.directory)
      if (packed.code !== 0 || !existsSync(join(staging, tarballName(pkg))))
        throw new LocalSourceError(`Packing ${pkg.name} failed:\n${lastLines(packed.stderr || packed.stdout)}`)
    }

    const statusAfter = git(['status', '--porcelain'], source.checkout) ?? ''
    if (statusAfter !== statusBefore)
      throw new LocalSourceError(`Building changed what git sees in ${source.checkout}. Commit or ignore the build output there first:\n${statusAfter}`)
  }
  catch (error) {
    // An app not yet on local source had no local-source state before this run.
    rmSync(readLocalSourceRecord(projectRoot) ? staging : base, { recursive: true, force: true })
    throw error
  }

  const hash = createHash('sha256')
  for (const pkg of source.packages) hash.update(readFileSync(join(staging, tarballName(pkg))))
  const directory = `${short(source.revision)}-${hash.digest('hex').slice(0, 10)}`
  const artifacts = join(base, directory)
  rmSync(artifacts, { recursive: true, force: true })
  renameSync(staging, artifacts)

  // The first switch records the registry state; later ones keep that record.
  const previous = readLocalSourceRecord(projectRoot)
  if (!previous) writeSnapshot(projectRoot)
  const undo = captureFiles(projectRoot)
  const names = source.packages.map(pkg => pkg.name)

  const pkgPath = join(projectRoot, 'package.json')
  const raw = readFileSync(pkgPath, 'utf8')
  const manifest = JSON.parse(raw) as Manifest
  manifest.overrides = { ...manifest.overrides }
  for (const pkg of source.packages) manifest.overrides[pkg.name] = overrideSpec(directory, pkg)
  writeManifest(pkgPath, manifest, raw)

  const fail = async (message: string): Promise<never> => {
    restoreFiles(undo)
    removeInstalled(projectRoot, names)
    const reinstall = existsSync(join(projectRoot, 'bun.lock')) ? await run(['bun', 'install', '--frozen-lockfile'], projectRoot) : { code: 0, stdout: '', stderr: '' }
    if (!previous) rmSync(base, { recursive: true, force: true })
    else rmSync(artifacts, { recursive: true, force: true })
    const recovery = reinstall.code === 0
      ? 'Restored package.json, the lockfiles and the installed packages.'
      : `Restored package.json and the lockfiles, but reinstalling failed:\n${lastLines(reinstall.stderr || reinstall.stdout)}\nRun \`bun install --frozen-lockfile\`.`
    throw new LocalSourceError(`${message}\n${recovery}`)
  }

  log(`  Installing the local packages…`)
  removeInstalled(projectRoot, names)
  const installed = await run(['bun', 'install'], projectRoot)
  if (installed.code !== 0)
    return fail(`Installing the local packages failed:\n${lastLines(installed.stderr || installed.stdout)}`)

  const locked = lockedSpecs(projectRoot)
  const wrong = source.packages.filter(pkg => installedVersion(projectRoot, pkg.name) !== pkg.version
    || (pkg.name in locked && !locked[pkg.name]!.includes(`${LOCAL_SOURCE_DIR}/${directory}/`)))
  if (wrong.length)
    return fail(`After installing, ${wrong.map(pkg => pkg.name).join(', ')} did not resolve to the local tarballs.`)

  const record: LocalSourceRecord = {
    checkout: source.checkout,
    revision: source.revision,
    changes: source.changes.length,
    version: source.version,
    directory,
    packages: names,
    appliedAt: new Date().toISOString(),
  }
  writeFileSync(join(base, RECORD_FILE), `${JSON.stringify(record, null, 2)}\n`)

  for (const entry of readdirSync(base)) {
    if (entry !== directory && entry !== SNAPSHOT_DIR && entry !== RECORD_FILE)
      rmSync(join(base, entry), { recursive: true, force: true })
  }

  log(`  ✔ stacks ${source.version} now runs from ${describeSource(record)}.`)
  log(`    The overrides in package.json point at gitignored tarballs: do not commit package.json or bun.lock while they are there.`)
  log(`    \`buddy upgrade\` returns to the published packages (add \`--version ${previous?.version ?? source.version}\` to stay on that release).`)
  return record
}

/**
 * Put back the registry state recorded by the first `--from`: the manifests and
 * lockfiles byte for byte, and the published packages in node_modules.
 * Returns false when the app is not on local source.
 */
export async function returnToRegistryPackages(projectRoot: string, options: ApplyLocalSourceOptions = {}): Promise<boolean> {
  const record = readLocalSourceRecord(projectRoot)
  if (!record) return false

  const run = options.run ?? runCaptured
  const log = options.log ?? console.log
  const snapshot = readSnapshot(projectRoot)

  log(`\n  Returning from the local Stacks source (${describeSource(record)}) to the published packages…`)
  restoreFiles(snapshot)
  removeInstalled(projectRoot, record.packages)

  if (existsSync(join(projectRoot, 'bun.lock'))) {
    const reinstall = await run(['bun', 'install', '--frozen-lockfile'], projectRoot)
    if (reinstall.code !== 0)
      throw new LocalSourceError(`Restored package.json and the lockfiles, but reinstalling the published packages failed:\n${lastLines(reinstall.stderr || reinstall.stdout)}\nRun \`bun install --frozen-lockfile\`; ${LOCAL_SOURCE_DIR} is kept until it succeeds.`)
  }

  const missing = record.packages.filter(name => name in lockedSpecs(projectRoot) && !installedVersion(projectRoot, name))
  if (missing.length)
    throw new LocalSourceError(`Restored the lockfiles, but ${missing.join(', ')} did not reinstall. Run \`bun install --frozen-lockfile\`; ${LOCAL_SOURCE_DIR} is kept until it succeeds.`)

  rmSync(join(projectRoot, LOCAL_SOURCE_DIR), { recursive: true, force: true })
  log(`  ✔ Back on the published packages (stacks ${installedVersion(projectRoot, 'stacks') ?? 'not installed'}).\n`)
  return true
}
