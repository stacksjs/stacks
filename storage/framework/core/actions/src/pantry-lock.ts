/**
 * Validate a regenerated `pantry.lock` before a release commits it
 * (stacksjs/stacks#2843).
 *
 * A release has to refresh this file. It records the whole workspace graph,
 * including a `^<version>` range for every `@stacksjs/*` package, so a version
 * bump that left it alone would commit a lock describing the previous release
 * and CI's "the lockfiles still describe this workspace" step would reject it.
 *
 * Historical installer defects dropped system pins and selected versions below
 * declared ranges (pantry-pm/pantry#231, #232, #233). A release must reject an
 * inconsistent result before committing it. Native resolution belongs to the
 * declared Pantry installer; this validator never rewrites its selected pins.
 * Current workspace declarations also come from Bun's freshly generated lock,
 * so a self-consistent but stale Pantry workspace cannot pass validation.
 * A single-package app's lock records no workspaces at all, only its system
 * packages, so there the declarations have nothing to be compared against.
 */

/** The manifest fields whose ranges a lockfile is expected to honour. */
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const

/**
 * Ranges that carry no comparable version.
 *
 * `workspace:*` and friends resolve to whatever is on disk, and `file:`,
 * `link:`, `git:`, `github:` and `npm:` aliases name a source rather than a
 * version. Checking them would report a violation against a lock that is
 * correct, and one false alarm in a release command is enough for the next
 * operator to stop believing it.
 */
const UNCOMPARABLE_RANGE = /^(?:workspace|file|link|git|github|npm|catalog):/

interface PantryLock {
  workspaces?: Record<string, Record<string, unknown>>
  packages?: Record<string, unknown>
}

/**
 * Split a `packages` key into its name and version.
 *
 * A scoped name contains an `@` of its own (`@stacksjs/actions@0.75.37`), so
 * the separator is the LAST one, and a leading `@` is never it.
 */
function splitPackageKey(key: string): { name: string, version: string } | null {
  const at = key.lastIndexOf('@')
  if (at <= 0)
    return null

  return { name: key.slice(0, at), version: key.slice(at + 1) }
}

/**
 * Every version the lock resolved for each package name.
 *
 * A name can legitimately appear more than once when two workspaces need
 * incompatible versions, so this maps to a list and the check below passes
 * when ANY of them matches. Requiring all of them would fail a correct lock
 * the moment a nested duplicate appeared.
 */
function resolvedVersions(packages: Record<string, unknown>): Map<string, string[]> {
  const resolved = new Map<string, string[]>()

  for (const key of Object.keys(packages)) {
    const parsed = splitPackageKey(key)
    if (!parsed)
      continue

    const versions = resolved.get(parsed.name)
    if (versions)
      versions.push(parsed.version)
    else
      resolved.set(parsed.name, [parsed.version])
  }

  return resolved
}

/**
 * The root `system` block pins the toolchain CI provisions before any job
 * runs, so losing it does not fail a job, it fails the setup that would have
 * run them. That is the 96-deletion signature a macOS install produces.
 *
 * Whether the block is REQUIRED is not knowable from the regenerated file
 * alone, so it is compared against the committed one. Inventing a requirement
 * would fail a repository that never had the block.
 */
function systemBlockProblems(root: Record<string, unknown> | undefined, baseline: string | null): string[] {
  if (!baseline)
    return []

  let baselineSystem: unknown

  try {
    baselineSystem = (JSON.parse(baseline) as PantryLock).workspaces?.['']?.system
  }
  catch {
    // An unparseable baseline is not a reason to block a release. The
    // regenerated file is the one being judged, and it parsed.
    return []
  }

  if (!baselineSystem || typeof baselineSystem !== 'object')
    return []

  const expected = baselineSystem as Record<string, unknown>
  const system = root?.system

  if (!system || typeof system !== 'object') {
    return [
      `the root "system" block was dropped (it pinned ${Object.keys(expected).join(', ')}), `
      + 'so CI would have no toolchain to provision',
    ]
  }

  const present = system as Record<string, unknown>

  return Object.keys(expected)
    .filter(pin => !(pin in present))
    .map(pin => `the root "system" block lost its "${pin}" pin`)
}

