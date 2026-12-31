/**
 * Reusable Home standalone runtime (`home-app`) bundler, checksum-verified
 * runtime resolver, slim `zig-js` resolver, and compact Retina `.icns` builder.
 *
 * Replaces the ~95 MB Bun standalone runtime with Home's ~5.27 MB native
 * `home-app` binary + zstd-compressed sibling bundle (`launcher.bundle.js.zst`),
 * keeping Mach-O executables untouched for macOS Developer ID notarization.
 */
import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { homedir } from 'node:os'
import * as path from 'node:path'
import process from 'node:process'
import { inflateRawSync } from 'node:zlib'

export const HOME_APP_VERSION = '0.1.1'
export const HOME_APP_TAG: string = `v${HOME_APP_VERSION}`
export const HOME_APP_REPO = 'home-lang/home'

export type HomeAppTarget = 'darwin-arm64' | 'linux-x64' | 'windows-x64'
export type HomeAppArchiveFormat = 'raw' | 'tar.gz' | 'zip'

export interface HomeAppAsset {
  readonly filename: string
  readonly url: string
  /** SHA-256 of the extracted executable binary. */
  readonly sha256: string
  /** Archive format published on GitHub Releases (`tar.gz`, `zip`, or `raw`). */
  readonly archiveFormat?: HomeAppArchiveFormat
  /** SHA-256 of the downloaded release archive verified before extraction. */
  readonly archiveSha256?: string
  /** Expected executable entry path inside the archive (`home` or `home.exe`). */
  readonly archiveEntry?: string
  /** GitHub Release tag hosting this target's asset. */
  readonly releaseTag?: string
}

function homeReleaseUrl(tag: string, archiveName: string): string {
  return `https://github.com/${HOME_APP_REPO}/releases/download/${tag}/${archiveName}`
}

/**
 * Published unified `home` runtime releases from `home-lang/home`.
 * The standalone `home-app` binary was retired into the unified `home` binary,
 * which auto-boots sibling `../Resources/launcher.bundle.js.zst` (macOS) or
 * `resources/launcher.bundle.js.zst` (Linux/Windows) without modifying the
 * signed executable (stacksjs/stacks#3770).
 */
export const HOME_APP_ASSETS: Record<HomeAppTarget, HomeAppAsset> = {
  'darwin-arm64': {
    filename: 'home-darwin-arm64',
    url: homeReleaseUrl('v0.1.1', 'home-darwin-arm64.tar.gz'),
    sha256: 'cec6b0908a60600508d7832ab27500b25b2422d95762afdbb088f34639fef954',
    archiveFormat: 'tar.gz',
    archiveSha256: '0180560735d3867dae0815f5652ceea1a056034e264e9d6270a19c2d5da02ac8',
    archiveEntry: 'home',
    releaseTag: 'v0.1.1',
  },
  'linux-x64': {
    filename: 'home-linux-x64',
    url: homeReleaseUrl('v0.1.0', 'home-linux-x64.tar.gz'),
    sha256: '2fe77808250bea18a6bfbc052e2987c68f18af0fc10ff56aceb334315ed304e9',
    archiveFormat: 'tar.gz',
    archiveSha256: '05c74dcb2ce0ba528827fa3659ca1f5530afa91fa2832f936aa185b7e6891ffd',
    archiveEntry: 'home',
    releaseTag: 'v0.1.0',
  },
  'windows-x64': {
    filename: 'home-windows-x64.exe',
    url: homeReleaseUrl('v0.1.0', 'home-windows-x64.zip'),
    sha256: 'ebbcebbe361cbd1b464d6378e7f2440526f0168d33a27483bd2ea71c90ad8afd',
    archiveFormat: 'zip',
    archiveSha256: 'fe5dcf58e32b3f0061155be29e7f82c4a3c0dfa0cf4e46912cb7be7819ba2233',
    archiveEntry: 'home.exe',
    releaseTag: 'v0.1.0',
  },
}

export const HOME_APP_BUILTIN_FILTER: RegExp = /^(?:node:|bun$|bun:|fs$|fs\/promises$|path$|path\/posix$|path\/win32$|os$|process$|crypto$|child_process$|events$|url$|util$|util\/types$|stream$|stream\/consumers$|stream\/promises$|zlib$|tty$|readline$|buffer$|http$|https$|http2$|net$|tls$|dns$|dns\/promises$|dgram$|cluster$|assert$|assert\/strict$|querystring$|string_decoder$|timers$|timers\/promises$|async_hooks$|module$|perf_hooks$|worker_threads$|diagnostics_channel$|v8$|vm$|inspector$|punycode$|constants$)/

