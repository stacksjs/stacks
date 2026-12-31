import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { statfs } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import process from 'node:process'

export type DoctorCheckStatus = 'pass' | 'warn' | 'fail'

export interface DoctorCheckResult {
  readonly name: string
  readonly status: DoctorCheckStatus
  readonly message: string
}

const KNOWN_PLACEHOLDER_APP_KEYS = new Set([
  'changeme',
  'secret',
  'your-app-key',
  'your_app_key',
  'base64:',
  'placeholder',
  'replace-me',
  'replace_me',
  'app_key',
  'default',
  'test',
  'password',
  '1234567890',
])

/**
 * Parse `KEY=value` pairs out of a `.env` file, handling comments, blank lines,
 * `export ` prefixes, quoted values (including multiline encrypted blobs), and
 * inline comments on unquoted values.
 */
export function parseEnvKeyMap(content: string): Record<string, string> {
  const values: Record<string, string> = {}
  const assignment = /^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/i
  const lines = content.split(/\r?\n/)

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#'))
      continue

    const match = line.match(assignment)
    if (!match)
      continue

    const key = match[1]!
    let raw = match[2]!.trim()

    const quote = raw[0] === '"' || raw[0] === '\'' ? raw[0] : undefined

    if (quote) {
      raw = raw.slice(1)

      while (!raw.endsWith(quote) && i + 1 < lines.length) {
        i++
        raw += lines[i]
      }

      raw = raw.endsWith(quote) ? raw.slice(0, -1) : raw
    }
    else {
      raw = raw.replace(/\s+#.*$/, '').trim()
    }

    values[key] = raw
  }

  return values
}

export interface EnvDiffSummary {
  readonly examplePath: string
  readonly envPath: string
  readonly exampleExists: boolean
  readonly envExists: boolean
  readonly missing: readonly string[]
  readonly extra: readonly string[]
  readonly empty: readonly string[]
  readonly matching: readonly string[]
  readonly inSync: boolean
}

export interface EnvDiffInput {
  readonly cwd?: string
  readonly examplePath?: string
  readonly envPath?: string
  readonly exampleContent?: string
  readonly envContent?: string
}

/**
 * Compare `.env` against `.env.example` and report key names & statuses ONLY.
 * Secret values are never included in the returned structure.
 */
export function diffEnvFiles(options: EnvDiffInput = {}): EnvDiffSummary {
  const cwd = options.cwd ?? process.cwd()
  const examplePath = resolve(cwd, options.examplePath ?? '.env.example')
  const envPath = resolve(cwd, options.envPath ?? '.env')

  const exampleExists = options.exampleContent !== undefined ? true : existsSync(examplePath)
  const envExists = options.envContent !== undefined ? true : existsSync(envPath)

  const exampleRaw = options.exampleContent !== undefined
    ? options.exampleContent
    : (exampleExists ? readFileSync(examplePath, 'utf8') : '')
  const envRaw = options.envContent !== undefined
    ? options.envContent
    : (envExists ? readFileSync(envPath, 'utf8') : '')

  const exampleMap = parseEnvKeyMap(exampleRaw)
  const envMap = parseEnvKeyMap(envRaw)

  const exampleKeys = Object.keys(exampleMap).sort()
  const envKeys = Object.keys(envMap).sort()
  const exampleSet = new Set(exampleKeys)
  const envSet = new Set(envKeys)

  const missing: string[] = []
  const empty: string[] = []
  const matching: string[] = []

  for (const key of exampleKeys) {
    if (!envSet.has(key)) {
      missing.push(key)
      continue
    }

    const val = (envMap[key] ?? '').trim()
    if (val.length === 0)
      empty.push(key)
    else
      matching.push(key)
  }

  const extra: string[] = []

  for (const key of envKeys) {
    if (!exampleSet.has(key)) {
      extra.push(key)
      const val = (envMap[key] ?? '').trim()
      if (val.length === 0)
        empty.push(key)
    }
  }

  empty.sort()

  return {
    examplePath,
    envPath,
    exampleExists,
    envExists,
    missing,
    extra,
    empty,
    matching,
    inSync: exampleExists && envExists && missing.length === 0 && empty.length === 0,
  }
}

/**
 * 1. `.env` vs `.env.example` parity check.
 * Warns on keys declared in `.env.example` that are missing from `.env`, and
 * notes extra undocumented keys (in verbose/info detail) without ever printing values.
 */
