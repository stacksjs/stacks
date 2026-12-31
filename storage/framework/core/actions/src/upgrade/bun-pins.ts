import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { detectDependencyInstaller, resolvePantryExecutable, type DependencyInstaller } from './framework-hooks'

export type { DependencyInstaller } from './framework-hooks'

export type BunPinKind = 'bun-version' | 'package-json-engine' | 'dockerfile-arg'

export interface BunPinChange {
  readonly kind: BunPinKind
  readonly file: string
  readonly from: string
  readonly to: string
}

export interface DependencyUpgradePlan {
  readonly installer: DependencyInstaller
  readonly command: readonly [string, ...string[]]
  readonly reason: string
}

export interface ResolveDependencyUpgradeOptions {
  readonly bunExecutable?: string
  readonly pantryExecutable?: string
  readonly env?: Record<string, string | undefined>
  readonly exists?: (path: string) => boolean
  readonly which?: (bin: string, pathEnv: string) => string | null
}

export interface DependencyUpgradeTargetOptions {
  readonly cwd?: string
  readonly project?: string | boolean
}

export interface DependencyUpgradeResult {
  readonly exitCode: number
  readonly plan: DependencyUpgradePlan
  readonly message?: string
}

export interface RunDependencyUpgradeOptions extends ResolveDependencyUpgradeOptions {
  readonly dryRun?: boolean
  readonly plan?: DependencyUpgradePlan
  readonly spawn?: (
    cmd: string[],
    options: { cwd: string, stdio: ['inherit', 'inherit', 'inherit'] },
  ) => { readonly exitCode: number | null, readonly signalCode?: string | null }
}

export interface ResolveBunReleaseOptions {
  readonly endpoint?: string
  readonly token?: string
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
}

export interface LockfileVerificationResult {
  readonly checked: boolean
  readonly ok: boolean
  readonly reason: string
  readonly exitCode: number
}

