import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type BunPinKind = 'bun-version' | 'package-json-engine' | 'dockerfile-arg'

export interface BunPinChange {
  readonly kind: BunPinKind
  readonly file: string
  readonly from: string
  readonly to: string
}

export type DependencyInstaller = 'pantry' | 'bun'

export interface DependencyUpgradePlan {
  readonly installer: DependencyInstaller
  readonly command: readonly [string, ...string[]]
  readonly reason: string
}

const STRICT_SEMVER_RE = /^v?(\d+\.\d+\.\d+)$/

/**
 * Parse and validate an exact numeric Bun version (`1.4.5` or `v1.4.5`),
 * rejecting ranges, prereleases, control chars, or shell metacharacters.
 */
export function parseExactBunVersion(raw: string | undefined): string | null {
  if (!raw)
    return null
  const match = STRICT_SEMVER_RE.exec(raw.trim())
  return match?.[1] ?? null
}

/**
 * Plan Bun runtime pin updates across supported project files:
 * - `.bun-version`
 * - `package.json` (`engines.bun`)
 * - `cloud/Dockerfile` (`ARG BUN_VERSION=...`)
 *
 * Unrelated files and sibling projects are never touched.
 */
export function planBunPinChanges(projectRoot: string, targetVersion: string): readonly BunPinChange[] {
  const exact = parseExactBunVersion(targetVersion)
  if (!exact)
    throw new Error(`Invalid Bun version "${targetVersion}". Expected exact semver like "1.4.5".`)

  const changes: BunPinChange[] = []

  // 1. .bun-version
  const bunVersionPath = join(projectRoot, '.bun-version')
  if (existsSync(bunVersionPath)) {
    const current = readFileSync(bunVersionPath, 'utf-8').trim()
    if (current !== exact) {
      changes.push({
        kind: 'bun-version',
        file: '.bun-version',
        from: current || '(empty)',
        to: exact,
      })
    }
  }

  // 2. package.json engines.bun
  const pkgPath = join(projectRoot, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { engines?: Record<string, unknown> }
      const current = typeof pkg.engines?.bun === 'string' ? pkg.engines.bun.trim() : undefined
      if (current !== undefined) {
        const prefixMatch = /^([>=^~]*)/.exec(current)
        const prefix = prefixMatch?.[1] ?? ''
        const nextSpec = `${prefix}${exact}`
        if (current !== nextSpec) {
          changes.push({
            kind: 'package-json-engine',
            file: 'package.json',
            from: current,
            to: nextSpec,
          })
        }
      }
    }
    catch {
      // Malformed package.json is left untouched
    }
  }

  // 3. cloud/Dockerfile ARG BUN_VERSION=...
  const dockerfilePath = join(projectRoot, 'cloud/Dockerfile')
  if (existsSync(dockerfilePath)) {
    const content = readFileSync(dockerfilePath, 'utf-8')
    const match = /^(\s*ARG\s+BUN_VERSION=)(\S+)/m.exec(content)
    if (match && match[2] !== exact) {
      changes.push({
        kind: 'dockerfile-arg',
        file: 'cloud/Dockerfile',
        from: match[2]!,
        to: exact,
      })
    }
  }

  return changes
}

/**
 * Apply planned Bun runtime pin changes cleanly without touching unrelated files.
 */
export function applyBunPinChanges(
  projectRoot: string,
  targetVersion: string,
  options: { readonly dryRun?: boolean } = {},
): readonly BunPinChange[] {
  const changes = planBunPinChanges(projectRoot, targetVersion)
  if (options.dryRun || changes.length === 0)
    return changes

  for (const change of changes) {
    const fullPath = join(projectRoot, change.file)
    if (change.kind === 'bun-version') {
      writeFileSync(fullPath, `${change.to}\n`, 'utf-8')
    }
    else if (change.kind === 'package-json-engine') {
      const raw = readFileSync(fullPath, 'utf-8')
      const pkg = JSON.parse(raw) as { engines?: Record<string, string> }
      pkg.engines = { ...pkg.engines, bun: change.to }
      const suffix = raw.endsWith('\n') ? '\n' : ''
      writeFileSync(fullPath, `${JSON.stringify(pkg, null, 2)}${suffix}`, 'utf-8')
    }
    else if (change.kind === 'dockerfile-arg') {
      const raw = readFileSync(fullPath, 'utf-8')
      const updated = raw.replace(/^(\s*ARG\s+BUN_VERSION=)\S+/m, `$1${change.to}`)
      writeFileSync(fullPath, updated, 'utf-8')
    }
  }

  return changes
}

/**
 * Resolve the owning dependency installer command for a project directory.
 */
export function resolveDependencyUpgradePlan(projectRoot: string): DependencyUpgradePlan {
  if (existsSync(join(projectRoot, 'pantry.lock'))) {
    return {
      installer: 'pantry',
      command: ['pantry', 'update'],
      reason: 'Detected pantry.lock in project root',
    }
  }
  return {
    installer: 'bun',
    command: ['bun', 'update'],
    reason: 'Using Bun workspace dependency updater',
  }
}
