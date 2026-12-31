#!/usr/bin/env bun
import { execSync, log, parseOptions } from '@stacksjs/cli'
import { path as p } from '@stacksjs/path'
import { isValidVersion, versionBump } from '@stacksjs/bumpx'
import { describeGitHubRelease, publishVersionRelease } from './github-release'
import { pantryLockViolations } from './pantry-lock'
import { resolvePantryToolchain } from './pantry-toolchain'
import { assertNothingElseStaged, rememberFiles } from './release-files'
import { assertReleaseAvailable, readReleaseRefs, releasePushTarget } from './release-push-target'
import { chooseReleaseVersion, resolveReleaseVersion } from './release-version'
import { planNativeLibraryRelease } from './library/release-plan'
import { generateChangelog } from '@stacksjs/logsmith'
import { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { loadChangelogConfig } from './changelog-config'

const options = parseOptions() as { dryRun?: boolean, bump?: string, preid?: string, verbose?: boolean, skipGithubRelease?: boolean } | undefined

// The release has its own checks, which ran before this. The git hooks are for
// commits made by hand, and one stopping here would leave the bump half done.
process.env.SKIP_BUN_GIT_HOOKS = '1'

const rawBump = options?.bump?.toString()
const isDryRun = options?.dryRun === true
const isVerbose = (options as { verbose?: boolean })?.verbose === true

// ── Framework-monorepo vs consumer-app release ──────────────────────────────
// `buddy release` serves two very different jobs:
//   • In the stacks framework repo it bumps every publishable core package and
//     re-pins the `stacks` meta, then tags the framework.
//   • In a consumer app it bumps that app's OWN root package.json and tags it.
// The distinguishing signal is the *root* package name — only the framework
// repo's root is `stacks`. Keying on that (rather than the presence of
// `storage/framework/core`) keeps this correct for a consumer app whether it
// vendors the framework under `storage/framework` or pulls it from
// `node_modules` — a vendored framework copy is never what a consumer releases.
async function readPackage(file: string): Promise<{ name?: string, version?: string } | undefined> {
  if (!existsSync(file))
    return undefined

  return await Bun.file(file).json() as { name?: string, version?: string }
}

const rootManifest = p.projectPath('package.json')
const rootPkg = await readPackage(rootManifest)
const isFrameworkRelease = rootPkg?.name === 'stacks' && existsSync(p.frameworkPath('core/package.json'))

// The cwd bumpx runs in, and the manifest we read the resulting version from.
const bumpCwd = isFrameworkRelease ? p.frameworkPath('core') : p.projectPath()
const primaryManifest = isFrameworkRelease ? p.frameworkPath('core/package.json') : rootManifest

const currentVersion = (await readPackage(primaryManifest))?.version
const resolvedBumpArg = rawBump
  ? resolveReleaseVersion(currentVersion, rawBump, options?.preid)
  : await chooseReleaseVersion(currentVersion, { subject: isFrameworkRelease ? 'framework' : 'app', preid: options?.preid })

/**
 * Run git, and fail loudly when git fails.
 *
 * `execSync` does not read the child's exit code unless asked, so this used to
 * treat a rejected push exactly like a successful one. The commit, tag and both
 * pushes at the end of this file all run through here, which meant a release
 * could be rejected at every single step and still print "Successfully
 * released" with nothing published and a bogus local tag left behind.
 *
 * Callers that legitimately expect failure (the `git describe` probe for the
 * latest tag, which fails on a repo with no tags) pass `throwOnError: false`.
 */
async function git(args: string[], cwd = p.projectPath(), options: { throwOnError?: boolean } = {}): Promise<string> {
  return await execSync(['git', ...args], {
    cwd,
    stdin: 'inherit',
    stderr: 'pipe',
    throwOnError: options.throwOnError ?? true,
  })
}

const libraryPlan = isFrameworkRelease ? undefined : await planNativeLibraryRelease({ cwd: p.projectPath(), bump: resolvedBumpArg, preid: options?.preid })
const pushTarget = isDryRun ? undefined : releasePushTarget(p.projectPath(), isFrameworkRelease ? 'main' : libraryPlan?.sourceCi.branch)

if (pushTarget) {
  assertReleaseAvailable(p.projectPath(), pushTarget, resolvedBumpArg)
  assertNothingElseStaged(p.projectPath(), isFrameworkRelease)
}

const startingRef = pushTarget ? { branch: (await git(['symbolic-ref', 'HEAD'])).trim(), commit: (await git(['rev-parse', 'HEAD'])).trim() } : undefined

/**
 * Whether a .gitignore rule covers this path.
 *
 * `git check-ignore` exits 1 for a path that is NOT ignored, which is the
 * answer rather than a failure, so this deliberately does not throw on a
 * non-zero exit: it reads the output instead, which names the path only when
 * something ignores it.
 */
async function isGitIgnored(file: string): Promise<boolean> {
  const output = await git(['check-ignore', '--', file], p.projectPath(), { throwOnError: false })
  return output.trim().length > 0
}

async function readVersion(file: string): Promise<string> {
  const pkg = await readPackage(file)

  if (!pkg?.version || !isValidVersion(pkg.version))
    throw new Error(`Invalid version in ${file}: ${pkg?.version ?? '<missing>'}`)

  return pkg.version
}

function lockfileVersion(contents: string): number | null {
  const match = contents.match(/"lockfileVersion"\s*:\s*(\d+)/)
  return match ? Number(match[1]) : null
}

// Only the framework release fans the bump out across the publishable core
// packages; a consumer app just bumps its own root manifest.
async function packageFilesFor(pattern: string, cwd: string): Promise<string[]> {
  const glob = new Bun.Glob(pattern)
  const files: string[] = []

  for await (const file of glob.scan({ cwd, absolute: true, onlyFiles: true })) {
    if (file.includes('/node_modules/') || file.includes('/dist/') || file.includes('/pantry/'))
      continue

    files.push(`./${relative(bumpCwd, file)}`)
  }

  return files
}

async function existingPackageFiles(files: string[]): Promise<string[]> {
  const existing: string[] = []

  for (const file of files) {
    const absolutePath = join(bumpCwd, file)
    if (await Bun.file(absolutePath).exists())
      existing.push(file)
  }

  return existing
}

async function frameworkBumpFiles(): Promise<string[]> {
  // Build an explicit file list instead of passing globs through to bumpx. The
  // release workflow previously treated a few glob targets as literal paths,
  // leaving publishable core packages at the previous version.
  return Array.from(new Set([
    ...(await packageFilesFor('package.json', bumpCwd)),
    ...(await packageFilesFor('*/package.json', bumpCwd)),
    ...(await packageFilesFor('*/*/package.json', bumpCwd)),
    ...(await existingPackageFiles([
      '../package.json',
      '../defaults/ide/vscode/package.json',
      '../api/package.json',
      '../cloud/package.json',
      '../docs/package.json',
      '../orm/package.json',
      '../server/package.json',
    ])),
    ...(await packageFilesFor('../libs/**/package.json', bumpCwd)),
  ]))
}

const bumpFiles = isFrameworkRelease ? await frameworkBumpFiles() : ['./package.json']

// Settle which Pantry regenerates pantry.lock before any manifest moves, and
// refuse one the workspace does not declare (see pantry-toolchain.ts). Same
// check release.ts runs first; repeated here so a standalone bump is covered.
const pantryToolchain = !isDryRun && existsSync(p.projectPath('pantry.lock'))
  ? resolvePantryToolchain({ cwd: p.projectPath() })
  : undefined
if (pantryToolchain && !pantryToolchain.ok)
  throw new Error(pantryToolchain.message)

log.debug(`Release mode: ${isFrameworkRelease ? 'framework monorepo' : 'consumer app'} (${rootPkg?.name ?? 'unknown'})`)
log.debug(`Bumping ${bumpFiles.length} package manifest(s) in ${bumpCwd}`)

// Everything below rewrites these until the release is committed. A release that
// stops on the way puts all of them back: only the lockfiles used to be, so the
// manifests kept the version of a release that never happened and the next
// attempt bumped from there.
const restoreReleaseFiles = rememberFiles(isDryRun
  ? []
  : [...bumpFiles.map(file => join(bumpCwd, file)), rootManifest, ...['CHANGELOG.md', 'bun.lock', 'pantry.lock'].map(file => p.projectPath(file))])

async function preparing<T>(work: () => T | Promise<T>): Promise<T> {
  try {
    return await work()
  }
  catch (error) {
    restoreReleaseFiles()
    throw error
  }
}

// Drive bumpx through its SDK instead of spawning `bunx bumpx`. Git is handled
// below (custom commit message + changelog staged first), so bumpx only rewrites
// the version in each manifest: `commit/tag/push` off, `recursive` off (the file
// list is explicit), `changelog` off (logsmith owns that). Passing `release`
// non-interactively implies `yes`; the release resolves the version before writes.
await preparing(() => versionBump({
  release: resolvedBumpArg,
  preid: options?.preid,
  files: bumpFiles,
  cwd: bumpCwd,
  recursive: false,
  commit: false,
  tag: false,
  push: false,
  changelog: false,
  // Library-entry generation can stage generated manifests before this step.
  // The release action handles its own Git checks, staging and commit below.
  noGitCheck: true,
  dryRun: isDryRun,
  yes: true,
  verbose: isVerbose,
}))

// On a dry run bumpx doesn't write the manifest, so trust the resolved arg for
// the next version; otherwise read it back from the freshly bumped manifest.
const nextVersion = isDryRun ? resolvedBumpArg : await preparing(() => readVersion(primaryManifest))

if (nextVersion !== resolvedBumpArg) {
  restoreReleaseFiles()
  throw new Error(`Expected the prepared release version ${resolvedBumpArg}, found ${nextVersion}`)
}

// Generate the changelog through logsmith's SDK (was a `buddy changelog` shell
// call into changelogen). `from` is the latest tag so only this release's
// commits are captured; on a dry run we render to the console instead of writing.
const latestTag = (await git(['describe', '--abbrev=0', '--tags'], p.projectPath(), { throwOnError: false }).catch(() => '')).trim()

async function writeChangelog(): Promise<void> {
  const config = await loadChangelogConfig(p.projectPath(), {
    from: latestTag || undefined,
    to: 'HEAD',
    output: isDryRun ? false : 'CHANGELOG.md',
    theme: 'github',
    verbose: isVerbose,
  })

  const result = await generateChangelog(config)

  if (isDryRun) {
    log.info(result.content)
    return
  }

  // logsmith headers the new section off the `from…to` range as
  // `compare/<prev>…HEAD` — it can't know the tag, which doesn't exist yet. Stamp
  // the release version into the committed changelog so the file is
  // self-describing: the tag we're about to push makes `compare/<prev>…v<X>`
  // resolvable, and CI can extract THIS release's notes by tag straight from the
  // committed file — no regeneration needed downstream.
  const changelogPath = p.projectPath('CHANGELOG.md')
  if (!existsSync(changelogPath))
    return

  let content = readFileSync(changelogPath, 'utf-8')
  const versionSeen = new RegExp(`\\bv?${nextVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`)

  if (/\/compare\/[^)\s]+\.\.\.HEAD\)/.test(content)) {
    // Subsequent release: point the compare link at the new tag.
    content = content.replace(/(\/compare\/[^)\s]+\.\.\.)HEAD(\))/, `$1v${nextVersion}$2`)
  }
  else if (!versionSeen.test(content.split('\n').slice(0, 4).join('\n'))) {
    // First release (no previous tag ⇒ no compare link): give the top section a
    // version heading, inserted after an optional leading `# Changelog` title.
    content = content.replace(/^(#\s.*\n+)?/, match => `${match ?? ''}## v${nextVersion}\n\n`)
  }

  writeFileSync(changelogPath, content)
}

await preparing(writeChangelog)

// Pin every core package's lockstep dependencies to the freshly bumped
// version. bumpx only rewrites each manifest's `version`, leaving `@stacksjs/*`
// ranges frozen at whatever floor they were last written with (e.g.
// `^0.70.53`). That floor lets a consumer's stale lockfile keep old framework
// versions forever — `stacks@X` would happily resolve `@stacksjs/*` to a much
// older release. Use an exact version so neither an older release nor a newer
// package still undergoing publication can enter this framework's dependency
// set. A plain `bun install` then upgrades the whole framework together.
//
// This covers every core manifest, not just the `stacks` meta. A floor left in
// `@stacksjs/buddy` is the same bug one level down: buddy@0.70.234 asking for
// `@stacksjs/actions: ^0.70.180` lets a resolver nest a much older actions
// under it, and buddy's commands then fail to import symbols its own release
// added — the CLI drops the whole command group with nothing but "command not
// found" to go on.
//
// Only true lockstep packages are pinned: a sibling dir under core/ that
// publishes under that name and that bumpx just moved to nextVersion.
// Independently-versioned scoped deps (tlsx, dnsx, gitit, clapp, …) and
// `workspace:*` links are left alone.
if (!isDryRun && isFrameworkRelease)
  await preparing(() => pinLockstepDeps(nextVersion))

async function refreshPantryLock(): Promise<void> {
  const lockPath = p.projectPath('pantry.lock')
  if (!existsSync(lockPath))
    return

  const previousLock = readFileSync(lockPath)

  try {
    await execSync([pantryToolchain?.ok ? pantryToolchain.bin : 'pantry', 'install', '--ignore-scripts', '--quiet'], {
      cwd: p.projectPath(),
      stdin: 'inherit',
      throwOnError: true,
      // Pantry adds the services the project's `.env` names (DB_CONNECTION=
      // postgres -> postgresql.org) and records them in pantry.lock. That is
      // the releasing machine's local database, not the workspace's: v0.75.335
      // was cut on a Postgres checkout, its lock gained postgresql.org and
      // two libraries CI does not install, and the release never published
      // (pantry-pm/pantry#253). The lock describes declared dependencies only.
      env: { PANTRY_ENV_DEPS: '0' },
    })
    if (!existsSync(lockPath))
      throw new Error('Pantry completed without writing pantry.lock')
  }
  catch (error) {
    writeFileSync(lockPath, previousLock)
    throw new Error(
      'Release aborted: Pantry could not refresh pantry.lock without lifecycle scripts. The previous lockfile was restored.',
      { cause: error },
    )
  }

  // Historical cross-platform installer defects made successful regeneration
  // insufficient evidence of a valid workspace lock (stacksjs/stacks#2843).
  // An install that succeeds is therefore not evidence that it produced a
  // lockfile this workspace can use: the same `craft-native` record was walked
  // back below its declared range by five consecutive releases, each of them
  // silently re-breaking `compile` on main hours after the fix landed.
  //
  // Check it here, where the previous lockfile is still in hand, rather than
  // leaving CI to report it on a commit nobody will connect to the release.
  // The freshly regenerated Bun lock records the current workspace declarations.
  // A stale Pantry lock can satisfy all its own old ranges after a release bump.
  const declarations = existsSync(bunLockPath)
    ? (Bun.JSONC.parse(readFileSync(bunLockPath, 'utf8')) as { workspaces?: Record<string, Record<string, unknown>> }).workspaces
    : undefined
  const violations = pantryLockViolations(readFileSync(lockPath, 'utf8'), previousLock.toString('utf8'), declarations)

  if (violations.length > 0) {
    writeFileSync(lockPath, previousLock)
    throw new Error(
      'Release aborted: refreshing pantry.lock produced a lockfile that does not describe this workspace, '
      + 'so the previous one has been restored.\n'
      + violations.map(violation => `  - ${violation}`).join('\n')
      + '\n\nThis is platform divergence in `pantry install`, not something the version bump did. '
      + 'Regenerate pantry.lock on the platform CI validates against, commit that on its own, then re-run the release.',
    )
  }
}

// Capture the committed lockfiles BEFORE anything in this release can rewrite
// them. They are the baseline for both the restore paths and the format check
// below, and a baseline read too late is not a baseline at all.
//
// `refreshPantryLock()` runs `pantry install`, which reaches for Bun and
// rewrites bun.lock once `pinLockstepDeps` has changed the manifests. Reading
// the bun.lock baseline after that compared an already-rewritten file against
// itself: on a machine whose Bun predates the committed format, `expected` and
// `produced` were both the downgraded version, so the guard below passed on
// exactly the lockfile it exists to reject. v0.74.33 committed a v1 lockfile
// into a repository that requires v2, and CI failed on the release commit.
const bunLockPath = p.projectPath('bun.lock')
const committedBunLock = existsSync(bunLockPath) ? readFileSync(bunLockPath) : null

// The package-version fan-out above changes hundreds of workspace manifests.
// Keep the root Bun lockfile synchronized in the same release commit; otherwise
// every post-release CI job using `bun install --frozen-lockfile` fails before
// lint, typecheck, or tests can run.
//
// Only the framework release needs this. An application's bump changes its own
// `version` and nothing else: its bun.lock names no workspace manifests that
// moved, so rebuilding it from scratch buys nothing and costs a lot. Deleting
// the lock makes Bun resolve every caret range to whatever is newest today, so
// a patch release of a site quietly upgraded its reverse proxy, its tooling and
// its type packages, and on Bun 1.4 it also rewrote the file in lockfile
// format 2, which the format check below then (rightly) refused, blocking the
// release over a change nobody asked for.
if (!isDryRun && isFrameworkRelease && committedBunLock) {
  const lockPath = bunLockPath

  // Bun updates package resolutions in place, but it does not rewrite stale
  // workspace manifest snapshots after the release changes lockstep ranges.
  // Regenerate the canonical lockfile so frozen installs see the same workspace
  // state as the manifests. Restore the previous lock if resolution fails.
  unlinkSync(lockPath)

  try {
    await execSync(['bun', 'install', '--lockfile-only'], {
      cwd: p.projectPath(),
      stdin: 'inherit',
    })
  }
  catch (error) {
    restoreReleaseFiles()
    throw error
  }

  /*
   * A lockfile that was not written back is not a lockfile to read.
   *
   * `bun install --lockfile-only` exits zero when it cannot resolve - which is
   * what happens the moment this bump raises an external range to a version its
   * own repository has not published yet - and simply writes nothing. The read
   * below then threw ENOENT *outside* the restore above, so the release aborted
   * having deleted the repository's lockfile and put nothing in its place.
   *
   * Restore first, then say which it was.
   */
  if (!existsSync(lockPath)) {
    restoreReleaseFiles()
    throw new Error(
      'Release aborted: `bun install --lockfile-only` wrote no lockfile, so the previous one has been restored. '
      + 'This usually means a dependency range this bump just raised names a version that is not published yet - '
      + 'release that package first, then re-run.',
    )
  }
}

// pantry.lock is refreshed AFTER bun.lock is regenerated, never before.
//
// Regenerating bun.lock from scratch resolves every caret range to the newest
// published version, and `pantry install` deliberately follows bun.lock's pin
// for any range it satisfies (stacksjs/stacks#2848), so pantry/ and
// node_modules/ hold one tree. Refreshed first, pantry.lock kept the versions
// the OLD bun.lock pinned; bun.lock then moved to whatever had been published
// since. v0.75.90 committed pantry.lock on stx 0.2.395 next to bun.lock on
// 0.2.396, and CI's `pantry install` followed bun.lock, rewrote pantry.lock and
// failed the lockfile check on the release commit and every push after it.
if (!isDryRun) {
  try {
    await refreshPantryLock()
  }
  catch (error) {
    restoreReleaseFiles()
    throw error
  }
}

// The format check reads bun.lock as committed, after every step above that
// could rewrite it - the Pantry refresh included, since it runs Bun.
if (!isDryRun && committedBunLock) {
  const lockPath = bunLockPath
  const previousLock = committedBunLock

  // A release must preserve the canonical lockfile format already committed by
  // the repository. Derive it from that file instead of duplicating the Bun to
  // lockfile-version mapping here: Pantry and engines.bun own the toolchain, and
  // .github/scripts/check-lockfile-version.ts verifies the checked-in format.
  // A different local Bun would otherwise write a lockfile CI cannot consume.
  const expectedLockfileVersion = lockfileVersion(previousLock.toString('utf8'))
  const regeneratedLock = readFileSync(lockPath, 'utf8')
  const producedVersion = lockfileVersion(regeneratedLock)

  if (expectedLockfileVersion == null || producedVersion !== expectedLockfileVersion) {
    restoreReleaseFiles()

    // Say which side is behind. The mismatch has two opposite causes and only
    // one of them is the operator's Bun:
    //
    //   • produced < committed — this machine's Bun is older than the one that
    //     wrote the lockfile in the repository. Running the release would
    //     downgrade a format the rest of the team and CI already use.
    //   • produced > committed — the Bun the repository DECLARES writes a newer
    //     format than the lockfile that is checked in, so the committed file is
    //     the stale one. Telling the operator to re-run under the declared
    //     toolchain is exactly what they just did, and the release aborts again
    //     on every attempt until someone regenerates the lockfile on purpose.
    // `expectedLockfileVersion` is null when the committed lockfile carries no
    // parseable version - one of the two ways into this branch. There is no
    // "newer than" to compare against then, so fall through to the remedy that
    // does not claim one.
    const remedy = producedVersion != null && expectedLockfileVersion != null && producedVersion > expectedLockfileVersion
      ? 'the committed lockfile predates the Bun this repository declares. Regenerate it once with that toolchain '
        + '(`bun install --lockfile-only`) and commit the result as its own change, then re-run the release.'
      : "this machine's Bun is older than the one that wrote the committed lockfile. Re-run the release with the "
        + "repository's declared Bun toolchain through `pantry install`."

    throw new Error(
      `Release aborted: regenerating bun.lock produced lockfileVersion ${producedVersion ?? 'unknown'}, `
      + `but the committed one is v${expectedLockfileVersion ?? 'unknown'} — ${remedy}`,
    )
  }
}

/**
 * Index the core packages by the name they publish under.
 *
 * Keyed by name rather than directory: a directory under core/ does not have
 * to publish under its own name. `core/desktop` is `@stacksjs/desktop-build`,
 * while `@stacksjs/desktop` is the separately-released stx desktop API frozen
 * at whatever it last shipped. Matching on the directory pinned that external
 * package to a framework version that would never exist, `bun install
 * --lockfile-only` then failed to resolve it, and the release threw before it
 * could commit or tag — which is why v0.70.233 is a bump commit with no tag.
 */
function lockstepPackages(version: string): Set<string> {
  const names = new Set<string>()

  for (const entry of readdirSync(p.frameworkPath('core'), { withFileTypes: true })) {
    if (!entry.isDirectory())
      continue

    const manifest = p.frameworkPath(`core/${entry.name}/package.json`)
    if (!existsSync(manifest))
      continue

    const pkg = JSON.parse(readFileSync(manifest, 'utf-8')) as { name?: string, version?: string }

    // Only packages the bump just moved to this version are lockstep; an
    // independently-versioned scoped dep vendored under core/ will not match.
    if (pkg.name?.startsWith('@stacksjs/') && pkg.version === version)
      names.add(pkg.name)
  }

  return names
}

function pinLockstepDeps(version: string): void {
  const lockstep = lockstepPackages(version)
  const next = version

  const manifests = [
    p.frameworkPath('core/package.json'),
    ...readdirSync(p.frameworkPath('core'), { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => p.frameworkPath(`core/${entry.name}/package.json`))
      .filter(path => existsSync(path)),
  ]

  let pinned = 0

  for (const manifestPath of manifests) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }

    let changed = false

    for (const field of ['dependencies', 'devDependencies'] as const) {
      const deps = manifest[field]
      if (!deps)
        continue

      for (const name of Object.keys(deps)) {
        // `workspace:*` already resolves to the sibling and is rewritten to a
        // concrete version at publish time; overwriting it would break the
        // local link for no gain.
        if (!lockstep.has(name) || deps[name]!.startsWith('workspace:') || deps[name] === next)
          continue

        deps[name] = next
        changed = true
        pinned++
      }
    }

    if (changed)
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  }

  if (pinned > 0)
    log.debug(`Pinned ${pinned} lockstep core dep(s) to ${version}`)
}