export function checkEnvParity(options: EnvDiffInput & { readonly verbose?: boolean } = {}): DoctorCheckResult {
  const diff = diffEnvFiles(options)

  if (!diff.exampleExists) {
    return {
      name: '.env parity',
      status: 'pass',
      message: 'No .env.example found (skipped)',
    }
  }

  const totalExample = diff.missing.length + diff.matching.length + diff.empty.filter(k => !diff.extra.includes(k)).length

  if (!diff.envExists) {
    return {
      name: '.env parity',
      status: 'warn',
      message: `.env is missing (${totalExample} key(s) declared in .env.example). Copy .env.example to .env.`,
    }
  }

  if (diff.missing.length > 0) {
    const sample = diff.missing.slice(0, 8).join(', ')
    const more = diff.missing.length > 8 ? ` (+${diff.missing.length - 8} more)` : ''
    const extraNote = diff.extra.length > 0 ? `; ${diff.extra.length} extra key(s) not in .env.example` : ''
    return {
      name: '.env parity',
      status: 'warn',
      message: `${diff.missing.length} key(s) from .env.example missing in .env: ${sample}${more}${extraNote}. Run \`./buddy env:diff\`.`,
    }
  }

  if (diff.extra.length > 0) {
    const extraList = options.verbose
      ? `: ${diff.extra.slice(0, 10).join(', ')}${diff.extra.length > 10 ? ` (+${diff.extra.length - 10} more)` : ''}`
      : ''
    return {
      name: '.env parity',
      status: 'pass',
      message: `All ${totalExample} .env.example key(s) present (${diff.extra.length} extra undocumented key(s)${extraList})`,
    }
  }

  return {
    name: '.env parity',
    status: 'pass',
    message: `In sync with .env.example (${totalExample} key(s))`,
  }
}

/**
 * 2. APP_KEY strength and byte-entropy check (runs outside `--production` too).
 * Warns outside production and fails in production when APP_KEY is a known
 * placeholder, too short, or has low byte entropy (<16 unique bytes after base64 decode).
 */
export function checkAppKeyEntropy(
  appKey: string | undefined,
  options: { readonly production?: boolean } = {},
): DoctorCheckResult {
  const raw = (appKey ?? '').trim()
  if (!raw) {
    return {
      name: 'APP_KEY',
      status: 'fail',
      message: 'Not set - features that depend on it (encrypted columns, signed URLs, env decryption) will refuse to run. Run `buddy key:generate`.',
    }
  }

  const badStatus: DoctorCheckStatus = options.production ? 'fail' : 'warn'
  const lower = raw.toLowerCase()
  const isBase64 = lower.startsWith('base64:')
  const body = isBase64 ? raw.slice(7).trim() : raw

  if (
    KNOWN_PLACEHOLDER_APP_KEYS.has(lower)
    || KNOWN_PLACEHOLDER_APP_KEYS.has(body.toLowerCase())
    || (isBase64 && body.length === 0)
  ) {
    return {
      name: 'APP_KEY',
      status: badStatus,
      message: 'APP_KEY appears to be a placeholder value. Run `buddy key:generate` to generate a cryptographically random key.',
    }
  }

  const bytes = isBase64 ? Buffer.from(body, 'base64') : Buffer.from(raw, 'utf8')
  const uniqueBytes = new Set(bytes).size

  if (isBase64 && bytes.length < 16) {
    return {
      name: 'APP_KEY',
      status: badStatus,
      message: `APP_KEY decodes to only ${bytes.length} byte(s) (≥16 bytes required). Run \`buddy key:generate\`.`,
    }
  }

  if (!isBase64 && raw.length < 32) {
    return {
      name: 'APP_KEY',
      status: badStatus,
      message: `Set but short (${raw.length} chars; ≥32 recommended). Run \`buddy key:generate\`.`,
    }
  }

  if (uniqueBytes < 16) {
    return {
      name: 'APP_KEY',
      status: badStatus,
      message: `APP_KEY has low entropy (${uniqueBytes} unique byte(s); ≥16 required). Run \`buddy key:generate\`.`,
    }
  }

  return {
    name: 'APP_KEY',
    status: 'pass',
    message: `Strong key configured (${uniqueBytes} unique bytes)`,
  }
}

export interface MigrationLedgerAuditLike {
  readonly supported: boolean
  readonly entries: readonly unknown[]
  readonly drift: boolean
  readonly counts: {
    readonly applied: number
    readonly pending: number
    readonly stranded: number
    readonly partial: number
    readonly reverted: number
  }
  readonly orphans: readonly unknown[]
}

