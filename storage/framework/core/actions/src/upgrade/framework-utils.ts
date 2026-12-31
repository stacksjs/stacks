import type { Stats } from 'node:fs'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

export interface UpgradeContext {
  channel: 'stable' | 'canary'
  ref: string
  targetVersion?: string
}

/**
 * Resolve the target channel and git ref from CLI options and persisted channel.
 * Priority: --version > --canary > --stable > persisted channel
 *
 * Release model: `main` is the bleeding-edge "dump everything" branch, and each
 * release is cut as a `vX.Y.Z` git tag (see `.github/workflows/release.yml`,
 * which triggers on `push: tags: ['v*']`). There is deliberately no long-lived
 * `stable` branch. So the `canary` channel tracks the `main` branch (bleeding
 * edge) and the `stable` channel tracks the latest published `vX.Y.Z` tag —
 * passed in as `latestStableRef` because resolving it needs the network, which
 * this pure function stays free of. A pinned `--version` resolves directly to
 * the matching `vX` tag.
 */
export function resolveUpgradeContext(options: {
  version?: string
  canary?: boolean
  stable?: boolean
}, currentChannel: 'stable' | 'canary', latestStableRef: string): UpgradeContext {

  const targetVersion = options.version

  if (targetVersion) {
    // Specific version requested — use the git tag
    // Support both "0.70.23" and "v0.70.23"
    const ref = targetVersion.startsWith('v') ? targetVersion : `v${targetVersion}`
    return { channel: 'stable', ref, targetVersion }
  }

  if (options.canary) {
    // canary tracks `main` — main IS the bleeding edge.
    return { channel: 'canary', ref: 'main' }
  }

  if (options.stable) {
    // stable tracks the latest published release tag.
    return { channel: 'stable', ref: latestStableRef }
  }

  if (currentChannel === 'canary') {
    // Stay on canary if already on canary (like bun upgrade on canary stays on
    // canary). canary tracks `main` — main IS the bleeding edge.
    return { channel: 'canary', ref: 'main' }
  }

  return { channel: 'stable', ref: latestStableRef }
}

/** Compare two [major, minor, patch] tuples. Returns >0 if `a` is newer. */
function compareVersionParts(a: [number, number, number], b: [number, number, number]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}

/**
 * Pick the highest stable release tag from a list of tag names. Only clean
 * `vMAJOR.MINOR.PATCH` tags qualify — pre-releases (`v1.0.0-beta.1`), annotated
 * deref entries (`…^{}`), and non-version tags are ignored. Returns null when
 * nothing qualifies.
 */
export function pickLatestStableTag(tags: string[]): string | null {
  const re = /^v(\d+)\.(\d+)\.(\d+)$/
  let best: { tag: string, parts: [number, number, number] } | null = null

  for (const tag of tags) {
    const m = re.exec(tag.trim())
    if (!m) continue

    const parts: [number, number, number] = [Number(m[1]), Number(m[2]), Number(m[3])]
    if (!best || compareVersionParts(parts, best.parts) > 0)
      best = { tag: tag.trim(), parts }
  }

  return best?.tag ?? null
}

/**
 * Resolve the latest published stable release tag (e.g. `"v0.70.163"`) by
 * listing the remote's `v*` tags. The stable channel installs this tag rather
 * than a branch, because releases are cut as tags and no `stable` branch
 * exists. Returns null if the tags can't be listed (offline / no git), letting
 * the caller fall back to the currently-installed version.
 */
export async function resolveLatestStableTag(signal?: AbortSignal): Promise<string | null> {
  try {
    const proc = Bun.spawn({
      // `--refs` drops the `^{}` dereferenced annotated-tag entries, leaving
      // clean `refs/tags/vX.Y.Z` lines.
      cmd: ['git', 'ls-remote', '--tags', '--refs', 'https://github.com/stacksjs/stacks.git', 'v*'],
      stdout: 'pipe',
      stderr: 'ignore',
      signal,
    })
    const out = await new Response(proc.stdout).text()
    if ((await proc.exited) !== 0)
      return null

    const tags = out
      .split('\n')
      .map(line => line.split('\t')[1]?.replace('refs/tags/', ''))
      .filter((t): t is string => !!t)

    return pickLatestStableTag(tags)
  }
  catch {
    // git missing / offline — fail soft; the caller falls back to the
    // installed version tag.
    return null
  }
}