const DOCKER_BUN_ARG = /^([ \t]*[Aa][Rr][Gg][ \t]+BUN_VERSION=)(['"]?)(\d+\.\d+\.\d+)\2(?=\s|$)/gm
const STRICT_SEMVER_RE = /^v?(\d+\.\d+\.\d+)$/
const BUN_TAG_RE = /^bun-v(\d+\.\d+\.\d+)$/
const DEFAULT_BUN_RELEASE_ENDPOINT = 'https://api.github.com/repos/oven-sh/bun/releases/latest'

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
 * Resolve the latest stable Bun version from official GitHub release metadata.
 * Sends an authenticated Bearer header when GITHUB_TOKEN/GH_TOKEN (or an
 * explicit token) is available and rejects drafts, prereleases, or unexpected
 * tag formats.
 */
export async function resolveLatestStableBunVersion(
  options: ResolveBunReleaseOptions = {},
): Promise<string> {
  const endpoint = options.endpoint ?? DEFAULT_BUN_RELEASE_ENDPOINT
  const fetchImpl = options.fetchImpl ?? fetch
  const token = options.token ?? process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN
  const headers: Record<string, string> = {
    'Accept': 'application/vnd.github+json',
    'User-Agent': 'stacks-buddy-upgrade',
  }
  if (token)
    headers.Authorization = `Bearer ${token}`

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000)

  try {
    const response = await fetchImpl(endpoint, { headers, signal: controller.signal })
    if (!response.ok)
      throw new Error(`Failed to fetch Bun release metadata (HTTP ${response.status})`)

    const data = await response.json() as { tag_name?: unknown, prerelease?: unknown, draft?: unknown } | null
    if (!data || typeof data !== 'object')
      throw new Error('Unexpected Bun release metadata payload')
    if (data.draft === true || data.prerelease === true)
      throw new Error('Latest Bun release metadata points to a draft or prerelease')

    const tag = typeof data.tag_name === 'string' ? data.tag_name.trim() : ''
    const bunTagMatch = BUN_TAG_RE.exec(tag)
    const exact = parseExactBunVersion(bunTagMatch?.[1] ?? tag)
    if (!exact)
      throw new Error(`Unexpected Bun release tag "${tag}"`)

    return exact
  }
  finally {
    clearTimeout(timeout)
  }
}

/**
 * Verify that an application's `bun.lock` stays consistent and installable
 * after updating Bun runtime pins. Skips cleanly when no `bun.lock` exists.
 */
export function verifyBunLockfile(
  projectRoot: string,
  bunExecutable = 'bun',
): LockfileVerificationResult {
  if (!existsSync(join(projectRoot, 'bun.lock'))) {
    return {
      checked: false,
      ok: true,
      reason: 'No bun.lock present in project root',
      exitCode: 0,
    }
  }

  const proc = Bun.spawnSync([bunExecutable, 'install', '--frozen-lockfile', '--dry-run'], {
    cwd: projectRoot,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const output = `${proc.stdout.toString()}${proc.stderr.toString()}`.trim()
  return {
    checked: true,
    ok: proc.exitCode === 0,
    reason: proc.exitCode === 0 ? 'bun.lock verified with --frozen-lockfile --dry-run' : (output || `bun install exited ${proc.exitCode}`),
    exitCode: proc.exitCode ?? 1,
  }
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
      const pin = current?.match(/^((?:>=|=|\^|~)?\s*v?)\d+\.\d+\.\d+$/)

      if (pin && current !== undefined) {
        const nextSpec = `${pin[1]}${exact}`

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

    for (const match of content.matchAll(DOCKER_BUN_ARG)) {
      const from = match[3]!
      if (from !== exact)
        changes.push({ kind: 'dockerfile-arg', file: 'cloud/Dockerfile', from, to: exact })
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
  options: { readonly dryRun?: boolean, readonly verifyLockfile?: boolean } = {},
): readonly BunPinChange[] {
  const changes = planBunPinChanges(projectRoot, targetVersion)
  if (options.dryRun || changes.length === 0)
    return changes

  const written = new Map<string, { original: string, updated: string }>()

  try {
    for (const change of changes) {
      const path = join(projectRoot, change.file)
      // A multi-stage Dockerfile can have several pins in one file.
      if (written.has(path))
        continue

      const original = readFileSync(path, 'utf8')
      let updated = `${change.to}\n`

      if (change.kind === 'package-json-engine') {
        const pkg = JSON.parse(original) as { engines: Record<string, string> }
        pkg.engines.bun = change.to
        updated = JSON.stringify(pkg, null, 2) + (original.endsWith('\n') ? '\n' : '')
      }
      else if (change.kind === 'dockerfile-arg') {
        updated = original.replace(DOCKER_BUN_ARG, match => match.replace(/\d+\.\d+\.\d+/, change.to))
      }

      writeFileSync(path, updated)
      written.set(path, { original, updated })
    }

    if (options.verifyLockfile) {
      const verification = verifyBunLockfile(projectRoot)
      if (!verification.ok)
        throw new Error(`Lockfile verification failed after updating Bun pins: ${verification.reason}`)
    }
  }
  catch (error) {
    // Leave edits made by a concurrent writer during verification intact.
    for (const [path, { original, updated }] of written) {
      if (existsSync(path) && readFileSync(path, 'utf8') === updated)
        writeFileSync(path, original)
    }

    throw error
  }

  return changes
}

/**
 * Resolve the target project directory for `upgrade:dependencies`, preserving
 * explicit `--cwd` and `--project` boundaries (relative or absolute) without
 * applying a relative path more than once.
 */
export function resolveDependencyUpgradeTarget(
  options: DependencyUpgradeTargetOptions,
  fallbackRoot: string = process.cwd(),
): string {
  const baseRoot = options.cwd && String(options.cwd).trim()
    ? resolve(String(options.cwd).trim())
    : resolve(fallbackRoot)

  if (typeof options.project === 'string' && options.project.trim())
    return resolve(baseRoot, options.project.trim())

  return baseRoot
}

/**
 * Resolve the owning dependency installer command for a project directory,
 * reusing `detectDependencyInstaller` and `resolvePantryExecutable` from
 * `framework-hooks.ts`.
 */
export function resolveDependencyUpgradePlan(
  projectRoot: string,
  options: ResolveDependencyUpgradeOptions = {},
): DependencyUpgradePlan {
  const exists = options.exists ?? existsSync
  const env = options.env ?? process.env
  const which = options.which ?? ((bin: string, pathEnv: string) => Bun.which(bin, { PATH: pathEnv }))
  const installer = detectDependencyInstaller(exists(join(projectRoot, 'pantry.lock')))

  if (installer === 'pantry') {
    let executable: string

    if (options.pantryExecutable) {
      executable = options.pantryExecutable
    }
    else if (env.PANTRY_BIN && exists(env.PANTRY_BIN)) {
      executable = env.PANTRY_BIN
    }
    else if (exists(join(projectRoot, 'pantry', '.bin', 'pantry'))) {
      executable = join(projectRoot, 'pantry', '.bin', 'pantry')
    }
    else if (which('pantry', env.PATH ?? '')) {
      executable = 'pantry'
    }
    else {
      const home = env.HOME || homedir()
      executable = resolvePantryExecutable([
        join(home, '.local', 'bin', 'pantry'),
        env.XDG_DATA_HOME ? join(env.XDG_DATA_HOME, 'pantry', 'global', 'bin', 'pantry') : '',
        join(home, '.local', 'share', 'pantry', 'global', 'bin', 'pantry'),
      ], exists)
    }

    return {
      installer: 'pantry',
      command: [executable, 'update'],
      reason: 'Detected pantry.lock in project root',
    }
  }

  return {
    installer: 'bun',
    command: [options.bunExecutable ?? 'bun', 'update'],
    reason: 'Using Bun workspace dependency updater',
  }
}

/**
 * Execute (or preview) the native dependency-upgrade operation for a project
 * directory, propagating real nonzero exit codes and spawn errors explicitly.
 */
export function runDependencyUpgrade(
  projectRoot: string,
  options: RunDependencyUpgradeOptions = {},
): DependencyUpgradeResult {
  const exists = options.exists ?? existsSync
  const plan = options.plan ?? resolveDependencyUpgradePlan(projectRoot, options)

  if (!exists(projectRoot)) {
    return {
      exitCode: 1,
      plan,
      message: `Target project directory does not exist: ${projectRoot}`,
    }
  }

  if (options.dryRun) {
    return {
      exitCode: 0,
      plan,
      message: `DRY RUN: Would run \`${plan.command.join(' ')}\` in ${projectRoot} (${plan.reason}). No changes were made.`,
    }
  }

  const spawn = options.spawn ?? ((cmd, spawnOptions) => Bun.spawnSync(cmd, spawnOptions))

  try {
    const proc = spawn([...plan.command], {
      cwd: projectRoot,
      stdio: ['inherit', 'inherit', 'inherit'],
    })

    if (proc.exitCode === 0 && !proc.signalCode) {
      return { exitCode: 0, plan }
    }

    const exitCode = typeof proc.exitCode === 'number' && proc.exitCode > 0 ? proc.exitCode : 1
    const detail = proc.signalCode
      ? `terminated by signal ${proc.signalCode}`
      : `exited with code ${exitCode}`

    return {
      exitCode,
      plan,
      message: `Dependency upgrade command \`${plan.command.join(' ')}\` failed (${detail}).`,
    }
  }
  catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return {
      exitCode: 1,
      plan,
      message: `Failed to launch dependency upgrade command \`${plan.command.join(' ')}\`: ${detail}`,
    }
  }
}