/**
 * Whether a lockfile describes a Pantry workspace graph at all.
 *
 * Pantry records workspaces only for a workspace install. A single-package
 * project installs its deps file as a standalone project, and that lock holds
 * system packages alone, so there are no workspace declarations in it for a
 * release bump to leave stale. Bun's lock still lists a root workspace for the
 * same project, which is why the comparison below has to ask Pantry's lock,
 * not Bun's, whether there is anything to compare.
 *
 * The committed lock counts too: a workspace lock that comes back with no
 * workspaces dropped them, and that must still be refused.
 */
function recordsWorkspaces(lock: string | null): boolean {
  if (!lock)
    return false

  try {
    const workspaces = (JSON.parse(lock) as PantryLock).workspaces
    return !!workspaces && Object.keys(workspaces).length > 0
  }
  catch {
    return false
  }
}

/**
 * Why this lockfile must not be committed, or an empty list when it is sound.
 *
 * Returns messages rather than throwing so the caller can report every problem
 * at once. An operator who fixes one pin, re-runs a long release and hits the
 * next one learns to distrust the check.
 */
export function pantryLockViolations(
  lock: string,
  baseline: string | null,
  declarations?: Record<string, Record<string, unknown>>,
): string[] {
  let parsed: PantryLock

  try {
    parsed = JSON.parse(lock) as PantryLock
  }
  catch (error) {
    return [`it is not valid JSON (${error instanceof Error ? error.message : String(error)})`]
  }

  const problems: string[] = []
  const workspaces = parsed.workspaces ?? {}
  const resolved = resolvedVersions(parsed.packages ?? {})

  if (declarations && (Object.keys(workspaces).length > 0 || recordsWorkspaces(baseline))) {
    for (const [workspacePath, current] of Object.entries(declarations)) {
      const recorded = workspaces[workspacePath]
      const label = workspacePath || 'the workspace root'

      if (!recorded) {
        problems.push(`${label}: current workspace is missing from pantry.lock`)
        continue
      }

      for (const field of ['name', 'version'] as const) {
        if (current[field] !== recorded[field])
          problems.push(`${label}: ${field} is ${JSON.stringify(current[field])} but pantry.lock records ${JSON.stringify(recorded[field])}`)
      }

      for (const field of ['dependencies', 'devDependencies'] as const) {
        const expected = (current[field] ?? {}) as Record<string, unknown>
        const locked = (recorded[field] ?? {}) as Record<string, unknown>

        for (const [name, range] of Object.entries(expected)) {
          if (range !== locked[name])
            problems.push(`${label}: ${field}.${name} is ${JSON.stringify(range)} but pantry.lock records ${JSON.stringify(locked[name])}`)
        }

        for (const name of Object.keys(locked)) {
          if (!(name in expected))
            problems.push(`${label}: pantry.lock records undeclared ${field}.${name}`)
        }
      }
    }

    for (const workspacePath of Object.keys(workspaces)) {
      if (!(workspacePath in declarations))
        problems.push(`${workspacePath || 'the workspace root'}: pantry.lock records a workspace absent from current declarations`)
    }
  }

  for (const [workspacePath, workspace] of Object.entries(workspaces)) {
    for (const field of DEPENDENCY_FIELDS) {
      const declared = workspace[field]
      if (!declared || typeof declared !== 'object')
        continue

      for (const [name, range] of Object.entries(declared as Record<string, unknown>)) {
        if (typeof range !== 'string' || UNCOMPARABLE_RANGE.test(range))
          continue

        // A name with no resolution is not this check's business: it means the
        // lock never pinned it, which an install reports far better than a
        // guess from here would.
        const versions = resolved.get(name)
        if (!versions)
          continue

        if (!versions.some(version => Bun.semver.satisfies(version, range))) {
          problems.push(
            `${name} is pinned at ${versions.join(', ')}, which does not satisfy "${range}" `
            + `declared by ${workspacePath || 'the workspace root'} (${field})`,
          )
        }
      }
    }
  }

  problems.push(...systemBlockProblems(workspaces[''], baseline))

  return problems
}
