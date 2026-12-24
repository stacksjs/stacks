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

export const HOME_APP_VERSION = '0.3.6'
export const HOME_APP_TAG: string = `home-app-v${HOME_APP_VERSION}`
export const HOME_APP_REPO = 'home-lang/home'

export type HomeAppTarget = 'darwin-arm64' | 'linux-x64' | 'windows-x64'

export interface HomeAppAsset {
  readonly filename: string
  readonly url: string
  readonly sha256: string
}

const RELEASE_BASE = `https://github.com/${HOME_APP_REPO}/releases/download/${HOME_APP_TAG}`

export const HOME_APP_ASSETS: Record<HomeAppTarget, HomeAppAsset> = {
  'darwin-arm64': {
    filename: 'home-app-darwin-arm64',
    url: `${RELEASE_BASE}/home-app-darwin-arm64`,
    sha256: '3f564bf95af7590f72f88eb4e8c87979ed8697f8c2718fbd68a21214b3031dd6',
  },
  'linux-x64': {
    filename: 'home-app-linux-x64',
    url: `${RELEASE_BASE}/home-app-linux-x64`,
    sha256: 'b77a6358b9ec5e3d67f06d222f94c52e2efa38d26f63bd8bc670bb60f0c7e379',
  },
  'windows-x64': {
    filename: 'home-app-windows-x64.exe',
    url: `${RELEASE_BASE}/home-app-windows-x64.exe`,
    sha256: '75542ca2a4fe606d292fff115df10a5fb57ec71015350e37d7b70a5de8d236fc',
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
    'module.exports = { md5: digestHex("md5"), sha1: digestHex("sha1"), sha256: digestHex("sha256"), sha512: digestHex("sha512") };',
  ].join('\n'),
  'bunfig': [
    'async function loadConfig(options) { return (options && options.defaultConfig) || {}; }',
    'module.exports = { loadConfig, config: loadConfig, default: { loadConfig, config: loadConfig } };',
  ].join('\n'),
}

export const HOME_APP_PRUNED_MODULE_SHIM: string = [
  'const noop = () => {};',
  'const proxy = new Proxy(function () { return {}; }, {',
  '  get(_t, prop) {',
  '    if (prop === "__esModule") return true;',
  '    if (prop === "default") return proxy;',
  '    if (prop === "then") return undefined;',
  '    return proxy;',
  '  },',
  '  apply() { return {}; },',
  '  construct() { return {}; },',
  '});',
  'module.exports = proxy;',
  'module.exports.default = proxy;',
  'module.exports.noop = noop;',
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

/**
 * Resolve a slim `home-app` binary for the given target:
 * 1. Explicit env override (`HOME_APP_RUNTIME_<TARGET>`, `HOME_APP_RUNTIME`, `ZIG_JS_RUNTIME`)
 * 2. Cached release binary under project `storage/framework/cache/home-app/` or `~/.cache/stacks/home-app/`
 * 3. Download from `home-lang/home` GitHub Releases with strict SHA-256 verification
 */
export async function resolveHomeAppRuntime(
  target: HomeAppTarget,
  options: { root?: string, cacheDir?: string, verifyEnvHash?: boolean } = {},
): Promise<string> {
  const asset = HOME_APP_ASSETS[target]
  const targetEnvKey = `HOME_APP_RUNTIME_${target.toUpperCase().replace(/-/g, '_')}`
  const envOverride = [
    process.env[targetEnvKey],
    process.env.HOME_APP_RUNTIME,
    process.env.ZIG_JS_RUNTIME,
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

  const sharedCacheDir = path.join(homedir(), '.cache/stacks/home-app', HOME_APP_TAG)
  const projectCacheDir = options.root ? path.join(options.root, 'storage/framework/cache/home-app', HOME_APP_TAG) : undefined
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
  const response = await fetch(asset.url, { redirect: 'follow' })
  if (!response.ok)
    throw new Error(`Could not download ${asset.url}: HTTP ${response.status}`)

  const bytes = Buffer.from(await response.arrayBuffer())
  const actual = createHash('sha256').update(bytes).digest('hex')
  if (actual !== asset.sha256)
    throw new Error(`SHA-256 mismatch for ${asset.url}: expected ${asset.sha256}, got ${actual}`)

  const tmp = `${cached}.${process.pid}.tmp`
  fs.writeFileSync(tmp, bytes)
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
  const builtinShims = options.builtinShims ?? {}
  const packageShims = options.packageShims ?? HOME_APP_DEFAULT_PACKAGE_SHIMS
  const packageShimNames = Object.keys(packageShims)
  const packageShimFilter = packageShimNames.length > 0
    ? new RegExp(`^(?:${packageShimNames.map(escapeRegExp).join('|')})$`)
    : undefined
  const pruneRegexes = options.prunePackages ?? HOME_APP_PRUNED_PACKAGES

  const built = await Bun.build({
    entrypoints: [entrypoint],
    target: 'browser',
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
  const prelude = options.prelude ? `${options.prelude}\n` : ''
  return `(async () => {\n${prelude}${rawCode}\n})().catch(e => { console.error(e && e.stack ? e.stack : String(e)); process.exit(1); });\n`
}

/**
 * Compress a JS bundle with zstd level 19 for `home-app` sibling auto-boot
 * (`../Resources/launcher.bundle.js.zst`).
 */
export function compressHomeAppBundleZstd(bundleJs: string | Uint8Array): Uint8Array {
  const input = typeof bundleJs === 'string' ? Buffer.from(bundleJs, 'utf8') : Buffer.from(bundleJs)
  return Bun.zstdCompressSync(input, { level: 19 })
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
          'split[s0][s1];[s0]palettegen=max_colors=256:reserve_transparent=1:stats_mode=single[p];[s1][p]paletteuse=dither=sierra2_4a',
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
