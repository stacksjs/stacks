/**
 * The Pantry a release regenerates `pantry.lock` with.
 *
 * A release used to run whichever `pantry` came first on PATH. Lockfile output
 * differs between Pantry versions, so a release cut on a machine with an older
 * global install rewrote the lock CI validates with the declared one: v0.75.238
 * was cut with a global 0.11.80 against locks written by 0.11.103, put back the
 * ~800 entries the 0.11.103 workspace installer had dropped, and turned
 * `compile` red on main the moment it landed.
 *
 * The workspace already declares the toolchain: `ts-pantry`, the SDK that
 * ships with each Pantry release, in `@stacksjs/buddy`'s dependencies for the
 * framework and in the root manifest for an app. CI installs that same version.
 * A local release resolves its Pantry (`PANTRY_BIN`, else `pantry` on PATH),
 * asks it its version, and refuses before anything is bumped when the version
 * does not satisfy the declared range.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface PantryToolchainOptions {
  /** The project whose dependency installation or release will run. */
  cwd: string
  env?: Record<string, string | undefined>
  /** The executable already selected by the caller, relative to cwd if needed. */
  bin?: string
  /** A caller's own SDK declaration still applies when an app declares none. */
  required?: { range: string, file: string }
  timeoutMs?: number
  /** Publishers invoking bare `pantry` must check PATH and ignore PANTRY_BIN. */
  allowOverride?: boolean
  /** Runs `<bin> --version`; injectable for tests. */
  probe?: (bin: string) => { exitCode: number, stdout: string, missing?: boolean }
}

export type PantryToolchain
  = | { ok: true, bin: string, version: string, declared?: string, declaredIn?: string, /** Why PANTRY_BIN was not used. */ note?: string }
    | { ok: false, bin: string, message: string, missing?: boolean }

/** `pantry 0.11.103 (986749281)` → `0.11.103`. */
export function parsePantryVersion(output: string): string | undefined {
  return /\bpantry\s+v?(\d+\.\d+\.\d+(?:-[\w.]+)?)/i.exec(output)?.[1]
}

/**
 * The `ts-pantry` range this workspace declares, and the manifest it came from.
 * The framework declares it on `@stacksjs/buddy`, which runs Pantry; an app
 * declares it in its own manifest, if at all.
 */
export function declaredPantryRange(cwd: string): { range: string, file: string } | undefined {
  for (const file of ['storage/framework/core/buddy/package.json', 'package.json']) {
    const path = join(cwd, file)
    if (!existsSync(path))
      continue

    try {
      const manifest = JSON.parse(readFileSync(path, 'utf8')) as Record<string, Record<string, string> | undefined>
      const range = manifest.dependencies?.['ts-pantry'] ?? manifest.devDependencies?.['ts-pantry']
      if (range)
        return { range, file }
    }
    catch {
      // An unreadable manifest declares nothing; the next one may.
    }
  }

  return undefined
}

// Historical cache replay fixtures intentionally pin the older release they replay.
const WORKFLOW_PIN_EXCLUSIONS = new Set(['native-cache-replay.yml'])

/** Every active GitHub workflow must use the SDK's declared toolchain too. */
export function declaredPantryWorkflowVersions(cwd: string): Array<{ file: string, job: string, version: string }> {
  const versions: Array<{ file: string, job: string, version: string }> = []
  const workflowDir = join(cwd, '.github/workflows')
  if (!existsSync(workflowDir))
    return versions

  const files = readdirSync(workflowDir)
    .filter(name => (name.endsWith('.yml') || name.endsWith('.yaml')) && !WORKFLOW_PIN_EXCLUSIONS.has(name))
    .sort()

  for (const name of files) {
    const file = `.github/workflows/${name}`
    const workflow = Bun.YAML.parse(readFileSync(join(workflowDir, name), 'utf8')) as {
      jobs?: Record<string, { steps?: Array<{ uses?: string, with?: { version?: unknown } }> }>
    } | null

    for (const [job, config] of Object.entries(workflow?.jobs ?? {})) {
      for (const step of config.steps ?? []) {
        if (step.uses?.startsWith('pantry-pm/pantry/packages/action@'))
          versions.push({ file, job, version: String(step.with?.version ?? '') })
      }
    }
  }

  return versions
}

function probeVersion(bin: string, options: PantryToolchainOptions): { exitCode: number, stdout: string, missing?: boolean } {
  const env = options.env ?? process.env

  try {
    const result = Bun.spawnSync([bin, '--version'], { cwd: options.cwd, env, stdout: 'pipe', stderr: 'pipe', timeout: options.timeoutMs ?? 15_000 })
    return { exitCode: result.exitCode ?? 1, stdout: `${result.stdout.toString()}${result.stderr.toString()}` }
  }
  catch (error) {
    // An executable with a missing interpreter is broken, not an invitation to
    // acquire/replace it. A command that itself exits 127 is also not missing.
    const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT'
      && !Bun.which(bin, { cwd: options.cwd, PATH: env.PATH })
    return { exitCode: 127, stdout: '', missing }
  }
}

