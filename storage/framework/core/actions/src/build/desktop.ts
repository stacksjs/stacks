import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { corePath, projectPath, storagePath } from '@stacksjs/path'
import { assertDesktopReleaseChannel, buildHomeAppLauncher, desktopLauncherCompileArgs, hasUserlandDesktopLauncher, isCraftActivationScript, loadDesktopConfig, resolveCraftExecutable, resolveDesktopLauncher } from '@stacksjs/desktop-build'
import { runBuildStep } from './run-build-step'

const outputDir = storagePath('framework/desktop-dist')
const launcherName = process.platform === 'win32' ? 'stacks-desktop.exe' : 'stacks-desktop'
const runtimeName = process.platform === 'win32' ? 'craft-runtime.exe' : 'craft-runtime'
const appUrl = process.env.DESKTOP_URL || process.env.APP_URL
const releaseChannel = process.env.DESKTOP_RELEASE_CHANNEL === 'stable' ? 'stable' : 'experimental'
const support = assertDesktopReleaseChannel(releaseChannel)

// An app that owns its launcher decides for itself what the window opens —
// typically a server it starts on loopback, whose port is not known until it
// runs. Demanding a URL up front is only meaningful for the framework launcher,
// which has nothing else to go on.
const ownsLauncher = hasUserlandDesktopLauncher(projectPath())
const local = (await loadDesktopConfig(projectPath()))?.launcher
if (local && !ownsLauncher)
  throw new Error('desktop.launcher requires app/Desktop/launcher.ts')

if (!appUrl && !ownsLauncher) {
  throw new Error(
    'Desktop builds require APP_URL or DESKTOP_URL so the native app knows which Stacks application to open. '
    + 'An app that opens something local instead can supply its own app/Desktop/launcher.ts.',
  )
}