/**
 * Build the gitit template string for a path under the stacks repo.
 * `subPath` is relative to the repo root (e.g. `storage/framework/core`).
 */
export function buildTemplateString(ref: string, subPath = 'storage/framework/core'): string {
  return `github:stacksjs/stacks/${subPath}#${ref}`
}

/**
 * Read a version from a package.json file. Returns null on any error.
 */
export function readVersion(pkgPath: string): string | null {
  try {
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'))
      return pkg.version || null
    }
  }
  catch {
    // best-effort
  }

  return null
}

/**
 * Read the persisted channel from the channel file.
 */
export function readChannel(channelFilePath: string): 'stable' | 'canary' {
  try {
    if (existsSync(channelFilePath)) {
      const content = readFileSync(channelFilePath, 'utf-8').trim()
      if (content === 'canary')
        return 'canary'
    }
  }
  catch {
    // best-effort
  }

  return 'stable'
}

/**
 * Persist the channel to the channel file.
 */
export function writeChannel(channelFilePath: string, ch: 'stable' | 'canary'): void {
  try {
    writeFileSync(channelFilePath, ch, 'utf-8')
  }
  catch {
    // best-effort
  }
}

/**
 * The last-synced channel + commit sha, persisted to `.stacks-version` so
 * `buddy update` can short-circuit when the project is already on the latest
 * commit of its channel.
 */
export interface SyncedVersion {
  channel: 'stable' | 'canary'
  /** Lowercased 40-hex commit sha of the branch HEAD at last sync. */
  sha: string
}

/**
 * Read the last-synced `{ channel, sha }` from `.stacks-version`.
 *
 * Returns null on absence or any malformed content — callers treat null as
 * "no prior sync", which always falls through to a sync (first-run safe). The
 * stored format is a single line: `"<channel> <40-hex-sha>"`. A bare sha
 * (legacy) or unknown channel parses to null so it never wrongly short-circuits.
 */
export function readSyncedVersion(versionFilePath: string): SyncedVersion | null {
  try {
    if (existsSync(versionFilePath)) {
      const content = readFileSync(versionFilePath, 'utf-8').trim()
      const [ch, sha] = content.split(/\s+/)
      if ((ch === 'stable' || ch === 'canary') && sha && /^[0-9a-f]{40}$/i.test(sha))
        return { channel: ch, sha: sha.toLowerCase() }
    }
  }
  catch {
    // best-effort
  }

  return null
}

/**
 * Persist the last-synced channel + sha to `.stacks-version`.
 */
export function writeSyncedVersion(versionFilePath: string, ch: 'stable' | 'canary', sha: string): void {
  try {
    writeFileSync(versionFilePath, `${ch} ${sha}`, 'utf-8')
  }
  catch {
    // best-effort
  }
}

/**
 * Decide whether the upgrade must protect framework-managed paths from local
 * edits. The initial process always owns this preflight unless the user passed
 * `--force`. An internal restart runs only after that validated parent has
 * intentionally replaced those paths, so checking again would reject the
 * upgrade's own writes as if they belonged to the user.
 */
export function shouldCheckDirtyManagedPaths(args: { force: boolean, alreadyRestarted: boolean }): boolean {
  return !args.force && !args.alreadyRestarted
}

/**
 * Pure decision for the "already up to date" short-circuit. Returns true only
 * when a sync can be safely skipped: no override flags, not a pinned version,
 * a resolved remote sha, a prior sync on the SAME channel, and the synced sha
 * equals the remote sha. Any of:
 *   - `force` (explicit re-sync)
 *   - `targetVersion` (pinned tag — always install)
 *   - `remoteSha === null` (network/git failure → fail open to sync)
 *   - `synced === null` (first run → always sync)
 *   - channel mismatch (channel switch never short-circuits)
 *   - sha mismatch (a newer commit is available)
 * yields false (proceed with the sync).
 */