/**
 * 3. Evaluate `auditMigrationLedger()` output, surfacing pending unapplied
 * migrations as an actionable warning rather than silently passing.
 */
export function evaluateMigrationLedgerCheck(result: MigrationLedgerAuditLike): DoctorCheckResult {
  if (!result.supported) {
    return {
      name: 'Migration ledger',
      status: 'pass',
      message: 'Dialect not audited (skipped)',
    }
  }

  if (result.entries.length === 0) {
    return {
      name: 'Migration ledger',
      status: 'pass',
      message: 'No migration files',
    }
  }

  const { counts, orphans } = result

  if (result.drift) {
    const parts: string[] = []
    if (counts.stranded > 0) parts.push(`${counts.stranded} applied but unrecorded (would re-run)`)
    if (counts.partial > 0) parts.push(`${counts.partial} half-applied`)
    if (counts.reverted > 0) parts.push(`${counts.reverted} recorded but missing from the schema`)
    if (orphans.length > 0) parts.push(`${orphans.length} ledger row(s) with no file on disk`)

    const needsReapply = counts.reverted + counts.partial
    const repair = needsReapply > 0
      ? `\`buddy migrate:status --reconcile\` cannot repair ${needsReapply} of these - it never runs migration SQL, so it skips anything the schema is missing. Those need re-applying: \`buddy migrate:fresh\` (rebuilds from the corpus, RESETS DATA), or restore the database and re-run the missing files by hand.`
      : `Repair with \`buddy migrate:status --reconcile\`.`

    return {
      name: 'Migration ledger',
      status: 'fail',
      message: `Migration ledger has drifted: ${parts.join(', ')}. Inspect with \`buddy migrate:status\`. ${repair}`,
    }
  }

  if (counts.pending > 0) {
    return {
      name: 'Migration ledger',
      status: 'warn',
      message: `${counts.pending} pending migration${counts.pending === 1 ? '' : 's'} — run \`./buddy migrate\``,
    }
  }

  return {
    name: 'Migration ledger',
    status: 'pass',
    message: `${result.entries.length} migrations, ledger consistent with the schema`,
  }
}

function collectModelFiles(dir: string, acc: Array<{ path: string, mtimeMs: number }> = []): Array<{ path: string, mtimeMs: number }> {
  if (!existsSync(dir))
    return acc

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)

    if (entry.isDirectory()) {
      collectModelFiles(full, acc)
      continue
    }

    if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts') || entry.name.endsWith('.d.ts') || entry.name === 'index.ts')
      continue

    try {
      const stat = statSync(full)
      acc.push({ path: full, mtimeMs: stat.mtimeMs })
    }
    catch {
      // File disappeared during scan; ignore.
    }
  }

  return acc
}

export interface ModelSnapshotCheckOptions {
  readonly cwd?: string
  readonly modelsDir?: string
  readonly databaseDir?: string
}

/**
 * 4. Stale model snapshot / ungenerated migrations check.
 * Compares `app/Models/*.ts` modification times against `database/model-snapshot.*.json`
 * and warns when models changed after the latest snapshot without regenerating migrations.
 */
export function checkModelSnapshotFreshness(options: ModelSnapshotCheckOptions = {}): DoctorCheckResult {
  const cwd = options.cwd ?? process.cwd()
  const modelsDir = options.modelsDir ? resolve(cwd, options.modelsDir) : resolve(cwd, 'app', 'Models')
  const databaseDir = options.databaseDir ? resolve(cwd, options.databaseDir) : resolve(cwd, 'database')

  const modelFiles = collectModelFiles(modelsDir)
  if (modelFiles.length === 0) {
    return {
      name: 'Model snapshots',
      status: 'pass',
      message: 'No app/Models/*.ts files (skipped)',
    }
  }

  const snapshots: Array<{ name: string, mtimeMs: number }> = []

  if (existsSync(databaseDir)) {
    for (const entry of readdirSync(databaseDir, { withFileTypes: true })) {
      if (!entry.isFile())
        continue
      if (!/^model-snapshot(?:\.[a-z0-9_-]+)?\.json$/i.test(entry.name))
        continue

      try {
        snapshots.push({ name: entry.name, mtimeMs: statSync(join(databaseDir, entry.name)).mtimeMs })
      }
      catch {
        // Ignore unreadable snapshot entries
      }
    }
  }

  if (snapshots.length === 0) {
    return {
      name: 'Model snapshots',
      status: 'warn',
      message: `${modelFiles.length} model file(s) in app/Models/ but no database/model-snapshot.*.json found — run \`./buddy generate:migrations\``,
    }
  }

  const latestSnapshotMtime = Math.max(...snapshots.map(s => s.mtimeMs))
  const staleModels = modelFiles
    .filter(model => model.mtimeMs > latestSnapshotMtime)
    .map(model => relative(modelsDir, model.path))
    .sort()

  if (staleModels.length > 0) {
    const sample = staleModels.slice(0, 5).join(', ')
    const more = staleModels.length > 5 ? ` (+${staleModels.length - 5} more)` : ''
    return {
      name: 'Model snapshots',
      status: 'warn',
      message: `${staleModels.length} model(s) modified after latest snapshot (${sample}${more}) — run \`./buddy generate:migrations\``,
    }
  }

  return {
    name: 'Model snapshots',
    status: 'pass',
    message: `Model snapshots up to date (${modelFiles.length} model file(s))`,
  }
}

