import { closeSync, constants, lstatSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, statfsSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { command } from './io'

// ts-cloud unpacks a commit deployed while it is live into `<sha>-redeploy`.
const releaseId = /^[0-9a-f]{7,40}(?:-redeploy)?$/
const templatedReleaseUnit = /^([a-zA-Z0-9][a-zA-Z0-9._-]{0,127})@([a-zA-Z0-9][a-zA-Z0-9._-]{0,127})\.service$/
export const day = 86_400_000

export interface SystemdUnitSnapshot {
  unit: string
  activeState: string
  subState: string
  unitFileState: string
  mainPid: number
  workingDirectory: string
}

export type SystemctlRunner = (args: string[]) => Promise<string>

export function diskUsage(path: string): number {
  const stats = statfsSync(path)
  const used = stats.blocks - stats.bfree
  return Math.ceil(100 * used / (used + stats.bavail))
}

export function isReferenced(path: string, references: ReadonlySet<string>): boolean {
  const normalized = path.length > 1 ? path.replace(/\/+$/, '') : path

  for (const reference of references) {
    if (normalized === '/') {
      if (reference.startsWith('/'))
        return true
      continue
    }

    if (reference === normalized || reference.startsWith(`${normalized}/`))
      return true
  }

  return false
}

function whenPresent<T>(read: () => T): T | undefined {
  try {
    return read()
  }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ESRCH')
      throw error
  }
}

export function processReferences(proc = '/proc'): Set<string> {
  const references = new Set<string>()
  // A bind mount can have the same device ID as the releases directory.
  for (const row of readFileSync(join(proc, 'self/mountinfo'), 'utf8').trimEnd().split('\n')) {
    const path = row.split(' ')[4]
    if (!path)
      throw new Error('Cannot read mounted paths for host maintenance')

    references.add(path.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(Number.parseInt(octal, 8))))
  }

  for (const pid of readdirSync(proc)) {
    if (!/^\d+$/.test(pid))
      continue

    const process = join(proc, pid)
    const descriptors = whenPresent(() => readdirSync(join(process, 'fd')))
    if (!descriptors)
      continue

    for (const entry of ['cwd', 'exe', ...descriptors.map(name => `fd/${name}`)]) {
      const path = whenPresent(() => readlinkSync(join(process, entry)))
      if (path?.startsWith('/'))
        references.add(path.replace(/ \(deleted\)$/, ''))
    }

    const argv = whenPresent(() => readFileSync(join(process, 'cmdline'), 'utf8'))

    for (const arg of argv?.split('\0') ?? []) {
      if (arg.startsWith('/'))
        references.add(arg)
    }
  }

  return references
}

type FileLock = () => void

export async function tryFileLock(path: string, create = false): Promise<FileLock | undefined> {
  const flags = constants.O_RDWR | constants.O_NOFOLLOW | (create ? constants.O_CREAT : 0)
  const fd = whenPresent(() => openSync(path, flags, 0o600))
  if (fd === undefined)
    return

  let held = false

  try {
    // The child acquires the lock on the same open file description. It stays
    // held by this descriptor until the callback finishes and it is closed.
    const child = Bun.spawn(['flock', '-n', '-E', '75', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] })
    const code = await child.exited
    if (code === 75)
      return
    if (code !== 0)
      throw new Error('Unable to acquire the host maintenance lock')

    held = true
    return () => closeSync(fd)
  }
  finally {
    if (!held)
      closeSync(fd)
  }
}

export async function withSiteLocks(sites: string[], operation: () => Promise<void>): Promise<boolean> {
  const releases: FileLock[] = []

  try {
    for (const site of [...new Set(sites)].sort()) {
      const release = await tryFileLock(join(site, '.ts-cloud/deploy.lock'))
      if (!release)
        return false

      releases.push(release)
    }

    await operation()
    return true
  }
  finally {
    for (const release of releases.reverse())
      release()
  }
}

export function managedSites(webRoot: string): Array<{ site: string, project: string }> {
  const sites: Array<{ site: string, project: string }> = []

  for (const entry of readdirSync(webRoot, { withFileTypes: true })) {
    if (!entry.isDirectory())
      continue

    const site = join(webRoot, entry.name)
    const owner = join(site, '.ts-cloud/owner')
    if (!lstatSync(owner, { throwIfNoEntry: false })?.isFile())
      continue

    const project = readFileSync(owner, 'utf8').trim()
    if (/^[a-z0-9_-]+$/i.test(project))
      sites.push({ site, project })
  }

  return sites.sort((a, b) => a.site.localeCompare(b.site))
}