export function shouldShortCircuit(args: {
  force: boolean
  targetVersion?: string
  remoteSha: string | null
  synced: SyncedVersion | null
  channel: 'stable' | 'canary'
}): boolean {

  const { force, targetVersion, remoteSha, synced, channel } = args
  if (force || targetVersion)
    return false
  if (!remoteSha || !synced)
    return false

  return synced.channel === channel && synced.sha === remoteSha.toLowerCase()
}

/**
 * Determine the user-facing log message for the upgrade action.
 */
export function resolveUpgradeMessage(ctx: UpgradeContext, currentChannel: 'stable' | 'canary', isStableFlag: boolean): string {
  if (ctx.targetVersion) {
    return `Installing Stacks v${ctx.targetVersion.replace(/^v/, '')}...`
  }

  if (ctx.channel === 'canary') {
    return 'Upgrading to the latest canary build...'
  }

  if (isStableFlag && currentChannel === 'canary') {
    return 'Switching back to the latest stable release...'
  }

  return 'Upgrading to the latest version...'
}

/**
 * Determine the user-facing success message after an upgrade.
 */
export function resolveSuccessMessage(ctx: UpgradeContext, currentVersion: string | null, newVersion: string | null, currentChannel: 'stable' | 'canary', force: boolean): string {
  if (ctx.targetVersion) {
    const pinned = ctx.targetVersion.replace(/^v/, '')

    if (currentVersion === pinned && !force) {
      return `Stacks is already at v${pinned}`
    }

    if (currentVersion) {
      return `Installed Stacks v${pinned} (was v${currentVersion})`
    }

    return `Installed Stacks v${pinned}`
  }

  if (currentVersion && newVersion && currentVersion === newVersion && !force) {
    if (ctx.channel === 'canary') {
      return `Stacks is already up to date (canary ${currentVersion})`
    }

    return `Stacks is already up to date (v${currentVersion})`
  }

  if (currentVersion && newVersion) {
    const from = currentChannel === 'canary' ? `canary ${currentVersion}` : `v${currentVersion}`
    const to = ctx.channel === 'canary' ? `canary ${newVersion}` : `v${newVersion}`
    return `Upgraded Stacks from ${from} to ${to}`
  }

  if (newVersion) {
    const label = ctx.channel === 'canary' ? `canary ${newVersion}` : `v${newVersion}`
    return `Upgraded Stacks to ${label}`
  }

  return `Upgraded Stacks to ${ctx.ref} (latest)`
}

/**
 * Framework-managed paths, relative to the project root, that `buddy update`
 * keeps in sync with the upstream stacks repo. Each entry can be a directory
 * (synced recursively) or a single file. The `subPath` is the path inside the
 * upstream stacks checkout — almost always the same as `localPath`, except
 * for root scripts that live at the project root in apps but at the repo root
 * in the stacks monorepo.
 */
export interface ManagedPath {
  /** Path inside the user's stacks app, relative to project root. */
  localPath: string
  /** Path inside the upstream stacks repo, relative to repo root. */
  subPath: string
  /** True for single-file targets (e.g. the root `buddy` script). */
  isFile?: boolean
  /** Restore executable mode after archive extraction/copy. */
  executable?: boolean
  /** Directory entries to skip when copying — generated/cache files we don't want to overwrite. */
  skip?: string[]
  /** Human label shown in the upgrade summary. */
  label: string
}