export const HOME_APP_DEFAULT_PACKAGE_SHIMS: Record<string, string> = {
  'hash-wasm': [
    'const { createHash } = (globalThis.__home_require || globalThis.__zigjs_require)("node:crypto");',
    'const digestHex = (alg) => async (data) => {',
    '  const input = typeof data === "string" ? data : Buffer.from(data instanceof Uint8Array ? data : new Uint8Array(data));',
    '  return createHash(alg).update(input).digest("hex");',
    '};',
    'const makeHasher = (alg) => async () => {',
    '  let h = createHash(alg);',
    '  return {',
    '    init() { h = createHash(alg); return this; },',
    '    update(data) { h.update(typeof data === "string" ? data : Buffer.from(data instanceof Uint8Array ? data : new Uint8Array(data))); return this; },',
    '    digest(outputType) { return outputType === "binary" ? new Uint8Array(h.digest()) : h.digest("hex"); },',
    '  };',
    '};',
    'module.exports = {',
    '  md5: digestHex("md5"),',
    '  sha1: digestHex("sha1"),',
    '  sha256: digestHex("sha256"),',
    '  sha512: digestHex("sha512"),',
    '  createMD5: makeHasher("md5"),',
    '  createSHA1: makeHasher("sha1"),',
    '  createSHA256: makeHasher("sha256"),',
    '  createSHA512: makeHasher("sha512"),',
    '};',
  ].join('\n'),
  'bunfig': [
    'async function loadConfig(options) { return (options && options.defaultConfig) || {}; }',
    'module.exports = { loadConfig, config: loadConfig, default: { loadConfig, config: loadConfig } };',
  ].join('\n'),
}

const HOME_APP_ZLIB_BROTLI_SHIM: string = [
  'const base = (globalThis.__home_require || globalThis.__zigjs_require)("node:zlib");',
  'const unsupported = (name) => (...args) => {',
  '  const cb = args[args.length - 1];',
  '  const err = new Error(`node:zlib ${name} is not available in this desktop runtime`);',
  '  if (typeof cb === "function") return cb(err);',
  '  throw err;',
  '};',
  'const constants = Object.assign({ BROTLI_PARAM_QUALITY: 1 }, base.constants || {});',
  'module.exports = Object.assign({}, base, {',
  '  constants,',
  '  brotliCompress: typeof base.brotliCompress === "function" ? base.brotliCompress : unsupported("brotliCompress"),',
  '  brotliDecompress: typeof base.brotliDecompress === "function" ? base.brotliDecompress : unsupported("brotliDecompress"),',
  '  brotliCompressSync: typeof base.brotliCompressSync === "function" ? base.brotliCompressSync : unsupported("brotliCompressSync"),',
  '  brotliDecompressSync: typeof base.brotliDecompressSync === "function" ? base.brotliDecompressSync : unsupported("brotliDecompressSync"),',
  '});',
].join('\n')

/**
 * Default builtin shims merged into `bundleForHomeApp` so slim standalone Home
 * runtimes satisfy `util.promisify(zlib.brotli*)` imports at module load.
 */
export const HOME_APP_DEFAULT_BUILTIN_SHIMS: Record<string, string> = {
  'node:zlib': HOME_APP_ZLIB_BROTLI_SHIM,
  'zlib': HOME_APP_ZLIB_BROTLI_SHIM,
}

export const HOME_APP_RUNTIME_PRELUDE: string = [
  '(() => {',
  '  const req = globalThis.__home_require || globalThis.__zigjs_require;',
  '  if (typeof req !== "function") return;',
  '  const getBuiltinModule = (id) => { try { return req(id); } catch { return undefined; } };',
  '  const targets = [globalThis.process];',
  '  try { const proc = req("node:process"); if (proc && proc !== globalThis.process) targets.push(proc); } catch {}',
  '  for (const target of targets) {',
  '    if (target && typeof target.getBuiltinModule !== "function") target.getBuiltinModule = getBuiltinModule;',
  '  }',
  '})();',
].join('')