const url = appUrl
  ? new URL(/^https?:\/\//.test(appUrl) ? appUrl : `https://${appUrl}`)
  : null
const resolvedCraft = resolveCraftExecutable()
// Prefer the dedicated webview-only Craft binary (~2 MB vs ~15 MB full Craft)
// when it sits beside `craft` and the caller did not pin an explicit CRAFT_BIN.
// Launcher apps host a WKWebView window and never evaluate JS via Craft's
// embedded JS runtime, so shipping the full binary wastes ~13 MB uncompressed.
const craftBinary = (() => {
  if (process.env.CRAFT_BIN) return resolvedCraft
  const siblingName = process.platform === 'win32' ? 'craft-webview.exe' : 'craft-webview'
  if (basename(resolvedCraft).toLowerCase() !== siblingName) {
    const webviewSibling = join(dirname(resolvedCraft), siblingName)
    if (existsSync(webviewSibling) && !isCraftActivationScript(webviewSibling))
      return webviewSibling
  }
  return resolvedCraft
})()

// The runtime is copied verbatim into the bundle, so it has to be the native
// executable. A dev wrapper script points at a path outside the bundle and
// would leave every shipped app broken on first launch.
if (isCraftActivationScript(craftBinary)) {
  throw new Error(
    `CRAFT_BIN points at a script, not a native binary: ${craftBinary}. `
    + 'Point it at the compiled Craft executable (packages/zig/zig-out/bin/craft).',
  )
}

if (existsSync(outputDir))
  rmSync(outputDir, { recursive: true })
mkdirSync(outputDir, { recursive: true })

if (local?.views || local?.sqliteMigrations || local?.resources) {
  const { stageLauncherResources } = await import('./desktop-launcher-resources')
  await stageLauncherResources(projectPath(), join(outputDir, 'resources'), local)
}

// Rebuild the desktop package only when its source is present — inside this
// monorepo. A consumer app installs it prebuilt and has no `src` to compile.
const desktopSource = corePath('desktop')
if (existsSync(join(desktopSource, 'package.json')) && existsSync(join(desktopSource, 'src')))
  await runBuildStep('bun run build', { cwd: desktopSource, describe: 'The desktop package build' })

// Argv form, not a command string: the underlying runCommand splits a string
// on whitespace, so a quoted path arrived at bun with its quotes still attached
// and any path containing a space would have split in half.
//
// `--minify` because this binary ships to users and is never read by anyone:
// measured at 6.9 MB off a real app (83.9 → 77.0 MB), with the agent serving
// its whole route tree and the worker subcommand producing identical output.
// The framework already minifies the server build and buddy's own binary.
//
// `DESKTOP_MINIFY=false` opts out. Minification renames functions and classes,
// and a launcher can pull in arbitrary application code — anything reading
// `fn.name`, or keying on a constructor name, breaks in a way that only shows
// up in the packaged build. An app that hits that should be able to ship
// without waiting on a framework release.
const minify = process.env.DESKTOP_MINIFY !== 'false'
const launcherEntry = resolveDesktopLauncher(projectPath())
const launcherOutfile = join(outputDir, launcherName)
const runtime = process.env.DESKTOP_RUNTIME ?? local?.runtime
const useZigJs = process.env.DESKTOP_RUNTIME === 'zig-js'
  || (process.platform === 'darwin' && process.env.DESKTOP_RUNTIME !== 'bun' && !process.env.DESKTOP_BUN_EXECUTABLE && Boolean(process.env.ZIG_JS_RUNTIME))
if (runtime === 'home') {
  const built = await buildHomeAppLauncher({
    entry: launcherEntry,
    outfile: launcherOutfile,
    resourcesDir: join(outputDir, 'resources'),
    root: projectPath(),
    minify,
  })
  log.info(`Packaged the desktop launcher on Home (${(built.executableBytes / 1024 / 1024).toFixed(1)} MB runtime, ${(built.bundleBytes / 1024).toFixed(1)} KB script)`)
}
else if (useZigJs) {
  const { compileWithZigJsRuntime } = await import('./zig-js-compile')
  const built = await compileWithZigJsRuntime({
    entry: launcherEntry,
    outfile: launcherOutfile,
    bundleOutfile: process.platform === 'darwin' ? join(outputDir, 'resources', 'launcher.bundle.js') : undefined,
    cwd: projectPath(),
    minify,
  })
  log.info(`Packaged desktop launcher with slim zig-js-runtime (${(built.executableBytes / 1024 / 1024).toFixed(2)} MB binary + ${(built.bundleBytes / 1024).toFixed(1)} KB bundle)`)
}
else {
  await runBuildStep(
    ['bun', ...desktopLauncherCompileArgs({ entry: launcherEntry, outfile: launcherOutfile, minify, runtimeExecutable: process.env.DESKTOP_BUN_EXECUTABLE })],
    { cwd: projectPath(), describe: 'Compiling the desktop launcher' },
  )
}

copyFileSync(craftBinary, join(outputDir, runtimeName))
if (process.platform !== 'win32') {
  chmodSync(join(outputDir, launcherName), 0o755)
  chmodSync(join(outputDir, runtimeName), 0o755)
}

const trayOnly = process.env.STACKS_BUILD_TRAY === '1'
writeFileSync(join(outputDir, 'desktop.json'), `${JSON.stringify({
  url: url ? url.toString().replace(/\/$/, '') : '',
  title: local?.appName ?? process.env.APP_NAME ?? 'Stacks',
  bundleId: local?.bundleId,
  width: 1400,
  height: 900,
  darkMode: false,
  systemTray: true,
  hideDockIcon: trayOnly,
  releaseChannel,
  platform: process.platform,
  architecture: process.arch,
  // Read by `build:dmg`, which cannot otherwise tell a bundle that talks to a
  // remote origin from one that only ever talks to itself — and the two want
  // very different App Transport Security.
  launcher: ownsLauncher ? 'userland' : 'framework',
}, null, 2)}\n`)

const gitResult = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: projectPath() })
if (gitResult.exitCode !== 0) throw new Error('Desktop builds require an exact Git source revision')
const sourceRevision = gitResult.stdout.toString().trim()

// Provenance must name the repository that was actually built. Hardcoding the
// Stacks repo made every consumer app's build claim it came from Stacks.
const remoteResult = Bun.spawnSync(['git', 'remote', 'get-url', 'origin'], { cwd: projectPath() })
const sourceRepository = remoteResult.exitCode === 0
  ? remoteResult.stdout.toString().trim().replace(/\.git$/, '')
  : 'unknown'
const artifacts = [launcherName, runtimeName, 'desktop.json'].map((name) => {
  const contents = readFileSync(join(outputDir, name))
  return { name, bytes: contents.byteLength, sha256: createHash('sha256').update(contents).digest('hex') }
})
writeFileSync(join(outputDir, 'provenance.json'), `${JSON.stringify({
  schemaVersion: '1.0.0',
  sourceRepository,
  sourceRevision,
  builtWith: { bun: Bun.version, craftSha256: artifacts.find(artifact => artifact.name === runtimeName)?.sha256 },
  target: { platform: process.platform, architecture: process.arch, status: support.status, osVersions: support.osVersions },
  releaseChannel,
  artifacts,
}, null, 2)}\n`)
writeFileSync(join(outputDir, 'checksums.sha256'), `${artifacts.map(artifact => `${artifact.sha256}  ${artifact.name}`).join('\n')}\n`)

log.success(`Built Craft desktop application in ${outputDir}`)
if (ownsLauncher)
  log.info(`Using this application's own launcher (${launcherEntry}).`)