export function releaseCandidates(site: string, references: ReadonlySet<string>, now: number = Date.now()): string[] {
  site = realpathSync(site)
  const releases = join(site, 'releases')
  const current = join(site, 'current')

  if (!lstatSync(releases, { throwIfNoEntry: false })?.isDirectory()
    || !lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink())
    return []

  const active = whenPresent(() => realpathSync(current))
  if (!active || dirname(active) !== releases || !lstatSync(active, { throwIfNoEntry: false })?.isDirectory())
    return []

  const siteDev = lstatSync(site).dev
  const candidates = readdirSync(releases)
    .filter(name => releaseId.test(name))
    .map(name => ({ path: join(releases, name), stats: lstatSync(join(releases, name), { throwIfNoEntry: false }) }))
    .filter(({ stats }) => stats?.isDirectory() && stats.dev === siteDev)
    .sort((a, b) => b.stats!.mtimeMs - a.stats!.mtimeMs)
  const rollback = join(site, '.ts-cloud/previous-release')
  const previous = lstatSync(rollback, { throwIfNoEntry: false })?.isFile()
    ? readFileSync(rollback, 'utf8').trim()
    : ''
  const keep = new Set([active, ...candidates.slice(0, 2).map(({ path }) => path)])
  if (releaseId.test(previous))
    keep.add(join(releases, previous))
  return candidates.filter(({ path, stats }) => !keep.has(path) && now - stats!.mtimeMs >= day
    && !isReferenced(path, references)).map(({ path }) => path)
}

function normalizePath(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, '') : path
}

/**
 * Parse a templated release systemd unit (`<templateBase>@<releaseId>.service`).
 * Rejects non-templated units, non-service units, and traversal segments so
 * unrelated host services can never match.
 */
export function parseTemplatedReleaseUnit(unit: string): { templateBase: string, releaseId: string } | null {
  const match = templatedReleaseUnit.exec(unit.trim())
  if (!match)
    return null

  const [, templateBase, id] = match
  if (!templateBase || !id || templateBase.includes('..') || id === '.' || id === '..' || id.includes('..'))
    return null

  return { templateBase, releaseId: id }
}

/** Parse `systemctl show --property=Id,ActiveState,SubState,UnitFileState,MainPID,WorkingDirectory` output. */
export function parseSystemctlShowOutput(output: string): SystemdUnitSnapshot[] {
  const snapshots: SystemdUnitSnapshot[] = []

  for (const block of output.split(/\r?\n\r?\n+/)) {
    const props = new Map<string, string>()

    for (const rawLine of block.split(/\r?\n/)) {
      const eq = rawLine.indexOf('=')
      if (eq <= 0)
        continue

      props.set(rawLine.slice(0, eq), rawLine.slice(eq + 1))
    }

    const unit = props.get('Id')?.trim()
    if (!unit)
      continue

    const rawPid = props.get('MainPID')?.trim() ?? ''
    const mainPid = /^\d+$/.test(rawPid) ? Number(rawPid) : -1
    snapshots.push({
      unit,
      activeState: props.get('ActiveState')?.trim() ?? '',
      subState: props.get('SubState')?.trim() ?? '',
      unitFileState: props.get('UnitFileState')?.trim() ?? '',
      mainPid,
      workingDirectory: props.get('WorkingDirectory')?.trim() ?? '',
    })
  }

  return snapshots
}

function resolveSiteReleaseState(site: string): {
  sitePath: string
  realSite: string
  releases: string
  activeDir: string
  activeReleaseId: string
  previousReleaseId: string | null
  retainedReleaseIds: Set<string>
} | null {
  const sitePath = resolve(site)
  const realSite = whenPresent(() => realpathSync(sitePath))
  if (!realSite)
    return null
  const releases = join(realSite, 'releases')
  const current = join(realSite, 'current')
  if (!lstatSync(releases, { throwIfNoEntry: false })?.isDirectory()
    || !lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink())
    return null
  const activeDir = whenPresent(() => realpathSync(current))
  if (!activeDir || dirname(activeDir) !== releases || !lstatSync(activeDir, { throwIfNoEntry: false })?.isDirectory())
    return null
  const activeReleaseId = basename(activeDir)
  const rollback = join(realSite, '.ts-cloud/previous-release')
  const rawPrevious = lstatSync(rollback, { throwIfNoEntry: false })?.isFile()
    ? readFileSync(rollback, 'utf8').trim()
    : ''
  const previousReleaseId = rawPrevious && !rawPrevious.includes('/') && !rawPrevious.includes('..') ? rawPrevious : null
  const retainedReleaseIds = new Set(readdirSync(releases))
  return { sitePath, realSite, releases, activeDir, activeReleaseId, previousReleaseId, retainedReleaseIds }
}