export const MANAGED_PATHS: ManagedPath[] = [
  {
    localPath: 'storage/framework/core',
    subPath: 'storage/framework/core',
    label: 'core',
    // Lockfiles + dist are derivative — leave whatever the user has in place.
    skip: ['node_modules', 'dist', 'bun.lock', '.DS_Store'],
  },
  {
    localPath: 'storage/framework/defaults',
    subPath: 'storage/framework/defaults',
    label: 'defaults',
    // `.discovered-models.json` is regenerated locally on `buddy dev`.
    // Don't clobber it during update.
    skip: ['node_modules', 'dist', '.DS_Store', '.discovered-models.json'],
  },
  {
    // The framework's type declarations (model events, env, gates, ...). Most
    // are hand-written and never regenerated, so an app that is not handed
    // them here keeps the set it was created with. The two the runtime
    // generates for this app are skipped.
    localPath: 'storage/framework/types',
    subPath: 'storage/framework/types',
    label: 'types',
    skip: ['server-auto-imports.d.ts', 'browser-auto-imports.d.ts', '.DS_Store'],
  },
  { localPath: 'buddy', subPath: 'buddy', label: 'buddy', isFile: true, executable: true },
  { localPath: 'bootstrap', subPath: 'bootstrap', label: 'bootstrap', isFile: true, executable: true },
]

/**
 * Auto-detect a local stacks checkout the user might be developing against.
 *
 * Order:
 *   1. `STACKS_LOCAL_PATH` env var (explicit)
 *   2. Sibling directory: `<project>/../stacks`
 *   3. `~/Code/stacks` and a few common dev paths
 *
 * Returns null if nothing looks like a stacks checkout. We confirm by checking
 * for `storage/framework/core/buddy/package.json` — the canonical marker.
 */
export function detectLocalStacks(projectRoot: string): string | null {
  const candidates = [
    process.env.STACKS_LOCAL_PATH,
    resolve(projectRoot, '..', 'stacks'),
    resolve(projectRoot, '..', '..', 'stacks'),
    resolve(homedir(), 'Code', 'stacks'),
    resolve(homedir(), 'code', 'stacks'),
    resolve(homedir(), 'projects', 'stacks'),
    resolve(homedir(), 'src', 'stacks'),
  ]

  for (const candidate of candidates) {
    if (!candidate) continue

    const marker = join(candidate, 'storage', 'framework', 'core', 'buddy', 'package.json')

    try {
      if (existsSync(marker) && resolve(candidate) !== resolve(projectRoot))
        return resolve(candidate)
    }
    catch {
      // unreadable / permission denied — keep looking
    }
  }

  return null
}

/**
 * Local checkout auto-detection is a development convenience for channel
 * upgrades. A pinned version must resolve the published git tag instead: the
 * local checkout may be ahead of that tag while still reporting the same
 * package version, which would install unreleased code under a released label.
 * An explicit --from remains authoritative because the caller selected it.
 */
export function shouldAutoDetectLocalStacks(options: { from?: string, version?: string }): boolean {
  return !options.from && !options.version
}

/**
 * Snapshot entry. We capture size + content hash at snapshot time so the
 * before/after diff can detect "actually changed" vs "just re-copied with
 * fresh mtimes". `cpSync` and `downloadTemplate` always touch mtimes,
 * even when the destination bytes are identical to the source — using
 * mtime as the change signal turns every no-op upgrade into a "1600
 * changed" report.
 */
export interface SnapshotEntry {
  /** File size in bytes — fast-path equality check. */
  size: number
  /** xxh3 content hash captured at snapshot time. 0n on read failure. */
  hash: bigint
}

/**
 * Walk a directory recursively and return a Map of relative-path → entry,
 * with each entry's size + content hash captured at the time of the call.
 * Hashing the entire tree at snapshot time (rather than at diff time) means
 * the "before" snapshot stays valid even after `cpSync` overwrites the
 * files in place.
 *
 * Async because we read each file via `Bun.file().arrayBuffer()`. On a
 * 3000-file framework tree this completes in ~50ms — `Bun.hash` is xxh3,
 * not a crypto hash, and the I/O is fully parallelized.
 */