/**
 * Stage only what a release owns: the manifests the bump rewrote, the
 * changelog it generated, and the lockfile it refreshed.
 *
 * This used to be `git add --all`, which quietly made every release a commit of
 * whatever happened to be in the tree. A release is usually cut with something
 * else half-finished next to it — another branch's worth of edits, a colleague's
 * session, a scratch script — and all of it went out under `chore: release vX`,
 * tagged, pushed, and built by CI. For a repo that publishes to app stores off
 * that tag, that is unreviewed work shipping to users.
 *
 * Whatever is left dirty is reported rather than swept, so the release stays
 * the release and the rest stays yours.
 */
async function stageReleaseArtifacts(): Promise<void> {
  // Staged by pathspec rather than by parsing `git status`: porcelain quotes
  // any path containing a space or a non-ASCII byte, and feeding that back to
  // `git add` stages a filename with literal quotes in it. Let git do the
  // matching. Unmodified matches are a no-op, but a pathspec matching nothing
  // at all is fatal, so every optional one is guarded.
  //
  // The vendored core manifests belong to a framework release only. A consumer
  // app either has no `storage/framework` at all or has one with no manifests
  // in it, and the unguarded glob made `git add` exit 128 — aborting *every*
  // consumer release right here, after the bump had already rewritten
  // package.json, CHANGELOG.md and bun.lock. A repository-wide
  // `**/package.json` is not the alternative: it also matches package-manager
  // scratch directories (an interrupted `node_modules.partial` install, say),
  // which would smuggle generated dependency manifests into the tag.
  const pathspecs = isFrameworkRelease
    ? [':(glob)storage/framework/**/package.json', 'package.json']
    : ['package.json']

  for (const file of ['CHANGELOG.md', 'bun.lock', 'pantry.lock']) {
    if (!existsSync(p.projectPath(file)))
      continue

    // On disk is not the same as ours to commit. An app that provisions its
    // system dependencies per machine gitignores `pantry.lock` and keeps it
    // untracked — and `git add` on an ignored path is fatal, not a no-op. So
    // the existence check alone aborted the release right here, *after* the
    // bump had rewritten package.json and CHANGELOG.md and regenerated the
    // lockfile, leaving the operator to finish the commit, tag and push by
    // hand for a release that had otherwise entirely succeeded.
    if (await isGitIgnored(file))
      continue

    pathspecs.push(file)
  }

  await git(['add', '--', ...pathspecs])

  // Report, don't sweep. Anything still dirty is someone's work in progress,
  // and it is better for them to see it named than to find it in a release.
  const leftover = (await git(['status', '--porcelain']))
    .split('\n')
    .map(line => line.trimEnd())
    .filter(line => line && !line.startsWith('A ') && !line.startsWith('M '))

  if (leftover.length) {
    log.warn(
      `Kept ${leftover.length} change(s) out of the release commit:\n  ${leftover.slice(0, 20).join('\n  ')}`
      + `${leftover.length > 20 ? `\n  … and ${leftover.length - 20} more` : ''}`,
    )
  }
}