/** Check the actual executable against the caller's and project's SDK declarations. */
export function resolvePantryToolchain(options: PantryToolchainOptions): PantryToolchain {
  const env = options.env ?? process.env
  const allowOverride = options.allowOverride !== false
  // A PANTRY_BIN path that no longer exists (a deleted local build) is stale
  // shell state, not a choice: use the Pantry on PATH and say so. The version
  // checks below still decide whether that Pantry may run.
  const override = allowOverride ? env.PANTRY_BIN?.trim() : undefined
  const staleOverride = !options.bin && override?.includes('/') && !existsSync(override) ? override : undefined
  const bin = options.bin ?? ((!staleOverride && override) || 'pantry')
  const note = staleOverride ? `PANTRY_BIN (${staleOverride}) does not exist, so the Pantry on PATH was used.` : undefined
  const remedy = options.bin
    ? 'Select an executable that satisfies the declared range, then re-run.'
    : allowOverride
      ? 'Set PANTRY_BIN to a Pantry that satisfies the declared range (or put one first on PATH), then re-run.'
      : 'Install a Pantry that satisfies the declared range and put it first on PATH, then re-run.'
  const result = options.probe ? options.probe(bin) : probeVersion(bin, options)
  const version = result.exitCode === 0 ? parsePantryVersion(result.stdout) : undefined
  if (!version) {
    return {
      ok: false,
      bin,
      missing: result.missing === true,
      message: `Pantry refused: could not run \`${bin} --version\`, so the dependency toolchain is unknown. `
        + remedy,
    }
  }

  const declared = declaredPantryRange(options.cwd)
  const incompatible = [options.required, declared].find(requirement => requirement && !Bun.semver.satisfies(version, requirement.range))
  if (incompatible) {
    return {
      ok: false,
      bin,
      message: `Pantry refused before any file changed: \`${bin}\` is Pantry ${version}, but ${incompatible.file} declares ts-pantry ${incompatible.range}. `
        + 'A different Pantry writes a different pantry.lock than the one CI validates. '
        + remedy,
    }
  }

  if (declared?.file === 'storage/framework/core/buddy/package.json') {
    try {
      const pins = declaredPantryWorkflowVersions(options.cwd)
      const filePins: Array<{ file: string, job: string, pattern: RegExp }> = [
        { file: 'storage/framework/scripts/pantry-install', job: 'bootstrap', pattern: /PANTRY_VERSION:-([0-9.]+)/ },
        { file: 'bootstrap', job: 'bootstrap', pattern: /PANTRY_VERSION:-([0-9.]+)/ },
        { file: 'buddy', job: 'launcher', pattern: /PANTRY_VERSION:-([0-9.]+)/ },
        { file: 'storage/framework/core/buddy/src/commands/setup.ts', job: 'setup', pattern: /PINNED_PANTRY_VERSION\s*=\s*['"]([0-9.]+)['"]/ },
        { file: 'storage/framework/core/buddy/src/workflow-template.ts', job: 'workflow-template', pattern: /config\.pantry\s*\?\?\s*['"]([0-9.]+)['"]/ },
      ]

      for (const { file, job, pattern } of filePins) {
        const filePath = join(options.cwd, file)

        if (existsSync(filePath)) {
          pins.push({
            file,
            job,
            version: readFileSync(filePath, 'utf8').match(pattern)?.[1] ?? '',
          })
        }
      }

      const mismatches = pins
        .filter(pin => !/^\d+\.\d+\.\d+$/.test(pin.version) || !Bun.semver.satisfies(pin.version, declared.range))

      if (mismatches.length) return {
        ok: false,
        bin,
        message: `Release aborted before any file changed: Pantry toolchain pins do not satisfy ts-pantry ${declared.range}: `
          + mismatches.map(pin => `${pin.file} (${pin.job}): ${pin.version || 'missing version'}`).join('; ')
          + '. Update the pinned Pantry action and CLI together before releasing.',
      }
    }
    catch (error) {
      return { ok: false, bin, message: `Could not validate CI Pantry versions before release: ${error instanceof Error ? error.message : String(error)}` }
    }
  }

  const requirement = declared ?? options.required
  return { ok: true, bin, version, declared: requirement?.range, declaredIn: requirement?.file, ...(note ? { note } : {}) }
}