export async function snapshotTree(root: string, skip: string[] = []): Promise<Map<string, SnapshotEntry>> {
  const out = new Map<string, SnapshotEntry>()
  if (!existsSync(root)) return out

  const skipSet = new Set(skip)
  const stack: { abs: string, rel: string }[] = [{ abs: root, rel: '' }]
  const hashJobs: Promise<void>[] = []

  while (stack.length > 0) {
    const { abs, rel } = stack.pop()!
    let entries: string[]

    try {
      entries = readdirSync(abs)
    }
    catch {
      continue
    }

    for (const name of entries) {
      if (skipSet.has(name)) continue

      const childAbs = join(abs, name)
      const childRel = rel ? `${rel}/${name}` : name

      let info: Stats

      try {
        info = statSync(childAbs)
      }
      catch {
        continue
      }

      if (info.isDirectory()) {
        stack.push({ abs: childAbs, rel: childRel })
      }
      else if (info.isFile()) {
        const size = info.size
        // Kick off the hash without awaiting — we batch them all, then
        // await once at the end to parallelize I/O across the tree.
        hashJobs.push((async () => {
          const hash = await hashFile(childAbs)
          out.set(childRel, { size, hash })
        })())
      }
    }
  }

  await Promise.all(hashJobs)
  return out
}

export interface ChangeSummary {
  added: number
  changed: number
  removed: number
  unchanged: number
}

/**
 * Diff two snapshots produced by `snapshotTree`. Pure comparison — both
 * inputs already carry their content hash, so this is just bookkeeping.
 */
export function diffSnapshots(
  before: Map<string, SnapshotEntry>,
  after: Map<string, SnapshotEntry>,
): ChangeSummary {
  let added = 0
  let changed = 0
  let unchanged = 0

  for (const [rel, info] of after) {
    const prev = before.get(rel)
    if (!prev) added++
    else if (prev.size !== info.size || prev.hash !== info.hash) changed++
    else unchanged++
  }

  let removed = 0

  for (const rel of before.keys()) {
    if (!after.has(rel)) removed++
  }

  return { added, changed, removed, unchanged }
}

export interface DetailedChangeSummary extends ChangeSummary {
  /** Relative paths present upstream but not locally (a sync would add them). */
  addedFiles: string[]
  /** Relative paths whose upstream content differs from local (a sync would change them). */
  changedFiles: string[]
  /** Relative paths no longer shipped upstream. The sync never deletes, so these stay in place. */
  removedFiles: string[]
}

/**
 * Like `diffSnapshots`, but also returns the sorted relative file lists behind
 * the counts. Used by the `--dry-run` preview, which diffs the local target
 * against the upgrade SOURCE (local checkout or temp-dir download) instead of
 * against a post-sync tree, so it can show exactly which files a real sync
 * would add or change without writing anything.
 */
export function diffSnapshotsDetailed(
  before: Map<string, SnapshotEntry>,
  after: Map<string, SnapshotEntry>,
): DetailedChangeSummary {
  const addedFiles: string[] = []
  const changedFiles: string[] = []
  const removedFiles: string[] = []
  let unchanged = 0

  for (const [rel, info] of after) {
    const prev = before.get(rel)
    if (!prev) addedFiles.push(rel)
    else if (prev.size !== info.size || prev.hash !== info.hash) changedFiles.push(rel)
    else unchanged++
  }

  for (const rel of before.keys()) {
    if (!after.has(rel)) removedFiles.push(rel)
  }

  addedFiles.sort()
  changedFiles.sort()
  removedFiles.sort()

  return {
    added: addedFiles.length,
    changed: changedFiles.length,
    removed: removedFiles.length,
    unchanged,
    addedFiles,
    changedFiles,
    removedFiles,
  }
}

async function hashFile(absPath: string): Promise<bigint> {
  try {
    const buf = await Bun.file(absPath).arrayBuffer()
    return Bun.hash(buf) as bigint
  }
  catch {
    // Read failure → sentinel hash. Two reads with the same failure produce
    // the same sentinel and would compare equal, but that's fine: an
    // unreadable file isn't really "changed" in any actionable sense.
    return 0n
  }
}
