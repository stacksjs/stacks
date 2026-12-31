import type { AndroidMobileConfig, DesktopConfig, IosMobileConfig, MacosDesktopConfig, MobileConfig } from '@stacksjs/types'
import type { BundleCommand, MacosBuildRecord, MacosDistribution, ResolvedMacosDesktop } from '@stacksjs/desktop-build'
import type { NativeAssetEntry } from './native-assets'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { gunzipSync } from 'node:zlib'
import { assembleMacosApp, extractSharedDesktopConfig, inferDesktopProjectDefaults, loadDesktopConfig, macosBuildRecordFile, macosOutputDirectory, macosScreens, resolveMacosDesktop, validateMacosDesktop } from '@stacksjs/desktop-build'
import { resolveAndroidMobileConfig, resolveIosMobileConfig } from '@stacksjs/mobile'
import { toCraftAndroidConfig, validateAndroidMobileConfig } from './android-config'
import { probeMobileProjectDefaults } from './mobile-project-defaults'
import { findAppOwnedNativeHostSources, writeAndroidShellSupport } from './android-shell'
import { craftBuilderSpecifier } from './craft-entry'
import { resolveCraftBuilderProvenance } from './craft-provenance'
import { portablePaths, resolveCrashReporting, resolveMobilePath, resolveNativeFonts, toCraftIosConfig, validateIosMobileConfig, writeIosActivityTypes } from './ios-config'
import { writeIosShellSupport } from './ios-shell'
import { prepareMacosNative } from './macos-native'
import { resolveNativeAssets, stageNativeAssets } from './native-assets'
import { assertCraftSupportsRouteConstraints, compileNativeScreens, nativeScreenRoutes } from './native-screens'

export type NativeBuildTarget = 'macos' | 'ios' | 'android'

export const ALL_NATIVE_BUILD_TARGETS: readonly NativeBuildTarget[] = ['macos', 'ios', 'android']

export interface OfflineBundleNode {
  id: string
  type: string
  props?: Record<string, unknown>
  children?: Array<OfflineBundleNode | string>
}

export interface VerifyOfflineNativeBundleOptions {
  /** Path to `native-screen.js` (single bundle) or `native-screens/` (per-route directory). */
  bundlePath: string
  /** Initial screen name evaluated offline (e.g. `Game`, `Main`). */
  initialScreen: string
  /** Target asset root to verify staged assets against (`Contents/Resources`, `dist`, or `app/src/main/assets`). */
  assetsDir?: string
  /** Expected staged assets and SHA-256 hashes that must exist on disk. */
  expectedAssets?: readonly NativeAssetEntry[]
  /** Optional visible text substrings that must appear in the rendered native tree. */
  expectedTexts?: readonly string[]
  /** Reject any rendered `WebView` node in strict native mode. Default `true`. */
  forbidWebView?: boolean
  /** Timeout in milliseconds for vm execution. Default `5000`. */
  timeoutMs?: number
}

export interface OfflineNativeVerificationResult {
  ok: boolean
  bundlePath: string
  initialScreen: string
  renderCount: number
  mutationCount: number
  nodeTypes: string[]
  renderedTexts: string[]
  verifiedAssets: number
  errors: string[]
}

export interface NativeTargetBuildResult {
  target: NativeBuildTarget
  status: 'succeeded' | 'failed' | 'cancelled'
  outputDir: string
  artifactPath?: string
  renderer: 'native'
  usesWebView: false
  requiresDevServer: false
  generatedSourcesOwnedBy: 'craft-native'
  initialScreen?: string
  bundleFiles: NativeAssetEntry[]
  assets: NativeAssetEntry[]
  offlineVerification?: OfflineNativeVerificationResult
  error?: string
}

export interface NativeAppBuildReceipt {
  schemaVersion: '1.0.0'
  status: 'succeeded' | 'failed' | 'cancelled'
  sourceRevision: string | null
  strictNative: boolean
  frameworkOwnedSources: boolean
  targets: NativeTargetBuildResult[]
  error?: string
  receiptSha256: string
}

export interface CraftIosBuilderAdapter {
  supportsRemoteSiteSelection?: boolean
  nativeSensorCapabilities?: readonly string[]
  nativeRouteConstraints?: boolean
  nativeRouteBundles?: boolean
  nativeRouteRuntime?: boolean
  nativeMessages?: boolean
  init(options: { name: string, bundleId: string, teamId?: string, output: string, config: Record<string, unknown> }): Promise<void>
  build(options: { htmlPath?: string, devServer?: string, nativeBundlePath?: string, output: string, generateProject?: boolean }): Promise<void>
}

export interface CraftAndroidBuilderAdapter {
  nativeSensorCapabilities?: readonly string[]
  nativeRouteConstraints?: boolean
  nativeMapProviders?: readonly string[]
  nativeRouteBundles?: boolean
  nativeRouteRuntime?: boolean
  nativeMessages?: boolean
  init(options: { name: string, packageName: string, output: string, config: Record<string, unknown> }): Promise<void>
  build(options: { htmlPath?: string, devServer?: string, nativeBundlePath?: string, iconsPath?: string, output: string, release?: boolean, bundle?: boolean, compile?: boolean }): Promise<void>
}

export interface BuildNativeApplicationOptions {
  /** Project root containing `config/desktop.ts` and/or `config/mobile.ts`. */
  root: string
  /** Subset of targets to build (`macos`, `ios`, `android`). Defaults to all configured native targets. */
  targets?: readonly NativeBuildTarget[]
  /** Optional explicit desktop config override (avoids loading `config/desktop.ts` in tests). */
  desktopConfig?: DesktopConfig | null
  /** Optional explicit mobile config override (avoids loading `config/mobile.ts` in tests). */
  mobileConfig?: MobileConfig | null
  /** Require `renderer: 'native'` on mobile and `webkit !== true` on macOS. Default `true`. */
  requireNoWebView?: boolean
  /** Reject application-owned `.swift`/`.kt`/`.java`/`.m`/`.mm` host files under `app/`, `resources/`, `src/`. Default `true`. */
  enforceFrameworkOwnedSources?: boolean
  /** Evaluate each built target's compiled STX+TS bundle offline without a dev server. Default `true`. */
  verifyOffline?: boolean
  /** Optional expected text substrings verified on every target's offline native render. */
  expectedOfflineTexts?: readonly string[]
  /** Optional destination path to write the atomic SHA-256 build receipt JSON. */
  receiptPath?: string
  /** macOS distribution profile. Default `'development'`. */
  macosDistribution?: MacosDistribution
  /** Optional prebuilt macOS host executable (used in tests or CI without rebuilding Zig/Swift host). */
  macosHostExecutable?: string
  /** Optional macOS signing/plutil runner override for cross-platform/unit testing. */
  macosRunCommand?: BundleCommand
  /** Optional Craft iOS builder override. */
  iosBuilder?: CraftIosBuilderAdapter
  /** Optional Craft Android builder override. */
  androidBuilder?: CraftAndroidBuilderAdapter
  /** Run Gradle compilation on Android (`false` skips Gradle for project-generation verification). Default `false`. */
  compileAndroid?: boolean
  /** Run XcodeGen on iOS (`false` skips xcodegen for project-generation verification). Default `false`. */
  generateIosProject?: boolean
  /** Optional AbortSignal for cooperative cancellation and cleanup. */
  signal?: AbortSignal
}