/**
 * Return stale failed systemd release instances belonging to `site` that are
 * safe to clear with `systemctl reset-failed -- <unit>`.
 *
 * Every guard must hold so running, enabled, current, retained, rollback, or
 * unrelated services are never masked:
 * - `current` resolves to a live release directory with an `active`/`running`
 *   instance (`MainPID > 0`) on the same template unit and `WorkingDirectory`.
 * - The candidate instance is `ActiveState=failed`, `UnitFileState=disabled`,
 *   and `MainPID=0`.
 * - Its release ID differs from `current` and `.ts-cloud/previous-release`,
 *   has no retained directory under `<site>/releases/` (or is explicitly listed
 *   in `prunedReleaseIds` during dry-run planning), and its `WorkingDirectory`
 *   matches `<site>/releases/<releaseId>`.
 */
export function supersededFailedReleaseUnits(
  site: string,
  units: readonly SystemdUnitSnapshot[],
  options: { prunedReleaseIds?: ReadonlySet<string> } = {},
): string[] {
  const state = resolveSiteReleaseState(site)
  if (!state)
    return []

  const activeDirs = new Set([
    normalizePath(state.activeDir),
    normalizePath(join(state.sitePath, 'releases', state.activeReleaseId)),
  ])
  const activeTemplates = new Set<string>()

  for (const entry of units) {
    const parsed = parseTemplatedReleaseUnit(entry.unit)
    if (!parsed || parsed.releaseId !== state.activeReleaseId)
      continue

    if (entry.activeState === 'active'
      && entry.subState === 'running'
      && entry.mainPid > 0
      && activeDirs.has(normalizePath(entry.workingDirectory))) {
      activeTemplates.add(parsed.templateBase)
    }
  }

  if (activeTemplates.size === 0)
    return []

  const pruned = options.prunedReleaseIds ?? new Set<string>()
  const eligible = new Set<string>()

  for (const entry of units) {
    const parsed = parseTemplatedReleaseUnit(entry.unit)
    if (!parsed || !activeTemplates.has(parsed.templateBase))
      continue
    if (entry.activeState !== 'failed' || entry.unitFileState !== 'disabled' || entry.mainPid !== 0)
      continue
    if (parsed.releaseId === state.activeReleaseId || parsed.releaseId === state.previousReleaseId)
      continue
    if (state.retainedReleaseIds.has(parsed.releaseId) && !pruned.has(parsed.releaseId))
      continue

    const expectedDirs = new Set([
      normalizePath(join(state.releases, parsed.releaseId)),
      normalizePath(join(state.sitePath, 'releases', parsed.releaseId)),
    ])
    if (!expectedDirs.has(normalizePath(entry.workingDirectory)))
      continue

    eligible.add(entry.unit)
  }

  return [...eligible].sort()
}

/** List failed templated service units (`<base>@<instance>.service`) currently known to systemd. */
export async function listFailedTemplatedUnits(
  run: SystemctlRunner = args => command(args, { timeoutMs: 30_000 }),
): Promise<string[]> {
  const output = await run(['systemctl', 'list-units', '--type=service', '--state=failed', '--plain', '--no-legend', '--no-pager'])
  const units = new Set<string>()

  for (const line of output.split(/\r?\n/)) {
    const unit = line.trim().split(/\s+/)[0]
    if (unit && parseTemplatedReleaseUnit(unit))
      units.add(unit)
  }

  return [...units].sort()
}

/**
 * Inspect failed templated systemd instances for `site` and, when `apply` is
 * true, clear verified superseded failure records with `systemctl reset-failed`.
 * Journal entries are left untouched.
 */
export async function retireSupersededFailedReleaseUnits(
  site: string,
  options: {
    apply: boolean
    run?: SystemctlRunner
    failedUnits?: readonly string[]
    prunedReleaseIds?: ReadonlySet<string>
  },
): Promise<string[]> {
  const state = resolveSiteReleaseState(site)
  if (!state)
    return []

  const run = options.run ?? (args => command(args, { timeoutMs: 30_000 }))
  const failed = options.failedUnits
    ? [...new Set(options.failedUnits.filter(unit => parseTemplatedReleaseUnit(unit) !== null))]
    : await listFailedTemplatedUnits(run)
  if (failed.length === 0)
    return []

  const activeProbes = new Set<string>()

  for (const unit of failed) {
    const parsed = parseTemplatedReleaseUnit(unit)
    if (parsed)
      activeProbes.add(`${parsed.templateBase}@${state.activeReleaseId}.service`)
  }

  const inspect = [...new Set([...failed, ...activeProbes])]
  const showOutput = await run([
    'systemctl',
    'show',
    '--property=Id,ActiveState,SubState,UnitFileState,MainPID,WorkingDirectory',
    '--',
    ...inspect,
  ])
  const retired = supersededFailedReleaseUnits(site, parseSystemctlShowOutput(showOutput), {
    prunedReleaseIds: options.prunedReleaseIds,
  })

  if (options.apply) {
    for (const unit of retired)
      await run(['systemctl', 'reset-failed', '--', unit])
  }

  return retired
}