if (pushTarget && startingRef) {
  if ((await git(['symbolic-ref', 'HEAD'])).trim() !== startingRef.branch || (await git(['rev-parse', 'HEAD'])).trim() !== startingRef.commit)
    throw new Error('The release checkout changed during preparation. Review the prepared files before retrying.')

  assertReleaseAvailable(p.projectPath(), pushTarget, nextVersion)

  try {
    await stageReleaseArtifacts()
    await git(['commit', '-m', `chore: release v${nextVersion}`])
  }
  catch (error) {
    // Nothing was committed: unstage what the release staged, then put it back.
    await git(['reset', '--quiet'], p.projectPath(), { throwOnError: false })
    restoreReleaseFiles()
    throw error
  }

  const commit = (await git(['rev-parse', 'HEAD'])).trim()
  const tag = `v${nextVersion}`
  let tagged = false

  try {
    await git(['tag', tag, commit])
    tagged = true
    await git(['push', '--atomic', '--', pushTarget.remote, `${commit}:${pushTarget.ref}`, `${commit}:refs/tags/${tag}`])
  }
  catch (cause) {
    // A disconnected client might have lost the acknowledgement after Git
    // accepted the atomic push. Leave the published commit in place if so.
    let remote: ReturnType<typeof readReleaseRefs> | undefined

    if (tagged) {
      try { remote = readReleaseRefs(p.projectPath(), pushTarget, nextVersion) }
      catch { /* Keep the local tag if remote acceptance cannot be confirmed. */ }
    }

    if (remote?.tag !== commit) {
      const recovery = `refs/stacks/release-recovery/${tag}/${commit}`
      await git(['update-ref', recovery, commit])
      await git(['update-ref', startingRef.branch, startingRef.commit, commit])
      if (tagged && remote) await git(['update-ref', '-d', `refs/tags/${tag}`, commit])
      throw new Error(`Prepared release commit preserved at ${recovery}. The release files are still available in the checkout.`, { cause })
    }
  }
}

function hasPantryReleaseWorkflow(root: string): boolean {
  const workflowPath = join(root, '.github/workflows/release.yml')
  if (!existsSync(workflowPath))
    return false

  try {
    const content = readFileSync(workflowPath, 'utf-8')
    return content.includes('pantry-pm/pantry/packages/action') && /\brelease\s*:\s*['"]?true['"]?/.test(content)
  }
  catch {
    return false
  }
}

// An app's release leaves a GitHub release behind, with the changes since the
// previous tag. Skip when the framework or a Pantry-powered release workflow
// owns the GitHub Release, so creating one here never races asset uploads or
// changelog attachments from CI.
if (!isFrameworkRelease && options?.skipGithubRelease !== true && !hasPantryReleaseWorkflow(p.projectPath())) {
  const tag = `v${nextVersion}`
  const result = await publishVersionRelease({ cwd: p.projectPath(), version: nextVersion, ref: isDryRun ? 'HEAD' : undefined, dryRun: isDryRun })
  if (isDryRun && result.draft)
    log.info(`Would create the GitHub release ${tag}:\n\n${result.draft.body}`)
  else if (result.status === 'failed')
    log.warn(describeGitHubRelease(tag, result))
  else
    log.info(describeGitHubRelease(tag, result))
}