export interface StatFsLike {
  readonly blocks: number
  readonly bavail: number
  readonly bsize: number
}

export interface DiskSpaceCheckOptions {
  readonly path?: string
  readonly warnPercent?: number
  readonly failPercent?: number
  readonly getStatfs?: (targetPath: string) => Promise<StatFsLike> | StatFsLike
}

/**
 * 5. Disk space check via `statfs` (warns at >=90% used, fails at >=98% used,
 * matching `@stacksjs/health`'s `DiskSpaceCheck`).
 */
export async function checkDiskSpace(options: DiskSpaceCheckOptions = {}): Promise<DoctorCheckResult> {
  const targetPath = options.path ?? process.cwd()
  const warnPercent = options.warnPercent ?? 90
  const failPercent = options.failPercent ?? 98

  try {
    const stats = options.getStatfs
      ? await options.getStatfs(targetPath)
      : await statfs(targetPath)

    const blocks = Number(stats.blocks)
    const bavail = Number(stats.bavail)
    const bsize = Number(stats.bsize)

    if (!Number.isFinite(blocks) || blocks <= 0) {
      return {
        name: 'Disk space',
        status: 'warn',
        message: 'Could not determine filesystem capacity',
      }
    }

    const usedBlocks = Math.max(0, blocks - Math.max(0, bavail))
    const usedPercent = Math.round((usedBlocks / blocks) * 1000) / 10
    const freeGb = ((Math.max(0, bavail) * bsize) / (1024 ** 3)).toFixed(1)
    const totalGb = ((blocks * bsize) / (1024 ** 3)).toFixed(1)
    const summary = `${usedPercent}% used (${freeGb} GB free of ${totalGb} GB)`

    if (usedPercent >= failPercent) {
      return {
        name: 'Disk space',
        status: 'fail',
        message: `Critically low disk space: ${summary} (threshold: ≥${failPercent}%)`,
      }
    }

    if (usedPercent >= warnPercent) {
      return {
        name: 'Disk space',
        status: 'warn',
        message: `Disk usage high: ${summary} (threshold: ≥${warnPercent}%)`,
      }
    }

    return {
      name: 'Disk space',
      status: 'pass',
      message: summary,
    }
  }
  catch (err) {
    return {
      name: 'Disk space',
      status: 'warn',
      message: `Could not inspect disk space: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

export interface ConfigValidationIssueLike {
  readonly path: string
  readonly message: string
}

export interface ConfigValidationCheckOptions {
  readonly config?: Record<string, unknown>
  readonly validate?: (cfg: Record<string, unknown>) => ConfigValidationIssueLike[]
}

/**
 * 6. Configuration validation check powered by `validateConfig()` from `@stacksjs/config`.
 */
export async function checkConfigValidity(options: ConfigValidationCheckOptions = {}): Promise<DoctorCheckResult> {
  try {
    let issues: ConfigValidationIssueLike[]

    if (options.validate && options.config) {
      issues = options.validate(options.config)
    }
    else {
      const configModule = await import('@stacksjs/config')
      const targetConfig = (options.config ?? configModule.config) as Record<string, unknown>
      const validator = options.validate ?? (configModule.validateConfig as (cfg: Record<string, unknown>) => ConfigValidationIssueLike[])
      issues = validator(targetConfig)
    }

    if (issues.length === 0) {
      return {
        name: 'Config validation',
        status: 'pass',
        message: 'All configuration drivers and sections are valid',
      }
    }

    const sample = issues.slice(0, 5).map(issue => `${issue.path}: ${issue.message}`).join('; ')
    const more = issues.length > 5 ? ` (+${issues.length - 5} more)` : ''
    return {
      name: 'Config validation',
      status: 'fail',
      message: `${issues.length} invalid configuration setting(s): ${sample}${more}`,
    }
  }
  catch (err) {
    return {
      name: 'Config validation',
      status: 'warn',
      message: `Could not validate configuration: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

export interface RouteHygieneOptions {
  readonly cwd?: string
  /** Inline handler bodies longer than this many lines are flagged for extraction into `app/Actions/`. Default: 6. */
  readonly maxInlineLines?: number
}

/**
 * 7. Route file hygiene check: verifies that `routes/*.ts` stays declarative
 *    (1 route per line backed by `Actions/...`) instead of accumulating large
 *    inline business-logic handlers or relative `storage/framework/defaults` imports.
 */
export function checkRouteFileHygiene(options: RouteHygieneOptions = {}): DoctorCheckResult {
  const cwd = options.cwd ?? process.cwd()
  const maxInlineLines = options.maxInlineLines ?? 6
  const routesDir = resolve(cwd, 'routes')

  if (!existsSync(routesDir)) {
    return {
      name: 'Route hygiene',
      status: 'pass',
      message: 'No routes/ directory to inspect',
    }
  }

  const findings: string[] = []
  let files: string[]

  try {
    files = readdirSync(routesDir).filter(f => f.endsWith('.ts')).sort()
  }
  catch {
    return {
      name: 'Route hygiene',
      status: 'warn',
      message: 'Could not read routes/ directory',
    }
  }

  for (const file of files) {
    const fullPath = join(routesDir, file)
    let content: string

    try {
      content = readFileSync(fullPath, 'utf8')
    }
    catch {
      continue
    }

    if (/\.\.\/storage\/framework\/defaults\b/.test(content))
      findings.push(`routes/${file}: uses relative storage/framework/defaults import (use @stacksjs/defaults/*)`)

    // Flag dead commented-only scaffold route files (e.g. leftover routes/users.ts),
    // but allow canonical placeholder entrypoints like routes/api.ts.
    if (file !== 'api.ts') {
      const stripped = content
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .split(/\r?\n/)
        .map(l => l.replace(/\/\/.*$/, '').trim())
        .filter(Boolean)

      if (stripped.length === 0) {
        findings.push(`routes/${file}: commented-only scaffold file — remove if unused`)
        continue
      }
    }

    // Detect multi-line inline route handlers: `route.<method>(..., (req) => { ... })`
    const lines = content.split(/\r?\n/)
    let inlineBlocks = 0

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!
      if (!/^\s*route\.(?:get|post|put|patch|delete|options|any|match)\s*\(/.test(line))
        continue
      if (!/=>\s*\{|\bfunction\s*\(/.test(line))
        continue

      let depth = 0
      let started = false
      let endLine = i

      for (let j = i; j < lines.length; j++) {
        for (const ch of lines[j]!) {
          if (ch === '{') {
            depth++
            started = true
          }
          else if (ch === '}') {
            depth--
          }
        }

        endLine = j
        if (started && depth <= 0)
          break
      }

      const span = endLine - i + 1
      if (span > maxInlineLines)
        inlineBlocks++
    }

    if (inlineBlocks > 0)
      findings.push(`routes/${file}: ${inlineBlocks} multi-line inline handler(s) — move logic to app/Actions/ (or run \`./buddy lint:fix routes/${file}\`) and register 1 route per line`)

    // Detect public auth/password POST routes with no declarative rate limit or throttle middleware.
    const unthrottledAuth: string[] = []

    for (const rawLine of lines) {
      const m = /^\s*route\.post\s*\(\s*['"]((?:\/api)?(?:\/auth)?\/(?:login|register|forgot|reset|password\/forgot|password\/reset|verify-two-factor-login|cli\/connect))['"]/.exec(rawLine)
      if (!m)
        continue

      if (!/\.rateLimit\s*\(|throttle|signin-limits/.test(rawLine))
        unthrottledAuth.push(m[1]!)
    }

    if (unthrottledAuth.length > 0)
      findings.push(`routes/${file}: unthrottled public auth route(s) (${unthrottledAuth.join(', ')}) — chain .rateLimit(...) or throttle middleware`)
  }

  // Also check app/Routes.ts for relative storage/framework/defaults imports.
  const appRoutesPath = resolve(cwd, 'app/Routes.ts')

  if (existsSync(appRoutesPath)) {
    try {
      const appRoutesContent = readFileSync(appRoutesPath, 'utf8')
      if (/(?:\.\.\/|\.\/)storage\/framework\/defaults\b/.test(appRoutesContent))
        findings.push('app/Routes.ts: uses relative storage/framework/defaults import (use @stacksjs/defaults/app/Routes.ts)')
    }
    catch {
      // ignore unreadable app/Routes.ts
    }
  }

  if (findings.length === 0) {
    return {
      name: 'Route hygiene',
      status: 'pass',
      message: `${files.length} route file(s) follow clean declarative Action registration`,
    }
  }

  const preview = findings.slice(0, 4).join('; ')
  const more = findings.length > 4 ? ` (+${findings.length - 4} more)` : ''
  return {
    name: 'Route hygiene',
    status: 'warn',
    message: `${preview}${more}`,
  }
}

export interface ProjectHygieneOptions {
  /** Project root directory. Defaults to `process.cwd()`. */
  readonly cwd?: string
}

/**
 * 8. Test setup hygiene: flags legacy `setupTestEnvironment()` calls in
 *    `tests/setup.ts` that should migrate to `await bootTestEnvironment()`.
 */
export function checkTestSetupHygiene(options: ProjectHygieneOptions = {}): DoctorCheckResult {
  const cwd = options.cwd ?? process.cwd()
  const setupPath = resolve(cwd, 'tests/setup.ts')

  if (!existsSync(setupPath)) {
    return {
      name: 'Test setup',
      status: 'pass',
      message: 'No tests/setup.ts found',
    }
  }

  let content: string

  try {
    content = readFileSync(setupPath, 'utf8')
  }
  catch {
    return {
      name: 'Test setup',
      status: 'warn',
      message: 'Could not read tests/setup.ts',
    }
  }

  if (/\bsetupTestEnvironment\s*\(/.test(content) && !/\bbootTestEnvironment\s*\(/.test(content)) {
    return {
      name: 'Test setup',
      status: 'warn',
      message: 'tests/setup.ts calls legacy setupTestEnvironment() — switch to `await bootTestEnvironment()` from `@stacksjs/testing` for auto-imports and disposable test DB isolation',
    }
  }

  return {
    name: 'Test setup',
    status: 'pass',
    message: 'tests/setup.ts uses modern test bootstrap',
  }
}

const BETTER_DX_BUNDLED_TOOLS = [
  'typescript',
  'pickier',
  'bun-plugin-dtsx',
  'bun-git-hooks',
  '@stacksjs/gitlint',
  'bunfig',
  '@types/bun',
] as const

/**
 * 9. Dependency hygiene: checks `package.json` and `bunfig.toml` against
 *    Stacks dependency rules (`better-dx` overlap in devDependencies,
 *    `catalog:` protocol, and `linker = "hoisted"` when using `better-dx`).
 */
export function checkDependencyHygiene(options: ProjectHygieneOptions = {}): DoctorCheckResult {
  const cwd = options.cwd ?? process.cwd()
  const pkgPath = resolve(cwd, 'package.json')

  if (!existsSync(pkgPath)) {
    return {
      name: 'Dependency hygiene',
      status: 'pass',
      message: 'No package.json found',
    }
  }

  let pkg: {
    name?: string
    description?: string
    author?: unknown
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
  }

  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  }
  catch {
    return {
      name: 'Dependency hygiene',
      status: 'warn',
      message: 'Could not parse package.json',
    }
  }

  const findings: string[] = []
  const deps = pkg.dependencies ?? {}
  const devDeps = pkg.devDependencies ?? {}

  if (pkg.description === 'Your project description' || pkg.author === 'your-name <your-email>')
    findings.push('package.json still contains scaffold placeholder metadata (description/author) — fill in real project metadata')

  for (const [sectionName, section] of [['dependencies', deps], ['devDependencies', devDeps]] as const) {
    const catalogKeys = Object.entries(section)
      .filter(([, value]) => typeof value === 'string' && value.startsWith('catalog:'))
      .map(([key]) => key)
    if (catalogKeys.length > 0)
      findings.push(`${sectionName} uses Bun catalog: protocol (${catalogKeys.join(', ')}) — declare explicit version ranges instead`)
  }

  const hasBetterDx = 'better-dx' in deps || 'better-dx' in devDeps

  if (hasBetterDx) {
    const overlaps = BETTER_DX_BUNDLED_TOOLS.filter(tool => tool in devDeps)
    if (overlaps.length > 0)
      findings.push(`devDependencies overlaps with better-dx (${overlaps.join(', ')}) — remove duplicate dev entries`)

    const bunfigPath = resolve(cwd, 'bunfig.toml')

    if (existsSync(bunfigPath)) {
      try {
        const bunfig = readFileSync(bunfigPath, 'utf8')
        if (!/\blinker\s*=\s*["']hoisted["']/.test(bunfig))
          findings.push('bunfig.toml should set `linker = "hoisted"` when using better-dx')
      }
      catch {
        // ignore unreadable bunfig.toml
      }
    }
  }

  if (findings.length === 0) {
    return {
      name: 'Dependency hygiene',
      status: 'pass',
      message: 'package.json and bunfig.toml follow Stacks dependency conventions',
    }
  }

  return {
    name: 'Dependency hygiene',
    status: 'warn',
    message: findings.join('; '),
  }
}

/**
 * 10. Native shim duplication check: warns when `app/Support/` or
 *     `resources/data/` contains local shims that duplicate built-in Stacks
 *     modules (`@stacksjs/auth/cookie`, `@stacksjs/forms/spam`, `route.health()`,
 *     `@stacksjs/hq/connect-return`, `@stacksjs/security`).
 */
export function checkNativeShimDuplication(options: ProjectHygieneOptions = {}): DoctorCheckResult {
  const cwd = options.cwd ?? process.cwd()
  const findings: string[] = []

  const candidates: Array<{ relPath: string, detect: RegExp, nativeImport: RegExp, hint: string }> = [
    {
      relPath: 'app/Support/authCookie.ts',
      detect: /\bfunction\s+(?:buildAuthCookie|clearAuthCookie)\b/,
      nativeImport: /from\s+['"]@stacksjs\/auth\/cookie['"]/,
      hint: 'use `@stacksjs/auth/cookie` (`authCookie`, `clearAuthCookie`, `authCookieToken`)',
    },
    {
      relPath: 'app/Support/signup-guard.ts',
      detect: /\bfunction\s+nameContainsLink\b/,
      nativeImport: /from\s+['"]@stacksjs\/forms\/spam['"]/,
      hint: 'use `@stacksjs/forms/spam` (`nameContainsLink`, `checkSubmissionSpam`) + `.middleware(\'honeypot\')`',
    },
    {
      relPath: 'app/Support/health.ts',
      detect: /\bfunction\s+healthResponse\b/,
      nativeImport: /\broute\.health\s*\(/,
      hint: 'use native `route.health({ app, extra, aliasPaths })` from `@stacksjs/router`',
    },
    {
      relPath: 'resources/data/connect-return.ts',
      detect: /\bfunction\s+connectReturn\b/,
      nativeImport: /from\s+['"]@stacksjs\/hq\/connect-return['"]/,
      hint: 'import `connectPath`, `connectReturn`, `withConnectReturn` from `@stacksjs/hq/connect-return`',
    },
  ]

  for (const item of candidates) {
    const fullPath = resolve(cwd, item.relPath)
    if (!existsSync(fullPath))
      continue

    try {
      const raw = readFileSync(fullPath, 'utf8')
      const codeOnly = raw
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '')
      if (item.detect.test(codeOnly) && !item.nativeImport.test(codeOnly))
        findings.push(`${item.relPath} duplicates native Stacks API — ${item.hint}`)
    }
    catch {
      // ignore unreadable file
    }
  }

  if (findings.length === 0) {
    return {
      name: 'Native shims',
      status: 'pass',
      message: 'No duplicated framework shims found',
    }
  }

  return {
    name: 'Native shims',
    status: 'warn',
    message: findings.join('; '),
  }
}

/**
 * 11. Auto-imports parity check: verifies that every `@stacksjs/defaults/...`
 *     specifier in `storage/framework/auto-imports/*.ts` resolves to a file
 *     present in the installed `@stacksjs/defaults` package (or vendored
 *     `storage/framework/defaults`). Catches stale barrels after `stacks`
 *     upgrades that would otherwise break `bootTestEnvironment()` and server
 *     auto-imports with `Cannot find package '@stacksjs/defaults'`.
 */
export function checkAutoImportsParity(options: ProjectHygieneOptions = {}): DoctorCheckResult {
  const cwd = options.cwd ?? process.cwd()
  const autoImportsDir = resolve(cwd, 'storage/framework/auto-imports')

  if (!existsSync(autoImportsDir)) {
    return {
      name: 'Auto-imports parity',
      status: 'pass',
      message: 'No generated auto-imports directory to check',
    }
  }

  const defaultsRoots = [
    resolve(cwd, 'node_modules/@stacksjs/defaults'),
    resolve(cwd, 'storage/framework/defaults'),
  ].filter(root => existsSync(root))

  if (defaultsRoots.length === 0) {
    return {
      name: 'Auto-imports parity',
      status: 'pass',
      message: 'No @stacksjs/defaults root installed (skipped)',
    }
  }

  const broken: string[] = []
  let files: string[]

  try {
    files = readdirSync(autoImportsDir).filter(f => f.endsWith('.ts')).sort()
  }
  catch {
    return {
      name: 'Auto-imports parity',
      status: 'warn',
      message: 'Could not read storage/framework/auto-imports/',
    }
  }

  const specifierRe = /from\s+['"]@stacksjs\/defaults\/([^'"]+)['"]/g

  for (const file of files) {
    let content: string

    try {
      content = readFileSync(join(autoImportsDir, file), 'utf8')
    }
    catch {
      continue
    }

    for (const match of content.matchAll(specifierRe)) {
      const subPath = match[1]!
      const found = defaultsRoots.some(root => existsSync(join(root, subPath)))
      if (!found)
        broken.push(`${file} → @stacksjs/defaults/${subPath}`)
    }
  }

  if (broken.length === 0) {
    return {
      name: 'Auto-imports parity',
      status: 'pass',
      message: `${files.length} auto-import barrel(s) match installed @stacksjs/defaults`,
    }
  }

  const preview = broken.slice(0, 3).join('; ')
  const more = broken.length > 3 ? ` (+${broken.length - 3} more)` : ''
  return {
    name: 'Auto-imports parity',
    status: 'warn',
    message: `Stale auto-imports reference missing defaults (${preview}${more}) - run \`./buddy generate\``,
  }
}

/**
 * 12. Stale security-override check: detects app-level files copied from older
 *     framework scaffolds that shadow newer security fixes in
 *     `storage/framework/defaults/` (e.g. `app/Middleware/Auth.ts` calling
 *     `request.bearerToken()` instead of `parseBearerToken()`, unguarded
 *     operational job routes in `routes/buddy.ts`, or starter `@stacksjs.com`
 *     admin gate checks in `app/Gates.ts`).
 */
export function checkStaleSecurityOverrides(options: ProjectHygieneOptions = {}): DoctorCheckResult {
  const cwd = options.cwd ?? process.cwd()
  const stripComments = (raw: string) => raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '')

  const findings: string[] = []

  const authMiddlewarePath = resolve(cwd, 'app/Middleware/Auth.ts')

  if (existsSync(authMiddlewarePath)) {
    try {
      const code = stripComments(readFileSync(authMiddlewarePath, 'utf8'))
      if (/\brequest\.bearerToken\s*\(/.test(code) && !/\bparseBearerToken\b/.test(code))
        findings.push('app/Middleware/Auth.ts uses request.bearerToken() instead of parseBearerToken() and shadows the framework CSRF-bypass fix (remove the override or adopt parseBearerToken)')
    }
    catch {
      // ignore unreadable file
    }
  }

  const buddyRoutesPath = resolve(cwd, 'routes/buddy.ts')

  if (existsSync(buddyRoutesPath)) {
    try {
      const code = stripComments(readFileSync(buddyRoutesPath, 'utf8'))
      const hasOperationalRoutes = /['"]\/jobs\/\{id\}\/(?:retry|cancel)['"]/.test(code) || /['"]\/schedule['"]/.test(code)
      if (hasOperationalRoutes && !/\bmiddleware\b/.test(code))
        findings.push('routes/buddy.ts mounts operational job/schedule routes without route-level auth middleware')
    }
    catch {
      // ignore unreadable file
    }
  }

  const gatesPath = resolve(cwd, 'app/Gates.ts')

  if (existsSync(gatesPath)) {
    try {
      const code = stripComments(readFileSync(gatesPath, 'utf8'))
      if (/endsWith\s*\(\s*['"]@stacksjs\.com['"]\s*\)/.test(code))
        findings.push('app/Gates.ts still grants access-admin using the starter @stacksjs.com email suffix check')
    }
    catch {
      // ignore unreadable file
    }
  }

  if (findings.length === 0) {
    return {
      name: 'Security overrides',
      status: 'pass',
      message: 'No stale security-sensitive app overrides detected',
    }
  }

  return {
    name: 'Security overrides',
    status: 'warn',
    message: findings.join('; '),
  }
}