export const HOME_APP_PRUNED_MODULE_SHIM: string = [
  'const noop = () => {};',
  'const noopAsync = async () => ({});',
  'const targetFn = function () { return {}; };',
  'const proxy = new Proxy(targetFn, {',
  '  get(_t, prop) {',
  '    if (prop === "__esModule") return true;',
  '    if (prop === "default") return proxy;',
  '    if (prop === "then" || typeof prop === "symbol") return undefined;',
  '    return proxy;',
  '  },',
  '  apply() { return {}; },',
  '  construct() { return {}; },',
  '});',
  'const fallbackProto = new Proxy(Object.create(Function.prototype), {',
  '  get(target, prop) {',
  '    if (prop === "__esModule") return true;',
  '    if (prop === "default") return proxy;',
  '    if (prop === "then" || typeof prop === "symbol") return undefined;',
  '    if (prop in Object.prototype) return Reflect.get(target, prop);',
  '    return proxy;',
  '  },',
  '});',
  'Object.setPrototypeOf(targetFn, fallbackProto);',
  'targetFn.__esModule = true;',
  'targetFn.default = proxy;',
  'targetFn.noop = noop;',
  'targetFn.noopAsync = noopAsync;',
  'module.exports = proxy;',
].join('\n')

/**
 * Heavy server-only Stacks packages referenced only by dynamic imports inside
 * `stacksAgentHandler` when `appRoutes` is enabled; pruned for `appRoutes: false`
 * standalone desktop agents.
 */
export const HOME_APP_PRUNED_PACKAGES: readonly RegExp[] = [
  /^@stacksjs\/config(?:\/.*)?$/,
  /^@stacksjs\/server(?:\/.*)?$/,
  /^@stacksjs\/router$/,
  /^@stacksjs\/stx(?:\/.*)?$/,
  /^@stacksjs\/database(?:\/.*)?$/,
  /^@stacksjs\/orm(?:\/.*)?$/,
  /^@stacksjs\/ts-cloud(?:\/.*)?$/,
  /^@stacksjs\/ts-faker(?:\/.*)?$/,
  /^@stacksjs\/payments(?:\/.*)?$/,
  /^@stacksjs\/mail(?:\/.*)?$/,
  /^@stacksjs\/notifications(?:\/.*)?$/,
  /^@stacksjs\/realtime(?:\/.*)?$/,
  /^@stacksjs\/search-engine(?:\/.*)?$/,
  /^@stacksjs\/bun-queue(?:\/.*)?$/,
]

/**
 * Pruned server/cloud/template/payment packages for full Stacks desktop apps
 * (`appRoutes: true`, `database`, `config: true`, or `processes`), keeping
 * `@stacksjs/{config,server,router,database,orm}` intact.
 */
export const HOME_APP_FULL_APP_PRUNED_PACKAGES: readonly RegExp[] = [
  /^@stacksjs\/stx(?:\/.*)?$/,
  /^@stacksjs\/ts-cloud(?:\/.*)?$/,
  /^@stacksjs\/ts-faker(?:\/.*)?$/,
  /^@stacksjs\/payments(?:\/.*)?$/,
  /^stripe(?:\/.*)?$/,
  /^@stacksjs\/mail(?:\/.*)?$/,
  /^@stacksjs\/email(?:\/.*)?$/,
  /^@stacksjs\/notifications(?:\/.*)?$/,
  /^@stacksjs\/realtime(?:\/.*)?$/,
  /^@stacksjs\/search-engine(?:\/.*)?$/,
  /^@stacksjs\/bun-queue(?:\/.*)?$/,
  /^@stacksjs\/queue(?:\/.*)?$/,
  /^@stacksjs\/socials(?:\/.*)?$/,
  /^@stacksjs\/debugbar(?:\/.*)?$/,
  /^@stacksjs\/clapp(?:\/.*)?$/,
  /^@stacksjs\/ts-(?:avif|heic|bmp|svg)(?:\/.*)?$/,
  /^dynamodb-tooling(?:\/.*)?$/,
  /^ts-images(?:\/.*)?$/,
  /^ts-syntax-highlighter(?:\/.*)?$/,
  /^localtunnels(?:\/.*)?$/,
  /^ts-videos(?:\/.*)?$/,
  /^ts-qr-codes(?:\/.*)?$/,
]

