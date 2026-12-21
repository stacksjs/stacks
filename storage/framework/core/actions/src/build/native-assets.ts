import { createHash } from 'node:crypto'
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import process from 'node:process'

/**
 * Top-level names owned by Craft or Stacks inside a target's native resource
 * root (`Contents/Resources` on macOS, `dist/` on iOS, `app/src/main/assets/`
 * on Android). Declaring a user asset with one of these names would clobber
 * framework-owned runtime bundles or manifests.
 */
export const RESERVED_NATIVE_ASSET_NAMES: ReadonlySet<string> = new Set([
  'AppIcon.icns',
  'NativeFonts',
  'PrivacyInfo.xcprivacy',
  'craft-app.json',
  'craft-icons.json',
  'craft.config.json',
  'desktop-agent.json',
  'index.html',
  'native-screen.js',
  'native-screens',
  'stacks-native-assets.json',
  'web',
])

/** Private keys, keystores, and local env files must never be bundled into native apps. */
export const FORBIDDEN_NATIVE_ASSET_PATTERN: RegExp = /(?:^|\/)(?:\.env(?:\.keys(?:\.[^/]+)?|\.local|\.[^/]+\.local)?|id_(?:rsa|dsa|ecdsa|ed25519))$|\.(?:p8|p12|pfx|jks|keystore)$/i

export interface NativeAssetEntry {
  /** POSIX path relative to the target's native asset root (`sprites/knight.png`). */
  path: string
  bytes: number
  sha256: string
}

export interface StageNativeAssetsOptions {
  /** Application project root; all source paths must resolve within it. */
  root: string
  /** Target asset directory (`<ios>/dist`, `<android>/app/src/main/assets`, or `<app>/Contents/Resources`). */
  destination: string
  /** Map of relative destination path -> project-relative source file or directory. */
  assets?: Record<string, string>
  /** Config label used in error messages (e.g. `ios.nativeAssets`). */
  label?: string
  /** Optional manifest path used to prune stale assets removed between builds. */
  manifestFile?: string
  /** Optional AbortSignal for cooperative cancellation and temp cleanup. */
  signal?: AbortSignal
}

export function isAllowedNativeAssetPath(sourcePath: string): boolean {
  return !FORBIDDEN_NATIVE_ASSET_PATTERN.test(sourcePath.replace(/\\/g, '/'))
}