function createAbortError(message: string): Error {
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function sha256Buffer(data: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value))
    return value.map(item => canonicalize(item))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key]
      if (entry !== undefined)
        out[key] = canonicalize(entry)
    }
    return out
  }
  return value
}

export function computeNativeReceiptSha256(receipt: Omit<NativeAppBuildReceipt, 'receiptSha256'>): string {
  return sha256Buffer(JSON.stringify(canonicalize(receipt)))
}

export function verifyNativeBuildReceipt(receipt: NativeAppBuildReceipt): { valid: boolean, expectedSha256: string, actualSha256: string } {
  const { receiptSha256, ...body } = receipt
  const expectedSha256 = computeNativeReceiptSha256(body)
  return {
    valid: typeof receiptSha256 === 'string' && receiptSha256 === expectedSha256,
    expectedSha256,
    actualSha256: receiptSha256 ?? '',
  }
}

/** Atomically write a `NativeAppBuildReceipt` to disk. */
export function writeNativeBuildReceipt(filePath: string, receipt: NativeAppBuildReceipt): string {
  const resolved = resolve(filePath)
  mkdirSync(dirname(resolved), { recursive: true })
  const tempPath = `${resolved}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
  try {
    writeFileSync(tempPath, `${JSON.stringify(receipt, null, 2)}\n`)
    renameSync(tempPath, resolved)
    return resolved
  }
  catch (error) {
    rmSync(tempPath, { force: true })
    throw error
  }
}

/** Read and verify a `NativeAppBuildReceipt` from disk. */
export function readNativeBuildReceipt(filePath: string): NativeAppBuildReceipt {
  const raw = readFileSync(resolve(filePath), 'utf8')
  const parsed = JSON.parse(raw) as NativeAppBuildReceipt
  if (parsed?.schemaVersion !== '1.0.0' || !Array.isArray(parsed.targets))
    throw new Error(`Invalid native build receipt schema in ${filePath}`)
  const verification = verifyNativeBuildReceipt(parsed)
  if (!verification.valid)
    throw new Error(`Native build receipt integrity check failed for ${filePath} (expected ${verification.expectedSha256}, got ${verification.actualSha256})`)
  return parsed
}

/** Parse comma-separated or array target specifications (`macos,ios,android` or `all`). */
export function parseNativeBuildTargets(raw?: string | readonly string[]): NativeBuildTarget[] {
  if (!raw || (Array.isArray(raw) && raw.length === 0))
    return []
  const tokens = (typeof raw === 'string' ? raw.split(',') : raw)
    .map(token => token.trim().toLowerCase())
    .filter(Boolean)
  if (tokens.includes('all'))
    return [...ALL_NATIVE_BUILD_TARGETS]
  const seen = new Set<NativeBuildTarget>()
  const result: NativeBuildTarget[] = []
  for (const token of tokens) {
    if (token !== 'macos' && token !== 'ios' && token !== 'android')
      throw new Error(`Unsupported native build target "${token}". Supported targets: ${ALL_NATIVE_BUILD_TARGETS.join(', ')}, all.`)
    if (!seen.has(token)) {
      seen.add(token)
      result.push(token)
    }
  }
  return result
}

function collectFilesWithHashes(rootPath: string): NativeAssetEntry[] {
  if (!existsSync(rootPath)) return []
  const stat = lstatSync(rootPath)
  if (stat.isFile()) {
    const content = readFileSync(rootPath)
    return [{ path: rootPath.split('/').pop() ?? rootPath, bytes: content.byteLength, sha256: sha256Buffer(content) }]
  }
  const entries: NativeAssetEntry[] = []
  const walk = (current: string): void => {
    for (const entry of readdirSync(current).sort()) {
      const full = join(current, entry)
      const entryStat = lstatSync(full)
      if (entryStat.isSymbolicLink()) continue
      if (entryStat.isDirectory()) {
        walk(full)
      }
      else if (entryStat.isFile()) {
        const content = readFileSync(full)
        entries.push({
          path: relative(rootPath, full).replace(/\\/g, '/'),
          bytes: content.byteLength,
          sha256: sha256Buffer(content),
        })
      }
    }
  }
  walk(rootPath)
  return entries.sort((a, b) => a.path.localeCompare(b.path))
}

function readBundleText(filePath: string): string {
  const bytes = readFileSync(filePath)
  if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b)
    return gunzipSync(bytes).toString('utf8')
  return bytes.toString('utf8')
}

function applyNativeMutation(root: OfflineBundleNode | null, op: Record<string, unknown>): OfflineBundleNode | null {
  if (!root) return null
  const opType = op.op
  const id = typeof op.id === 'string' ? op.id : ''

  const findAndMutate = (node: OfflineBundleNode): boolean => {
    if (node.id === id) {
      if (opType === 'updateNode' && op.patch && typeof op.patch === 'object') {
        const patch = op.patch as Record<string, unknown>
        if (Array.isArray(patch.children))
          node.children = patch.children as Array<OfflineBundleNode | string>
        if (patch.props && typeof patch.props === 'object')
          node.props = { ...(node.props ?? {}), ...(patch.props as Record<string, unknown>) }
      }
      else if (opType === 'setText' && typeof op.text === 'string') {
        node.children = [op.text]
      }
      else if (opType === 'insertNode' && op.node && typeof op.node === 'object') {
        const children = node.children ?? []
        const index = typeof op.index === 'number' ? op.index : children.length
        children.splice(index, 0, op.node as OfflineBundleNode)
        node.children = children
      }
      return true
    }
    if (Array.isArray(node.children)) {
      if (opType === 'removeNode') {
        const idx = node.children.findIndex(child => typeof child !== 'string' && child.id === id)
        if (idx >= 0) {
          node.children.splice(idx, 1)
          return true
        }
      }
      for (const child of node.children) {
        if (typeof child !== 'string' && findAndMutate(child))
          return true
      }
    }
    return false
  }

  findAndMutate(root)
  return root
}

function collectNodeTreeSummary(node: OfflineBundleNode | null): { nodeTypes: string[], renderedTexts: string[] } {
  const types = new Set<string>()
  const texts: string[] = []
  const visit = (current: OfflineBundleNode | string | null | undefined): void => {
    if (current === null || current === undefined) return
    if (typeof current === 'string') {
      const trimmed = current.trim()
      if (trimmed) texts.push(trimmed)
      return
    }
    if (current.type) types.add(current.type)
    if (typeof current.props?.text === 'string' && current.props.text.trim())
      texts.push(current.props.text.trim())
    if (typeof current.props?.title === 'string' && current.props.title.trim())
      texts.push(current.props.title.trim())
    for (const child of current.children ?? [])
      visit(child)
  }
  visit(node)
  return { nodeTypes: [...types].sort(), renderedTexts: texts }
}

/**
 * Evaluate a compiled native STX+TypeScript bundle completely offline (zero dev
 * server, zero network, `fetch()` rejected) and verify its rendered native tree
 * and staged bundle assets.
 */
export function verifyOfflineNativeBundle(options: VerifyOfflineNativeBundleOptions): OfflineNativeVerificationResult {
  const {
    bundlePath,
    initialScreen,
    assetsDir,
    expectedAssets = [],
    expectedTexts = [],
    forbidWebView = true,
    timeoutMs = 5000,
  } = options

  const errors: string[] = []
  let renderCount = 0
  let mutationCount = 0
  let documentRoot: OfflineBundleNode | null = null
  let verifiedAssets = 0

  if (!existsSync(bundlePath)) {
    return {
      ok: false,
      bundlePath,
      initialScreen,
      renderCount: 0,
      mutationCount: 0,
      nodeTypes: [],
      renderedTexts: [],
      verifiedAssets: 0,
      errors: [`Compiled native bundle not found at ${bundlePath}`],
    }
  }

  // Load bundle scripts (supports single file OR route-bundle directory + __runtime.js + gzipped files)
  const scriptsToRun: Array<{ filename: string, code: string }> = []
  const stat = lstatSync(bundlePath)
  if (stat.isDirectory()) {
    const runtimeFile = join(bundlePath, '__runtime.js')
    if (existsSync(runtimeFile))
      scriptsToRun.push({ filename: '__runtime.js', code: readBundleText(runtimeFile) })
    const routeFile = join(bundlePath, `${initialScreen}.js`)
    if (!existsSync(routeFile)) {
      errors.push(`Initial screen bundle "${initialScreen}.js" not found in ${bundlePath}`)
    }
    else {
      scriptsToRun.push({ filename: `${initialScreen}.js`, code: readBundleText(routeFile) })
    }
  }
  else {
    scriptsToRun.push({ filename: 'native-screen.js', code: readBundleText(bundlePath) })
  }

  if (errors.length === 0) {
    const timers: Array<ReturnType<typeof setTimeout>> = []
    const intervals: Array<ReturnType<typeof setInterval>> = []
    const handleBridgeMessage = (raw: unknown): void => {
      const message = (typeof raw === 'string' ? JSON.parse(raw) : raw) as { type?: string, payload?: Record<string, unknown> }
      if (message?.type === 'RENDER' && message.payload?.document) {
        renderCount += 1
        documentRoot = JSON.parse(JSON.stringify(message.payload.document)) as OfflineBundleNode
      }
      else if (message?.type === 'MUTATE' && Array.isArray(message.payload?.operations)) {
        mutationCount += 1
        for (const op of message.payload.operations as Array<Record<string, unknown>>)
          documentRoot = applyNativeMutation(documentRoot, op)
      }
    }

    const context: Record<string, unknown> = {
      console: {
        log: () => {},
        info: () => {},
        warn: () => {},
        debug: () => {},
        error: (...args: unknown[]) => {
          errors.push(`Bundle console.error: ${args.map(arg => String(arg)).join(' ')}`)
        },
      },
      setTimeout: (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        const handle = setTimeout(fn, ms, ...args)
        timers.push(handle)
        return handle
      },
      clearTimeout,
      setInterval: (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        const handle = setInterval(fn, ms, ...args)
        intervals.push(handle)
        return handle
      },
      clearInterval,
      queueMicrotask,
      Promise,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      structuredClone,
      performance,
      crypto,
      atob,
      btoa,
      AbortController,
      AbortSignal,
      requestAnimationFrame: (cb: (ts: number) => void) => {
        const handle = setTimeout(() => cb(Date.now()), 16)
        timers.push(handle)
        return handle
      },
      cancelAnimationFrame: clearTimeout,
      JSON,
      Math,
      Date,
      Object,
      Array,
      Map,
      Set,
      WeakMap,
      WeakSet,
      Symbol,
      RegExp,
      Error,
      TypeError,
      RangeError,
      Number,
      String,
      Boolean,
      BigInt,
      Int8Array,
      Uint8Array,
      Uint8ClampedArray,
      Int16Array,
      Uint16Array,
      Int32Array,
      Uint32Array,
      Float32Array,
      Float64Array,
      BigInt64Array,
      BigUint64Array,
      ArrayBuffer,
      DataView,
      fetch: () => {
        throw new Error('Offline native boot attempted network fetch() without a development server')
      },
      craft: {
        capabilities: { renderSurface: true },
        renderSurface: {
          present: (_surface: string, pixels: Uint32Array, width: number, height: number) =>
            pixels instanceof Uint32Array && width > 0 && height > 0 && pixels.length === width * height,
        },
      },
      __STX_NATIVE_ROUTE__: initialScreen,
      __stxNativeBridge: {
        capabilities: ['renderSurface'],
        send: handleBridgeMessage,
        onMessage(_cb: (raw: string) => void) {},
        postMessage: handleBridgeMessage,
      },
    }
    context.globalThis = context
    context.window = context
    context.self = context

    try {
      const vmContext = vm.createContext(context)
      for (const script of scriptsToRun)
        vm.runInContext(script.code, vmContext, { filename: script.filename, timeout: timeoutMs })
    }
    catch (error) {
      errors.push(`Offline bundle evaluation threw: ${error instanceof Error ? error.message : String(error)}`)
    }
    finally {
      for (const handle of timers) clearTimeout(handle)
      for (const handle of intervals) clearInterval(handle)
    }
  }

  const { nodeTypes, renderedTexts } = collectNodeTreeSummary(documentRoot)

  if (errors.length === 0 && renderCount === 0)
    errors.push(`Bundle for "${initialScreen}" produced zero native RENDER messages`)

  if (forbidWebView && nodeTypes.some(type => type.toLowerCase() === 'webview'))
    errors.push(`Strict native bundle rendered a forbidden WebView node (${nodeTypes.join(', ')})`)

  for (const expectedText of expectedTexts) {
    if (!renderedTexts.some(text => text.includes(expectedText)))
      errors.push(`Expected rendered native text "${expectedText}" not found (rendered: ${JSON.stringify(renderedTexts)})`)
  }

  // Verify bundled assets exist at their packaged destinations with matching SHA-256
  if (expectedAssets.length > 0) {
    if (!assetsDir || !existsSync(assetsDir)) {
      errors.push(`Expected assets directory is missing: ${assetsDir ?? '(unset)'}`)
    }
    else {
      for (const asset of expectedAssets) {
        const candidate = join(assetsDir, asset.path)
        if (!existsSync(candidate)) {
          errors.push(`Expected bundled asset missing on disk: ${asset.path}`)
          continue
        }
        const bytes = readFileSync(candidate)
        const actualHash = sha256Buffer(bytes)
        if (actualHash !== asset.sha256) {
          errors.push(`Bundled asset digest mismatch for ${asset.path} (expected ${asset.sha256}, got ${actualHash})`)
          continue
        }
        verifiedAssets += 1
      }
    }
  }

  return {
    ok: errors.length === 0,
    bundlePath,
    initialScreen,
    renderCount,
    mutationCount,
    nodeTypes,
    renderedTexts,
    verifiedAssets,
    errors,
  }
}

async function loadProjectMobileConfig(root: string): Promise<MobileConfig | null> {
  const file = join(root, 'config/mobile.ts')
  if (!existsSync(file)) return null
  const loaded = await import(`${pathToFileURL(file).href}?t=${Date.now()}`) as { default?: MobileConfig }
  return loaded.default ?? null
}

function readGitHead(root: string): string | null {
  try {
    const result = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: root, stdout: 'pipe', stderr: 'ignore' })
    if (result.exitCode === 0) {
      const sha = result.stdout.toString().trim()
      return sha || null
    }
  }
  catch {}
  return null
}

function readPackageVersion(root: string): string {
  try {
    const pkgPath = join(root, 'package.json')
    if (existsSync(pkgPath)) {
      const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string }
      if (typeof parsed.version === 'string' && parsed.version.trim())
        return parsed.version.trim()
    }
  }
  catch {}
  return '1.0.0'
}

async function loadDefaultCraftIosBuilder(root: string): Promise<CraftIosBuilderAdapter> {
  const explicit = process.env.CRAFT_IOS_SRC
  const entry = explicit ? pathToFileURL(explicit).href : craftBuilderSpecifier('ios', root)
  return await import(entry) as CraftIosBuilderAdapter
}

async function loadDefaultCraftAndroidBuilder(root: string): Promise<CraftAndroidBuilderAdapter> {
  const explicit = process.env.CRAFT_ANDROID_SRC
  const entry = explicit ? pathToFileURL(explicit).href : craftBuilderSpecifier('android', root)
  return await import(entry) as CraftAndroidBuilderAdapter
}

function resolveInitialScreenFromMap(screens: Record<string, string> | undefined): string {
  const routes = nativeScreenRoutes({ nativeScreens: screens }) ?? {}
  if (routes['/']) return routes['/']
  const first = Object.values(routes)[0]
  return first ?? 'Main'
}

function checkSignal(signal: AbortSignal | undefined, step: string): void {
  if (signal?.aborted)
    throw createAbortError(`Native application build cancelled (${step})`)
}

async function buildMacosTarget(
  root: string,
  desktop: DesktopConfig,
  rawMacos: MacosDesktopConfig,
  options: BuildNativeApplicationOptions,
  sourceRevision: string | null,
): Promise<NativeTargetBuildResult> {
  const config: ResolvedMacosDesktop = resolveMacosDesktop(rawMacos, readPackageVersion(root), {
    shared: extractSharedDesktopConfig(desktop),
    inferred: inferDesktopProjectDefaults(root),
  })
  const output = macosOutputDirectory(root, config)
  const distribution = options.macosDistribution ?? 'development'

  if (options.requireNoWebView !== false && config.webkit === true)
    throw new Error('Strict native macOS build forbids macos.webkit: true (native gameplay and HUD must not depend on a WebView)')

  const validationErrors = validateMacosDesktop(config)
  if (validationErrors.length > 0)
    throw new Error(`Invalid macOS native config:\n${validationErrors.map(e => `  - ${e}`).join('\n')}`)

  checkSignal(options.signal, 'macos before compile')

  const scratch = mkdtempSync(join(tmpdir(), 'stacks-native-macos-'))
  try {
    let hostPath: string
    let hostKeyValue: string
    let nativeBundlePath: string

    if (options.macosHostExecutable) {
      if (!existsSync(options.macosHostExecutable))
        throw new Error(`macOS host executable does not exist: ${options.macosHostExecutable}`)
      const screens = Object.fromEntries(Object.entries(macosScreens(config)).map(([name, file]) => [name, join(root, file)]))
      for (const [name, file] of Object.entries(screens)) {
        if (!existsSync(file))
          throw new Error(`macos.nativeScreens: screen "${name}" is ${file}, which does not exist`)
      }
      const { compileNativeBundle } = await import(process.env.STX_NATIVE_SRC ? pathToFileURL(process.env.STX_NATIVE_SRC).href : '@stacksjs/stx/native') as {
        compileNativeBundle: (opts: {
          screens: Record<string, string>
          initialScreen?: string
          minify?: boolean
          outFile?: string
          root?: string
          app?: string
          shareStorage?: Record<string, string>
        }) => Promise<{ outFile?: string, diagnostics?: Array<{ level?: string, message: string, file?: string }> }>
      }
      const appScript = config.nativeApp ? join(root, config.nativeApp) : undefined
      if (appScript && !existsSync(appScript))
        throw new Error(`macos.nativeApp does not exist: ${appScript}`)
      const bundleOut = join(scratch, 'native-screen.js')
      const compiled = await compileNativeBundle({
        screens,
        initialScreen: config.initialScreen,
        minify: true,
        outFile: bundleOut,
        root,
        ...(appScript ? { app: appScript } : {}),
        ...(config.shareStorage && Object.keys(config.shareStorage).length ? { shareStorage: { ...config.shareStorage } } : {}),
      })
      const problems = (compiled.diagnostics ?? []).filter(item => item.message !== 'dropped-subtree: script')
      if (problems.some(item => item.level === 'error'))
        throw new Error(`macOS native screens failed to compile: ${problems.map(item => item.message).join('; ')}`)
      nativeBundlePath = compiled.outFile ?? bundleOut
      hostPath = options.macosHostExecutable
      hostKeyValue = sha256Buffer(readFileSync(hostPath)).slice(0, 16)
    }
    else {
      const prepared = await prepareMacosNative(config, { root, distribution, signal: options.signal })
      hostPath = prepared.host
      hostKeyValue = prepared.hostKey
      nativeBundlePath = prepared.nativeBundle
    }

    checkSignal(options.signal, 'macos before assemble')
    mkdirSync(output, { recursive: true })
    const assembled = assembleMacosApp({
      config,
      root,
      host: hostPath,
      nativeBundle: nativeBundlePath,
      output,
      distribution,
      signingIdentity: '-',
      unsandboxed: distribution === 'development',
      run: options.macosRunCommand,
    })

    const record: MacosBuildRecord = {
      appName: config.appName,
      bundleId: config.bundleId,
      version: config.version,
      buildNumber: config.buildNumber,
      url: config.agent || !config.url ? null : config.url,
      ...(config.standalone ? { standalone: true } : {}),
      agent: Boolean(config.agent),
      webkit: false,
      ...(config.audio ? { audio: true } : {}),
      ...(config.media ? { media: true } : {}),
      ...(config.notifications ? { notifications: true } : {}),
      ...(config.maps ? { maps: true } : {}),
      host: { key: hostKeyValue, sha256: sha256Buffer(readFileSync(hostPath)) },
      ...(assembled.bundledAssets.length ? { assets: assembled.bundledAssets } : {}),
      signedWith: 'ad hoc',
      sandboxed: false,
      distribution,
      updater: false,
      architecture: process.arch,
      sourceRevision,
    }
    writeFileSync(macosBuildRecordFile(output, config.appName), `${JSON.stringify(record, null, 2)}\n`)

    const packagedBundle = join(assembled.appPath, 'Contents', 'Resources', 'native-screen.js')
    const bundleFiles = collectFilesWithHashes(packagedBundle)
    const resourcesDir = join(assembled.appPath, 'Contents', 'Resources')

    let offlineVerification: OfflineNativeVerificationResult | undefined
    if (options.verifyOffline !== false) {
      checkSignal(options.signal, 'macos offline verify')
      offlineVerification = verifyOfflineNativeBundle({
        bundlePath: packagedBundle,
        initialScreen: config.initialScreen,
        assetsDir: resourcesDir,
        expectedAssets: assembled.bundledAssets,
        expectedTexts: options.expectedOfflineTexts,
        forbidWebView: options.requireNoWebView !== false,
      })
      if (!offlineVerification.ok) {
        return {
          target: 'macos',
          status: 'failed',
          outputDir: output,
          artifactPath: assembled.appPath,
          renderer: 'native',
          usesWebView: false,
          requiresDevServer: false,
          generatedSourcesOwnedBy: 'craft-native',
          initialScreen: config.initialScreen,
          bundleFiles,
          assets: assembled.bundledAssets,
          offlineVerification,
          error: `Offline native verification failed for macOS: ${offlineVerification.errors.join('; ')}`,
        }
      }
    }

    return {
      target: 'macos',
      status: 'succeeded',
      outputDir: output,
      artifactPath: assembled.appPath,
      renderer: 'native',
      usesWebView: false,
      requiresDevServer: false,
      generatedSourcesOwnedBy: 'craft-native',
      initialScreen: config.initialScreen,
      bundleFiles,
      assets: assembled.bundledAssets,
      offlineVerification,
    }
  }
  finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

async function buildIosTarget(
  root: string,
  mobile: MobileConfig,
  rawIos: IosMobileConfig,
  options: BuildNativeApplicationOptions,
  sourceRevision: string | null,
): Promise<NativeTargetBuildResult> {
  const resolvedIos = resolveIosMobileConfig({ ...mobile, ios: rawIos }, { env: process.env, inferred: probeMobileProjectDefaults(root) })
  const nativeAssets = resolveNativeAssets(mobile.nativeAssets, resolvedIos.nativeAssets)
  const config = {
    ...resolvedIos,
    crashReporting: resolveCrashReporting(mobile.crashReporting, resolvedIos.crashReporting),
    nativeGate: resolvedIos.nativeGate ?? mobile.nativeGate,
    ...(nativeAssets ? { nativeAssets } : {}),
  }
  if (options.requireNoWebView !== false && config.renderer !== 'native')
    throw new Error('Strict native iOS build requires ios.renderer: \'native\' (native gameplay and HUD must not depend on a WebView)')
  validateIosMobileConfig(config)

  checkSignal(options.signal, 'ios before compile')
  const output = resolveMobilePath(root, config.output) ?? join(root, 'storage/framework/mobile/ios')
  const builder = options.iosBuilder ?? await loadDefaultCraftIosBuilder(root)
  assertCraftSupportsRouteConstraints(config.nativeScreenConstraints, builder.nativeRouteConstraints, 'ios')

  const craftConfig = toCraftIosConfig(config, builder.nativeSensorCapabilities)
  craftConfig.nativeFonts = resolveNativeFonts(config.nativeFonts, root)
  craftConfig.appIconPath = resolveMobilePath(root, config.appIcon)

  const nativeBundle = await compileNativeScreens(config, root, output, undefined, 'ios', {
    routes: builder.nativeRouteBundles === true,
    runtime: builder.nativeRouteRuntime === true,
    messages: builder.nativeMessages === true,
    signal: options.signal,
  })
  if (!nativeBundle)
    throw new Error('ios.renderer \'native\' needs native screens in ios.nativeScreens')
  const compileErrors = (nativeBundle.diagnostics ?? []).filter(item => item.level === 'error')
  if (compileErrors.length > 0)
    throw new Error(`iOS native screens failed to compile: ${compileErrors.map(item => item.message).join('; ')}`)
  craftConfig.nativeBundle = nativeBundle.outFile

  checkSignal(options.signal, 'ios before init/build')
  await builder.init({
    name: config.appName,
    bundleId: config.bundleId,
    teamId: config.teamId,
    output,
    config: craftConfig,
  })
  await builder.build({
    output,
    nativeBundlePath: nativeBundle.outFile,
    generateProject: options.generateIosProject === true,
  })

  const distDir = join(output, 'dist')
  const stagedAssets = stageNativeAssets({
    root,
    destination: distDir,
    assets: config.nativeAssets,
    label: 'ios.nativeAssets',
    manifestFile: join(output, '.stacks-native-assets.json'),
    signal: options.signal,
  })

  writeIosShellSupport(output, config, undefined, config.crashReporting)
  writeIosActivityTypes(output, { ...mobile, ios: config })

  const craftConfigPath = join(output, 'craft.config.json')
  const generatedConfig = existsSync(craftConfigPath)
    ? portablePaths(JSON.parse(readFileSync(craftConfigPath, 'utf8')) as Record<string, unknown>, output, root)
    : {}
  if (existsSync(craftConfigPath))
    writeFileSync(craftConfigPath, `${JSON.stringify(generatedConfig, null, 2)}\n`)

  writeFileSync(join(output, 'stacks-mobile.json'), `${JSON.stringify(portablePaths({
    schemaVersion: '1.0.0',
    platform: 'ios',
    sourceRevision: sourceRevision ?? '',
    source: { kind: 'native', site: craftConfig.devServerURL },
    capabilities: config.capabilities ?? {},
    generatedSourcesOwnedBy: 'craft-native',
    ...(stagedAssets.length > 0 ? { nativeAssets: stagedAssets } : {}),
    builder: resolveCraftBuilderProvenance(process.env.CRAFT_IOS_SRC),
    craft: generatedConfig,
  }, output, root), null, 2)}\n`)

  const packagedRoutesDir = join(distDir, 'native-screens')
  const packagedSingleFile = join(distDir, 'native-screen.js')
  const packagedBundlePath = existsSync(packagedRoutesDir) ? packagedRoutesDir : packagedSingleFile
  const bundleFiles = collectFilesWithHashes(packagedBundlePath)
  const initialScreen = resolveInitialScreenFromMap(config.nativeScreens)

  let offlineVerification: OfflineNativeVerificationResult | undefined
  if (options.verifyOffline !== false) {
    checkSignal(options.signal, 'ios offline verify')
    offlineVerification = verifyOfflineNativeBundle({
      bundlePath: packagedBundlePath,
      initialScreen,
      assetsDir: distDir,
      expectedAssets: stagedAssets,
      expectedTexts: options.expectedOfflineTexts,
      forbidWebView: options.requireNoWebView !== false,
    })
    if (!offlineVerification.ok) {
      return {
        target: 'ios',
        status: 'failed',
        outputDir: output,
        artifactPath: output,
        renderer: 'native',
        usesWebView: false,
        requiresDevServer: false,
        generatedSourcesOwnedBy: 'craft-native',
        initialScreen,
        bundleFiles,
        assets: stagedAssets,
        offlineVerification,
        error: `Offline native verification failed for iOS: ${offlineVerification.errors.join('; ')}`,
      }
    }
  }

  return {
    target: 'ios',
    status: 'succeeded',
    outputDir: output,
    artifactPath: output,
    renderer: 'native',
    usesWebView: false,
    requiresDevServer: false,
    generatedSourcesOwnedBy: 'craft-native',
    initialScreen,
    bundleFiles,
    assets: stagedAssets,
    offlineVerification,
  }
}

export function resolveAndroidSdkPath(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const candidates: string[] = []
  for (const key of ['ANDROID_HOME', 'ANDROID_SDK_ROOT'] as const) {
    const value = env[key]?.trim()
    if (value) candidates.push(value)
  }
  if (platform === 'darwin') {
    candidates.push(join(home, 'Library', 'Android', 'sdk'))
  }
  else if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local')
    candidates.push(join(localAppData, 'Android', 'Sdk'))
  }
  else {
    candidates.push(join(home, 'Android', 'Sdk'))
    candidates.push(join(home, 'Android', 'sdk'))
  }
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate))
      return candidate
  }
  return undefined
}

export function ensureAndroidSdkLocalProperties(output: string, sdkPath: string | undefined = resolveAndroidSdkPath()): string | undefined {
  if (!sdkPath) return undefined
  const localProps = join(output, 'local.properties')
  const existing = existsSync(localProps) ? readFileSync(localProps, 'utf8') : ''
  if (!/^\s*sdk\.dir\s*=/m.test(existing)) {
    const escaped = sdkPath.replace(/\\/g, '\\\\').replace(/:/g, '\\:')
    writeFileSync(localProps, `sdk.dir=${escaped}\n`)
  }
  if (!process.env.ANDROID_HOME) process.env.ANDROID_HOME = sdkPath
  if (!process.env.ANDROID_SDK_ROOT) process.env.ANDROID_SDK_ROOT = sdkPath
  return sdkPath
}

async function buildAndroidTarget(
  root: string,
  mobile: MobileConfig,
  rawAndroid: AndroidMobileConfig,
  options: BuildNativeApplicationOptions,
  sourceRevision: string | null,
): Promise<NativeTargetBuildResult> {
  const resolvedAndroid = resolveAndroidMobileConfig({ ...mobile, android: rawAndroid }, { env: process.env, inferred: probeMobileProjectDefaults(root) })
  const nativeAssets = resolveNativeAssets(mobile.nativeAssets, resolvedAndroid.nativeAssets)
  const config = {
    ...resolvedAndroid,
    crashReporting: resolveCrashReporting(mobile.crashReporting, resolvedAndroid.crashReporting),
    nativeGate: resolvedAndroid.nativeGate ?? mobile.nativeGate,
    ...(nativeAssets ? { nativeAssets } : {}),
  }
  if (options.requireNoWebView !== false && config.renderer !== 'native')
    throw new Error('Strict native Android build requires android.renderer: \'native\' (native gameplay and HUD must not depend on a WebView)')
  validateAndroidMobileConfig(config)

  checkSignal(options.signal, 'android before compile')
  const output = resolveMobilePath(root, config.output) ?? join(root, 'storage/framework/mobile/android')
  const builder = options.androidBuilder ?? await loadDefaultCraftAndroidBuilder(root)
  assertCraftSupportsRouteConstraints(config.nativeScreenConstraints, builder.nativeRouteConstraints, 'android')

  const craftConfig = toCraftAndroidConfig(config, builder.nativeSensorCapabilities)
  craftConfig.nativeFonts = resolveNativeFonts(config.nativeFonts, root)
  craftConfig.appIconPath = resolveMobilePath(root, config.appIcon)
  craftConfig.notificationIconPath = resolveMobilePath(root, config.notificationIcon)
  craftConfig.googleServicesFile = resolveMobilePath(root, config.googleServicesFile)

  const nativeBundle = await compileNativeScreens(config, root, output, undefined, 'android', {
    routes: builder.nativeRouteBundles === true,
    runtime: builder.nativeRouteRuntime === true,
    messages: builder.nativeMessages === true,
    signal: options.signal,
  })
  if (!nativeBundle)
    throw new Error('android.renderer \'native\' needs native screens in android.nativeScreens')
  const compileErrors = (nativeBundle.diagnostics ?? []).filter(item => item.level === 'error')
  if (compileErrors.length > 0)
    throw new Error(`Android native screens failed to compile: ${compileErrors.map(item => item.message).join('; ')}`)

  checkSignal(options.signal, 'android before init/build')
  await builder.init({
    name: config.appName,
    packageName: config.packageName,
    output,
    config: craftConfig,
  })

  const assetsDir = join(output, 'app/src/main/assets')
  const stagedAssets = stageNativeAssets({
    root,
    destination: assetsDir,
    assets: config.nativeAssets,
    label: 'android.nativeAssets',
    manifestFile: join(output, '.stacks-native-assets.json'),
    signal: options.signal,
  })

  if (options.compileAndroid === true)
    ensureAndroidSdkLocalProperties(output)

  await builder.build({
    output,
    nativeBundlePath: nativeBundle.outFile,
    release: process.env.NODE_ENV === 'production',
    bundle: false,
    compile: options.compileAndroid === true,
  })

  writeAndroidShellSupport(output)

  const craftConfigPath = join(output, 'craft.config.json')
  const generatedConfig = existsSync(craftConfigPath)
    ? portablePaths(JSON.parse(readFileSync(craftConfigPath, 'utf8')) as Record<string, unknown>, output, root)
    : {}
  if (existsSync(craftConfigPath))
    writeFileSync(craftConfigPath, `${JSON.stringify(generatedConfig, null, 2)}\n`)

  writeFileSync(join(output, 'stacks-mobile.json'), `${JSON.stringify(portablePaths({
    schemaVersion: '1.0.0',
    platform: 'android',
    sourceRevision: sourceRevision ?? '',
    source: { kind: 'native', site: craftConfig.devServerURL },
    capabilities: config.capabilities ?? {},
    generatedSourcesOwnedBy: 'craft-native',
    ...(stagedAssets.length > 0 ? { nativeAssets: stagedAssets } : {}),
    builder: resolveCraftBuilderProvenance(process.env.CRAFT_ANDROID_SRC),
    craft: generatedConfig,
  }, output, root), null, 2)}\n`)

  const packagedRoutesDir = join(assetsDir, 'native-screens')
  const packagedSingleFile = join(assetsDir, 'native-screen.js')
  const packagedBundlePath = existsSync(packagedRoutesDir) ? packagedRoutesDir : packagedSingleFile
  const bundleFiles = collectFilesWithHashes(packagedBundlePath)
  const initialScreen = resolveInitialScreenFromMap(config.nativeScreens)

  let offlineVerification: OfflineNativeVerificationResult | undefined
  if (options.verifyOffline !== false) {
    checkSignal(options.signal, 'android offline verify')
    offlineVerification = verifyOfflineNativeBundle({
      bundlePath: packagedBundlePath,
      initialScreen,
      assetsDir,
      expectedAssets: stagedAssets,
      expectedTexts: options.expectedOfflineTexts,
      forbidWebView: options.requireNoWebView !== false,
    })
    if (!offlineVerification.ok) {
      return {
        target: 'android',
        status: 'failed',
        outputDir: output,
        artifactPath: output,
        renderer: 'native',
        usesWebView: false,
        requiresDevServer: false,
        generatedSourcesOwnedBy: 'craft-native',
        initialScreen,
        bundleFiles,
        assets: stagedAssets,
        offlineVerification,
        error: `Offline native verification failed for Android: ${offlineVerification.errors.join('; ')}`,
      }
    }
  }

  return {
    target: 'android',
    status: 'succeeded',
    outputDir: output,
    artifactPath: output,
    renderer: 'native',
    usesWebView: false,
    requiresDevServer: false,
    generatedSourcesOwnedBy: 'craft-native',
    initialScreen,
    bundleFiles,
    assets: stagedAssets,
    offlineVerification,
  }
}

/**
 * Build and package true native desktop (macOS) and mobile (iOS, Android)
 * applications from shared TypeScript and STX sources with bundled assets,
 * framework-owned generated host sources, zero WebView dependency, offline
 * bundle verification, and a SHA-256 verifiable receipt.
 */
export async function buildNativeApplication(options: BuildNativeApplicationOptions): Promise<NativeAppBuildReceipt> {
  const root = resolve(options.root)
  const strictNative = options.requireNoWebView !== false
  const enforceOwnership = options.enforceFrameworkOwnedSources !== false
  const sourceRevision = readGitHead(root)

  const finalize = (body: Omit<NativeAppBuildReceipt, 'receiptSha256'>): NativeAppBuildReceipt => {
    const receipt: NativeAppBuildReceipt = {
      ...body,
      receiptSha256: computeNativeReceiptSha256(body),
    }
    if (options.receiptPath)
      writeNativeBuildReceipt(options.receiptPath, receipt)
    return receipt
  }

  if (options.signal?.aborted) {
    return finalize({
      schemaVersion: '1.0.0',
      status: 'cancelled',
      sourceRevision,
      strictNative,
      frameworkOwnedSources: enforceOwnership,
      targets: [],
      error: 'Native application build cancelled before start',
    })
  }

  if (!existsSync(root)) {
    return finalize({
      schemaVersion: '1.0.0',
      status: 'failed',
      sourceRevision: null,
      strictNative,
      frameworkOwnedSources: enforceOwnership,
      targets: [],
      error: `Project root does not exist: ${root}`,
    })
  }

  if (enforceOwnership) {
    const appHostSources = findAppOwnedNativeHostSources(root)
    if (appHostSources.length > 0) {
      return finalize({
        schemaVersion: '1.0.0',
        status: 'failed',
        sourceRevision,
        strictNative,
        frameworkOwnedSources: false,
        targets: [],
        error: `Application-owned native host sources must stay framework-owned (found: ${appHostSources.join(', ')})`,
      })
    }
  }

  const desktopConfig = options.desktopConfig !== undefined ? options.desktopConfig : await loadDesktopConfig(root)
  const mobileConfig = options.mobileConfig !== undefined ? options.mobileConfig : await loadProjectMobileConfig(root)

  const requestedTargets: NativeBuildTarget[] = options.targets && options.targets.length > 0
    ? parseNativeBuildTargets(options.targets)
    : [
        ...(desktopConfig?.macos ? ['macos' as const] : []),
        ...(mobileConfig?.ios ? ['ios' as const] : []),
        ...(mobileConfig?.android ? ['android' as const] : []),
      ]

  if (requestedTargets.length === 0) {
    return finalize({
      schemaVersion: '1.0.0',
      status: 'failed',
      sourceRevision,
      strictNative,
      frameworkOwnedSources: enforceOwnership,
      targets: [],
      error: 'No native targets configured. Add `macos` in config/desktop.ts or `ios` / `android` in config/mobile.ts.',
    })
  }

  const results: NativeTargetBuildResult[] = []
  let cancelled = false
  let failureMessage: string | undefined

  for (const target of requestedTargets) {
    if (options.signal?.aborted) {
      cancelled = true
      failureMessage ??= `Native application build cancelled before ${target}`
      results.push({
        target,
        status: 'cancelled',
        outputDir: '',
        renderer: 'native',
        usesWebView: false,
        requiresDevServer: false,
        generatedSourcesOwnedBy: 'craft-native',
        bundleFiles: [],
        assets: [],
        error: `Cancelled before ${target}`,
      })
      continue
    }

    try {
      if (target === 'macos') {
        if (!desktopConfig?.macos)
          throw new Error('Target "macos" requested, but config/desktop.ts has no macos section')
        const result = await buildMacosTarget(root, desktopConfig, desktopConfig.macos, options, sourceRevision)
        results.push(result)
        if (result.status === 'failed' && !failureMessage)
          failureMessage = result.error
      }
      else if (target === 'ios') {
        if (!mobileConfig?.ios)
          throw new Error('Target "ios" requested, but config/mobile.ts has no ios section')
        const result = await buildIosTarget(root, mobileConfig, mobileConfig.ios, options, sourceRevision)
        results.push(result)
        if (result.status === 'failed' && !failureMessage)
          failureMessage = result.error
      }
      else if (target === 'android') {
        if (!mobileConfig?.android)
          throw new Error('Target "android" requested, but config/mobile.ts has no android section')
        const result = await buildAndroidTarget(root, mobileConfig, mobileConfig.android, options, sourceRevision)
        results.push(result)
        if (result.status === 'failed' && !failureMessage)
          failureMessage = result.error
      }
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (isAbortError(error) || options.signal?.aborted) {
        cancelled = true
        failureMessage ??= message
        results.push({
          target,
          status: 'cancelled',
          outputDir: '',
          renderer: 'native',
          usesWebView: false,
          requiresDevServer: false,
          generatedSourcesOwnedBy: 'craft-native',
          bundleFiles: [],
          assets: [],
          error: message,
        })
      }
      else {
        failureMessage ??= message
        results.push({
          target,
          status: 'failed',
          outputDir: '',
          renderer: 'native',
          usesWebView: false,
          requiresDevServer: false,
          generatedSourcesOwnedBy: 'craft-native',
          bundleFiles: [],
          assets: [],
          error: message,
        })
      }
    }
  }

  const status: NativeAppBuildReceipt['status'] = cancelled
    ? 'cancelled'
    : results.every(result => result.status === 'succeeded')
      ? 'succeeded'
      : 'failed'

  return finalize({
    schemaVersion: '1.0.0',
    status,
    sourceRevision,
    strictNative,
    frameworkOwnedSources: enforceOwnership,
    targets: results,
    ...(failureMessage ? { error: failureMessage } : {}),
  })
}

/** Render a human-readable summary that agrees 1:1 with `receipt`. */
export function formatNativeBuildSummary(receipt: NativeAppBuildReceipt): string {
  const lines = [
    `Native Application Build: ${receipt.status.toUpperCase()}`,
    `Strict Native (No WebView): ${receipt.strictNative ? 'yes' : 'no'}`,
    `Framework-Owned Sources: ${receipt.frameworkOwnedSources ? 'verified' : 'violated'}`,
    `Receipt SHA-256: ${receipt.receiptSha256}`,
  ]
  if (receipt.error)
    lines.push(`Error: ${receipt.error}`)
  for (const target of receipt.targets) {
    const offline = target.offlineVerification
      ? (target.offlineVerification.ok ? `offline-ok (${target.offlineVerification.renderCount} render, ${target.offlineVerification.verifiedAssets} assets)` : `offline-failed (${target.offlineVerification.errors.join('; ')})`)
      : 'offline-skipped'
    lines.push(`- ${target.target}: ${target.status} | bundles=${target.bundleFiles.length} | assets=${target.assets.length} | ${offline}${target.error ? ` | error=${target.error}` : ''}`)
  }
  return lines.join('\n')
}