const HOME_APP_PRUNED_STORAGE_ADAPTER_FILTER: RegExp = /(?:\.\/adapters\/(?:azure|gcs|s3|sftp)|\.\/drivers\/aws|\.\.?\/(?:azure-signing|s3-presigned-post|tus))(?:\.js)?$/

export interface BundleForHomeAppOptions {
  readonly minify?: boolean
  readonly root?: string
  readonly builtinShims?: Record<string, string>
  readonly packageShims?: Record<string, string>
  readonly prunePackages?: readonly RegExp[]
  readonly prelude?: string
}

export interface SlimZigJsToolchain {
  readonly source: string
  readonly library: string
}

export function sha256File(filePath: string): string {
  const hash = createHash('sha256')
  hash.update(fs.readFileSync(filePath))
  return hash.digest('hex')
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Resolve a local ReleaseSmall `zig-js` static library when available on this
 * machine, cutting the compiled Craft AppKit host from ~15 MB down to ~4.5 MB.
 * Opt out with `CRAFT_ZIG_JS_SLIM=0`.
 */
export function resolveSlimZigJs(
  minimumSystemVersion: string,
  env: Record<string, string | undefined> = process.env,
): SlimZigJsToolchain | undefined {
  if (env.CRAFT_ZIG_JS_SLIM === '0')
    return undefined

  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
  const defaultLib = path.join(
    homedir(),
    '.cache/craft/toolchain',
    `zig-js-slim-${arch}-macos.${minimumSystemVersion}`,
    'lib/libzig-js.a',
  )
  const envSrc = env.CRAFT_ZIG_JS_SOURCE?.trim()
  const envLib = env.CRAFT_ZIG_JS_LIB?.trim()
  const source = envSrc ? path.resolve(envSrc) : path.join(homedir(), 'Code/Libraries/zig-js')
  const library = envLib ? path.resolve(envLib) : defaultLib

  if (fs.existsSync(library) && fs.existsSync(path.join(source, 'include/module.modulemap')))
    return { source, library }

  return undefined
}

function normalizeArchiveEntryPath(entryPath: string): string {
  return entryPath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
}

function extractZipEntry(zipBytes: Buffer, expectedEntry: string): Buffer {
  const minEocdOffset = Math.max(0, zipBytes.length - 65557)
  let eocdOffset = -1

  for (let i = zipBytes.length - 22; i >= minEocdOffset; i--) {
    if (zipBytes.readUInt32LE(i) === 0x06054B50) {
      eocdOffset = i
      break
    }
  }

  if (eocdOffset < 0)
    throw new Error('Invalid zip archive: missing end-of-central-directory record')

  const totalEntries = zipBytes.readUInt16LE(eocdOffset + 10)
  const cdSize = zipBytes.readUInt32LE(eocdOffset + 12)
  const cdOffset = zipBytes.readUInt32LE(eocdOffset + 16)
  if (cdOffset + cdSize > zipBytes.length)
    throw new Error('Invalid zip archive: central directory exceeds archive bounds')

  const target = normalizeArchiveEntryPath(expectedEntry)
  let cursor = cdOffset

  for (let entryIndex = 0; entryIndex < totalEntries; entryIndex++) {
    if (cursor + 46 > cdOffset + cdSize || zipBytes.readUInt32LE(cursor) !== 0x02014B50)
      throw new Error('Invalid zip archive: malformed central directory header')

    const method = zipBytes.readUInt16LE(cursor + 10)
    const compressedSize = zipBytes.readUInt32LE(cursor + 20)
    const uncompressedSize = zipBytes.readUInt32LE(cursor + 24)
    const nameLen = zipBytes.readUInt16LE(cursor + 28)
    const extraLen = zipBytes.readUInt16LE(cursor + 30)
    const commentLen = zipBytes.readUInt16LE(cursor + 32)
    const localHeaderOffset = zipBytes.readUInt32LE(cursor + 42)
    const name = normalizeArchiveEntryPath(zipBytes.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8'))
    cursor += 46 + nameLen + extraLen + commentLen

    if (name !== target)
      continue

    if (localHeaderOffset + 30 > zipBytes.length || zipBytes.readUInt32LE(localHeaderOffset) !== 0x04034B50)
      throw new Error(`Invalid zip archive: malformed local header for "${expectedEntry}"`)

    const lhNameLen = zipBytes.readUInt16LE(localHeaderOffset + 26)
    const lhExtraLen = zipBytes.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataEnd > zipBytes.length)
      throw new Error(`Invalid zip archive: entry "${expectedEntry}" exceeds archive bounds`)

    const compressed = zipBytes.subarray(dataStart, dataEnd)
    let extracted: Buffer
    if (method === 0)
      extracted = Buffer.from(compressed)
    else if (method === 8)
      extracted = inflateRawSync(compressed)
    else
      throw new Error(`Unsupported zip compression method ${method} for "${expectedEntry}"`)

    if (extracted.length !== uncompressedSize)
      throw new Error(`Invalid zip archive: entry "${expectedEntry}" size mismatch (expected ${uncompressedSize}, got ${extracted.length})`)

    return extracted
  }

  throw new Error(`Archive did not contain expected executable "${expectedEntry}"`)
}

/**
 * Extract the target executable from a downloaded `home-lang/home` release
 * archive (`.tar.gz`, `.zip`, or raw binary) without spawning shell tools.
 */
export async function extractHomeAppBinary(
  archiveBytes: Buffer | Uint8Array,
  asset: HomeAppAsset,
): Promise<Buffer> {
  const bytes = Buffer.isBuffer(archiveBytes) ? archiveBytes : Buffer.from(archiveBytes)
  const format = asset.archiveFormat ?? 'raw'
  if (format === 'raw')
    return bytes

  const expectedEntry = normalizeArchiveEntryPath(asset.archiveEntry ?? (asset.filename.endsWith('.exe') ? 'home.exe' : 'home'))

  if (format === 'tar.gz') {
    const files = await new Bun.Archive(bytes).files()

    for (const [entryPath, file] of files) {
      if (normalizeArchiveEntryPath(entryPath) === expectedEntry)
        return Buffer.from(await file.arrayBuffer())
    }

    throw new Error(`Archive ${asset.url} did not contain expected executable "${expectedEntry}"`)
  }

  if (format === 'zip')
    return extractZipEntry(bytes, expectedEntry)

  throw new Error(`Unsupported home runtime archive format: ${String(format)}`)
}

export interface ResolveHomeAppRuntimeOptions {
  readonly root?: string
  readonly cacheDir?: string
  readonly verifyEnvHash?: boolean
  readonly env?: Record<string, string | undefined>
  readonly fetch?: (url: string, init?: RequestInit) => Promise<Response>
  readonly asset?: HomeAppAsset
}

/**
 * Resolve a unified `home` standalone runtime binary for the given target:
 * 1. Explicit env override (`HOME_APP_RUNTIME_<TARGET>`, `HOME_APP_RUNTIME`, `ZIG_JS_RUNTIME`)
 * 2. Cached release binary under project `storage/framework/cache/home-app/` or `~/.cache/stacks/home-app/`
 * 3. Download from `home-lang/home` GitHub Releases with strict SHA-256 verification
 *    on both the downloaded archive and extracted executable.
 */
export async function resolveHomeAppRuntime(
  target: HomeAppTarget,
  options: ResolveHomeAppRuntimeOptions = {},
): Promise<string> {
  const asset = options.asset ?? HOME_APP_ASSETS[target]
  const env = options.env ?? process.env
  const targetEnvKey = `HOME_APP_RUNTIME_${target.toUpperCase().replace(/-/g, '_')}`
  const envOverride = [
    env[targetEnvKey],
    env.HOME_APP_RUNTIME,
    env.ZIG_JS_RUNTIME,
  ].find((candidate): candidate is string => Boolean(candidate && candidate.trim()))

  if (envOverride) {
    const resolved = path.resolve(envOverride.trim())
    if (!fs.existsSync(resolved))
      throw new Error(`Configured home-app runtime does not exist: ${resolved}`)

    if (options.verifyEnvHash) {
      const actual = sha256File(resolved)
      if (actual !== asset.sha256)
        throw new Error(`SHA-256 mismatch for ${resolved}: expected ${asset.sha256}, got ${actual}`)
    }

    return resolved
  }

  const releaseTag = asset.releaseTag ?? HOME_APP_TAG
  const sharedCacheDir = path.join(homedir(), '.cache/stacks/home-app', releaseTag)
  const projectCacheDir = options.root ? path.join(options.root, 'storage/framework/cache/home-app', releaseTag) : undefined
  const cacheDir = options.cacheDir ?? sharedCacheDir
  const candidateDirs = [options.cacheDir, projectCacheDir, sharedCacheDir].filter((dir): dir is string => Boolean(dir))

  for (const dir of candidateDirs) {
    const cached = path.join(dir, asset.filename)
    if (!fs.existsSync(cached))
      continue

    const actual = sha256File(cached)

    if (actual === asset.sha256) {
      if (process.platform !== 'win32' && !cached.endsWith('.exe'))
        fs.chmodSync(cached, 0o755)
      return cached
    }

    fs.rmSync(cached, { force: true })
  }

  const cached = path.join(cacheDir, asset.filename)
  fs.mkdirSync(cacheDir, { recursive: true })
  const fetcher = options.fetch ?? ((url: string, init?: RequestInit) => fetch(url, init))
  const response = await fetcher(asset.url, { redirect: 'follow' })
  if (!response.ok) {
    throw new Error(
      `Could not download ${asset.url}: HTTP ${response.status}. `
      + `Set ${targetEnvKey} / HOME_APP_RUNTIME to a local Home binary, or set DESKTOP_AGENT_RUNTIME=bun to compile with Bun instead.`,
    )
  }

  const downloaded = Buffer.from(await response.arrayBuffer())

  if (asset.archiveSha256) {
    const archiveHash = createHash('sha256').update(downloaded).digest('hex')
    if (archiveHash !== asset.archiveSha256)
      throw new Error(`SHA-256 mismatch for ${asset.url}: expected ${asset.archiveSha256}, got ${archiveHash}`)
  }

  const binaryBytes = await extractHomeAppBinary(downloaded, asset)
  const actual = createHash('sha256').update(binaryBytes).digest('hex')

  if (actual !== asset.sha256) {
    const label = asset.archiveFormat && asset.archiveFormat !== 'raw' ? 'Extracted binary SHA-256 mismatch' : 'SHA-256 mismatch'
    throw new Error(`${label} for ${asset.url}: expected ${asset.sha256}, got ${actual}`)
  }

  const tmp = `${cached}.${process.pid}.tmp`
  fs.writeFileSync(tmp, binaryBytes)
  if (process.platform !== 'win32' && !cached.endsWith('.exe'))
    fs.chmodSync(tmp, 0o755)
  fs.renameSync(tmp, cached)
  return cached
}

/**
 * Bundle a TypeScript/JavaScript entrypoint into a single minified JS bundle
 * ready to execute under `home-app` (`launcher.bundle.js` or `.zst`).
 */
export async function bundleForHomeApp(
  entrypoint: string,
  virtualOutfile: string,
  options: BundleForHomeAppOptions = {},
): Promise<string> {
  const builtinShims = { ...HOME_APP_DEFAULT_BUILTIN_SHIMS, ...options.builtinShims }
  const packageShims = options.packageShims ?? HOME_APP_DEFAULT_PACKAGE_SHIMS
  const packageShimNames = Object.keys(packageShims)
  const packageShimFilter = packageShimNames.length > 0
    ? new RegExp(`^(?:${packageShimNames.map(escapeRegExp).join('|')})$`)
    : undefined
  const pruneRegexes = options.prunePackages ?? HOME_APP_PRUNED_PACKAGES

  const built = await Bun.build({
    entrypoints: [entrypoint],
    target: 'browser',
    // Home runs what a package made for Bun, not what it made for browsers.
    conditions: ['bun'],
    format: 'esm',
    minify: options.minify ?? true,
    define: {
      'import.meta.url': JSON.stringify(`file:///${virtualOutfile.replace(/\\/g, '/').replace(/^\/+/, '')}`),
      'import.meta.dir': JSON.stringify(path.dirname(virtualOutfile)),
      'import.meta.path': JSON.stringify(virtualOutfile),
      'import.meta.main': 'false',
    },
    plugins: [{
      name: 'home-app-bundler',
      setup(build) {
        build.onResolve({ filter: HOME_APP_BUILTIN_FILTER }, args => ({
          path: args.path,
          namespace: 'home-app-builtin',
        }))
        build.onLoad({ filter: /.*/, namespace: 'home-app-builtin' }, args => ({
          contents: builtinShims[args.path] ?? `module.exports = (globalThis.__home_require || globalThis.__zigjs_require)(${JSON.stringify(args.path)});`,
          loader: 'js',
        }))

        if (packageShimFilter) {
          build.onResolve({ filter: packageShimFilter }, args => ({
            path: args.path,
            namespace: 'home-app-pkg-shim',
          }))
          build.onLoad({ filter: /.*/, namespace: 'home-app-pkg-shim' }, args => ({
            contents: packageShims[args.path] ?? HOME_APP_PRUNED_MODULE_SHIM,
            loader: 'js',
          }))
        }

        for (const regex of pruneRegexes) {
          build.onResolve({ filter: regex }, args => ({
            path: args.path,
            namespace: 'home-app-pruned',
          }))
        }

        if (pruneRegexes.length > 0) {
          build.onResolve({ filter: HOME_APP_PRUNED_STORAGE_ADAPTER_FILTER }, (args) => {
            if (args.importer.includes('@stacksjs/storage') || args.importer.includes('@stacksjs\\storage')) {
              return { path: args.path, namespace: 'home-app-pruned' }
            }

            return undefined
          })
        }

        build.onLoad({ filter: /.*/, namespace: 'home-app-pruned' }, () => ({
          contents: HOME_APP_PRUNED_MODULE_SHIM,
          loader: 'js',
        }))
      },
    }],
  })

  if (!built.success)
    throw new Error(`Bundling ${entrypoint} for home-app failed: ${built.logs.map(l => l.message).join('; ')}`)

  const output = built.outputs[0]
  if (!output)
    throw new Error(`Bundling ${entrypoint} for home-app produced no output.`)

  const rawCode = (await output.text())
    .replace(/^#![^\n]*\n/, '')
    .replace(/\bimport\s+([$\w]+)\s+from\s*["'](?:node:)?process["'];?/g, 'const $1=globalThis.process;')
    .replace(/\bimport\.meta\.require\b/g, '(globalThis.__home_require||globalThis.__zigjs_require)')
    .replace(/\bimport\.meta\.resolve\b/g, '(s=>s)')
  const prelude = [HOME_APP_RUNTIME_PRELUDE, options.prelude].filter(Boolean).join('\n')
  return `(async () => {\n${prelude}\n${rawCode}\n})().catch(e => { console.error(e && e.stack ? e.stack : String(e)); process.exit(1); });\n`
}

/**
 * Patch a Windows PE32/PE32+ binary's Optional Header Subsystem field from
 * Console (3) to Windows GUI (2) so launching the executable does not flash a
 * console window.
 */
export function patchPeSubsystemGui(bytes: Buffer): boolean {
  if (bytes.length < 0x40 || bytes[0] !== 0x4D || bytes[1] !== 0x5A)
    return false

  const peOff = bytes.readUInt32LE(0x3C)
  if (peOff + 24 + 70 > bytes.length)
    return false
  if (bytes[peOff] !== 0x50 || bytes[peOff + 1] !== 0x45 || bytes[peOff + 2] !== 0 || bytes[peOff + 3] !== 0)
    return false

  const optOff = peOff + 24
  const magic = bytes.readUInt16LE(optOff)
  if (magic !== 0x10B && magic !== 0x20B)
    return false

  bytes.writeUInt16LE(2, optOff + 68)
  bytes.writeUInt32LE(0, optOff + 64)
  return true
}

/**
 * Compress a JS bundle with zstd level 19 for `home-app` sibling auto-boot
 * (`../Resources/launcher.bundle.js.zst`).
 */
export function compressHomeAppBundleZstd(bundleJs: string | Uint8Array): Uint8Array {
  const input = typeof bundleJs === 'string' ? Buffer.from(bundleJs, 'utf8') : Buffer.from(bundleJs)
  return Bun.zstdCompressSync(input, { level: 19 })
}

/** Map a Stacks desktop target (`darwin-arm64`, `linux-x64`, `win32-x64`) to its published Home runtime target, or undefined if none exists. */
export function homeAppTargetFor(target: string): HomeAppTarget | undefined {
  const normalized = target.startsWith('win32-') ? `windows-${target.slice('win32-'.length)}` : target
  return normalized in HOME_APP_ASSETS ? normalized as HomeAppTarget : undefined
}

/** The published Home runtime for a Node platform and architecture. */
export function homeAppTarget(platform: string = process.platform, arch: string = process.arch): HomeAppTarget {
  const target = `${platform === 'win32' ? 'windows' : platform}-${arch}`
  if (!(target in HOME_APP_ASSETS))
    throw new Error(`Home has no published runtime for ${target}. Use the Bun runtime there: DESKTOP_RUNTIME=bun.`)

  return target as HomeAppTarget
}

export interface BuildHomeAppLauncherOptions {
  /** The app's own `app/Desktop/launcher.ts`. */
  readonly entry: string
  /** Where the executable goes. */
  readonly outfile: string
  /** The directory that becomes the app's resources. */
  readonly resourcesDir: string
  readonly root: string
  readonly minify?: boolean
  /** A Home executable to use in place of the published one. */
  readonly runtime?: string
}

/**
 * Package an app's own launcher on Home: the runtime is copied as published, so
 * signing covers it unmodified, and finds the launcher in the app's resources.
 */
export async function buildHomeAppLauncher(options: BuildHomeAppLauncherOptions): Promise<{ executableBytes: number, bundleBytes: number }> {
  const runtime = options.runtime ?? await resolveHomeAppRuntime(homeAppTarget(), { root: options.root })
  const bundle = compressHomeAppBundleZstd(await bundleForHomeApp(options.entry, options.outfile, {
    root: options.root,
    minify: options.minify,
    // The launcher is the app's code, so nothing it imports is left out.
    prunePackages: [],
    packageShims: { 'hash-wasm': HOME_APP_DEFAULT_PACKAGE_SHIMS['hash-wasm']! },
  }))
  fs.mkdirSync(options.resourcesDir, { recursive: true })
  fs.writeFileSync(path.join(options.resourcesDir, 'launcher.bundle.js.zst'), bundle)
  fs.mkdirSync(path.dirname(options.outfile), { recursive: true })
  fs.copyFileSync(runtime, options.outfile)
  fs.chmodSync(options.outfile, 0o755)
  return { executableBytes: fs.statSync(options.outfile).size, bundleBytes: bundle.length }
}

/**
 * Build a compact Retina `.icns` container directly from PNG icon chunks,
 * cutting AppIcon.icns from ~1.2 MB down to ~200-350 KB without visual loss.
 */
export function buildOptimizedIcns(sourcePng: string, outIcns: string, scratch: string): void {
  const specs: Array<{ type: string, size: number }> = [
    { type: 'icp4', size: 16 },
    { type: 'icp5', size: 32 },
    { type: 'icp6', size: 64 },
    { type: 'ic07', size: 128 },
    { type: 'ic08', size: 256 },
    { type: 'ic09', size: 512 },
    { type: 'ic10', size: 1024 },
  ]

  const hasFfmpeg = (() => {
    try {
      execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
      return true
    }
    catch {
      return false
    }
  })()

  fs.mkdirSync(scratch, { recursive: true })
  const chunks: Buffer[] = []

  for (const spec of specs) {
    const rawPng = path.join(scratch, `raw-${spec.size}.png`)
    const finalPng = path.join(scratch, `opt-${spec.size}.png`)
    execFileSync('sips', ['-z', String(spec.size), String(spec.size), sourcePng, '--out', rawPng], { stdio: 'ignore' })

    if (hasFfmpeg) {
      try {
        execFileSync('ffmpeg', [
          '-y',
          '-loglevel',
          'error',
          '-i',
          rawPng,
          '-vf',
          'split[s0][s1];[s0]palettegen=max_colors=256:reserve_transparent=1:stats_mode=single[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3',
          '-compression_level',
          '100',
          finalPng,
        ], { stdio: 'ignore' })
      }
      catch {
        fs.copyFileSync(rawPng, finalPng)
      }
    }
    else {
      fs.copyFileSync(rawPng, finalPng)
    }

    const rawBytes = fs.readFileSync(rawPng)
    const optBytes = fs.readFileSync(finalPng)
    const pngBytes = optBytes.length < rawBytes.length ? optBytes : rawBytes
    const header = Buffer.alloc(8)
    header.write(spec.type, 0, 4, 'ascii')
    header.writeUInt32BE(8 + pngBytes.length, 4)
    chunks.push(header, pngBytes)
  }

  const totalLen = 8 + chunks.reduce((sum, b) => sum + b.length, 0)
  const fileHeader = Buffer.alloc(8)
  fileHeader.write('icns', 0, 4, 'ascii')
  fileHeader.writeUInt32BE(totalLen, 4)
  fs.mkdirSync(path.dirname(outIcns), { recursive: true })
  fs.writeFileSync(outIcns, Buffer.concat([fileHeader, ...chunks]))
}