function createAbortError(message: string): Error {
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

function checkAborted(signal: AbortSignal | undefined, phase: string): void {
  if (signal?.aborted)
    throw createAbortError(`Native asset staging cancelled (${phase})`)
}

/** Validate a `nativeAssets` map before touching disk. */
export function validateNativeAssets(assets: Record<string, string> | undefined, label = 'nativeAssets'): string[] {
  if (!assets) return []
  const errors: string[] = []
  for (const [name, source] of Object.entries(assets)) {
    if (!name || name.includes('\\') || name.includes('\0') || name.startsWith('/') || name.endsWith('/')) {
      errors.push(`${label}: "${name}" must be a clean relative POSIX path without leading/trailing slashes`)
      continue
    }
    const segments = name.split('/')
    if (segments.some(seg => !seg || seg === '.' || seg === '..' || seg.startsWith('.') || !/^[\w-][\w.-]*$/.test(seg))) {
      errors.push(`${label}: "${name}" contains an invalid or hidden path segment`)
      continue
    }
    if (RESERVED_NATIVE_ASSET_NAMES.has(segments[0]!)) {
      errors.push(`${label}: "${name}" collides with framework-owned resource "${segments[0]}"`)
      continue
    }
    if (!isAllowedNativeAssetPath(name)) {
      errors.push(`${label}: "${name}" names a private key or local env file that cannot be bundled`)
      continue
    }
    if (typeof source !== 'string' || !source.trim()) {
      errors.push(`${label}.${name} must be a non-empty project-relative path`)
    }
  }
  return errors
}

/** Merge shared `MobileConfig.nativeAssets` with a platform override map. */
export function resolveNativeAssets(
  shared: Record<string, string> | undefined,
  platform: Record<string, string> | undefined,
): Record<string, string> | undefined {
  const merged: Record<string, string> = {}
  for (const [key, value] of Object.entries(shared ?? {})) {
    if (value !== undefined && value !== '')
      merged[key] = value
  }
  for (const [key, value] of Object.entries(platform ?? {})) {
    if (value === '')
      delete merged[key]
    else if (value !== undefined)
      merged[key] = value
  }
  return Object.keys(merged).length > 0 ? merged : undefined
}

function assertSourceWithinRoot(rootReal: string, source: string, label: string, signal?: AbortSignal): void {
  checkAborted(signal, 'validating asset boundaries')
  const resolvedReal = realpathSync(source)
  if (resolvedReal !== rootReal && !resolvedReal.startsWith(`${rootReal}${sep}`))
    throw new Error(`${label} escapes the project root: ${source}`)
  const stat = lstatSync(resolvedReal)
  if (stat.isDirectory()) {
    for (const entry of readdirSync(resolvedReal).sort()) {
      const child = join(resolvedReal, entry)
      if (!isAllowedNativeAssetPath(child)) continue
      assertSourceWithinRoot(rootReal, child, `${label}/${entry}`, signal)
    }
  }
}

function ensureReadableTree(target: string): void {
  if (process.platform === 'win32') return
  const stat = lstatSync(target)
  if (stat.isSymbolicLink()) return
  if (stat.isDirectory()) {
    chmodSync(target, 0o755)
    for (const entry of readdirSync(target))
      ensureReadableTree(join(target, entry))
    return
  }
  if (stat.isFile())
    chmodSync(target, (stat.mode & 0o111) !== 0 ? 0o755 : 0o644)
}

function collectAssetEntries(baseDir: string, target: string, entries: NativeAssetEntry[], signal?: AbortSignal): void {
  checkAborted(signal, 'hashing staged assets')
  const stat = lstatSync(target)
  if (stat.isSymbolicLink()) return
  if (stat.isDirectory()) {
    for (const entry of readdirSync(target).sort())
      collectAssetEntries(baseDir, join(target, entry), entries, signal)
    return
  }
  if (stat.isFile()) {
    const content = readFileSync(target)
    entries.push({
      path: relative(baseDir, target).replace(/\\/g, '/'),
      bytes: content.byteLength,
      sha256: createHash('sha256').update(content).digest('hex'),
    })
  }
}

interface PreviousAssetManifest {
  keys?: string[]
}

function readPreviousManifestKeys(manifestFile: string | undefined): string[] {
  if (!manifestFile || !existsSync(manifestFile)) return []
  try {
    const parsed = JSON.parse(readFileSync(manifestFile, 'utf8')) as PreviousAssetManifest
    return Array.isArray(parsed.keys) ? parsed.keys.filter((key): key is string => typeof key === 'string') : []
  }
  catch {
    return []
  }
}

/**
 * Stage declared native assets into `destination` with secret/symlink checks,
 * stale-asset pruning on repeated builds, cooperative AbortSignal support, and
 * deterministic SHA-256 inventory output.
 */
export function stageNativeAssets(options: StageNativeAssetsOptions): NativeAssetEntry[] {
  const { root, destination, assets, label = 'nativeAssets', manifestFile, signal } = options
  checkAborted(signal, 'before staging')

  const errors = validateNativeAssets(assets, label)
  if (errors.length > 0)
    throw new Error(`Invalid ${label}:\n${errors.map(error => `  - ${error}`).join('\n')}`)

  const keys = Object.keys(assets ?? {}).sort()
  const destRoot = resolve(destination)
  const previousKeys = readPreviousManifestKeys(manifestFile)

  if (keys.length === 0) {
    // Prune any previously staged assets if the app removed all nativeAssets
    for (const staleKey of previousKeys) {
      const stalePath = resolve(destRoot, staleKey)
      if (stalePath.startsWith(`${destRoot}${sep}`))
        rmSync(stalePath, { recursive: true, force: true })
    }
    if (manifestFile && existsSync(manifestFile))
      rmSync(manifestFile, { force: true })
    return []
  }

  const rootReal = realpathSync(resolve(root))
  const stagingDir = mkdtempSync(join(tmpdir(), 'stacks-native-assets-'))
  try {
    const stagedTargets: Array<{ key: string, staged: string }> = []
    for (const key of keys) {
      checkAborted(signal, `staging ${key}`)
      const configuredPath = assets![key]!
      const source = resolve(root, configuredPath)
      if (!existsSync(source))
        throw new Error(`${label}.${key} does not exist: ${source}`)
      if (!isAllowedNativeAssetPath(source))
        throw new Error(`${label}.${key} points to private key or local env material that cannot be bundled`)
      assertSourceWithinRoot(rootReal, source, `${label}.${key}`, signal)

      const staged = resolve(stagingDir, key)
      if (!staged.startsWith(`${stagingDir}${sep}`))
        throw new Error(`${label}.${key} resolves outside staging root`)
      mkdirSync(dirname(staged), { recursive: true })
      cpSync(source, staged, { recursive: true, dereference: true, filter: isAllowedNativeAssetPath })
      ensureReadableTree(staged)
      stagedTargets.push({ key, staged })
    }

    checkAborted(signal, 'committing staged assets')
    mkdirSync(destRoot, { recursive: true })

    // Remove keys that were staged previously and are no longer declared (or replaced)
    const activeKeys = new Set(keys)
    for (const staleKey of previousKeys) {
      if (activeKeys.has(staleKey)) continue
      const stalePath = resolve(destRoot, staleKey)
      if (stalePath.startsWith(`${destRoot}${sep}`))
        rmSync(stalePath, { recursive: true, force: true })
    }

    const entries: NativeAssetEntry[] = []
    for (const { key, staged } of stagedTargets) {
      checkAborted(signal, `writing ${key}`)
      const finalTarget = resolve(destRoot, key)
      if (!finalTarget.startsWith(`${destRoot}${sep}`))
        throw new Error(`${label}.${key} resolves outside destination root`)
      rmSync(finalTarget, { recursive: true, force: true })
      mkdirSync(dirname(finalTarget), { recursive: true })
      cpSync(staged, finalTarget, { recursive: true })
      ensureReadableTree(finalTarget)
      collectAssetEntries(destRoot, finalTarget, entries, signal)
    }

    entries.sort((a, b) => a.path.localeCompare(b.path))
    if (manifestFile) {
      mkdirSync(dirname(manifestFile), { recursive: true })
      writeFileSync(manifestFile, `${JSON.stringify({ schemaVersion: '1.0.0', keys, assets: entries }, null, 2)}\n`)
    }
    return entries
  }
  finally {
    rmSync(stagingDir, { recursive: true, force: true })
  }
}
