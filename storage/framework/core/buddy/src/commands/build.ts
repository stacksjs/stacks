import type { BuildOptions, CLI, DmgOptions } from '@stacksjs/types'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { intro, log, multiselect, onUnknownSubcommand, outro } from "@stacksjs/cli"
import { Action } from '@stacksjs/enums'
import { hasTTY, isCI } from '@stacksjs/env'
import { projectPath } from '@stacksjs/path'
import { ExitCode } from '@stacksjs/types'
import { DESKTOP_ROOT_ENV, resolveDesktopCommandRoot } from '../launcher'
import { resultFailed } from '../result'

// Load only the action resolver when a build runs. The package root also
// imports generators, database tooling and dev servers that are unrelated to
// the selected target. Keep help lazy and let the child load its own action.
let _runAction: typeof import('@stacksjs/actions/run-action').runAction | undefined

async function runAction(...args: Parameters<typeof import('@stacksjs/actions/run-action').runAction>): ReturnType<typeof import('@stacksjs/actions/run-action').runAction> {
  if (!_runAction) _runAction = (await import('@stacksjs/actions/run-action')).runAction
  return _runAction(...args)
}

interface DesktopBuildTarget {
  action: Action
  packageLauncher?: boolean
}

export async function configuredDesktopAction(native = false, root: string = projectPath()): Promise<DesktopBuildTarget | undefined> {
  if (!existsSync(join(root, 'config/desktop.ts'))) return

  const { loadDesktopConfig } = await import('@stacksjs/desktop-build')
  const config = await loadDesktopConfig(root)
  if (config?.webview && !native) return { action: Action.BuildDesktopWebview }
  if (config?.macos) return { action: Action.BuildDesktopMacos }
  if (config?.launcher) return { action: Action.BuildDesktop, packageLauncher: process.platform === 'darwin' }
}

async function runDesktopBuild(target: DesktopBuildTarget, options: BuildOptions): Promise<boolean> {
  if (!await runBuildAction(target.action, 'desktop application', options))
    return false

  return !target.packageLauncher || await runBuildAction(Action.BuildDmg, 'macOS installer', options)
}

export interface FrameworkAdapterBuildOptions {
  readonly framework: 'react' | 'svelte'
  readonly manifest?: string
  readonly outDir?: string
  readonly elementsImport?: string
  readonly prefix?: string
  readonly root?: string
}

/**
 * Resolve the project's Custom Elements Manifest (`custom-elements.json`) and
 * emit typed React (#1251) or Svelte (#1277) component wrappers and ambient
 * declarations using `@stacksjs/ui`.
 */
export async function buildFrameworkAdapters(options: FrameworkAdapterBuildOptions): Promise<{
  readonly framework: 'react' | 'svelte'
  readonly manifestPath: string
  readonly outDir: string
  readonly components: readonly string[]
  readonly files: ReadonlyArray<{ readonly path: string, readonly bytes: number, readonly sha256: string }>
}> {
  const root = options.root ?? projectPath()
  const candidates = options.manifest
    ? [resolve(root, options.manifest)]
    : [
        join(root, 'storage/framework/libs/components/stx/dist/custom-elements.json'),
        join(root, 'dist/custom-elements.json'),
        join(root, 'custom-elements.json'),
      ]

  const manifestPath = candidates.find(candidate => existsSync(candidate))
  if (!manifestPath) {
    throw new Error(
      `Could not find custom-elements.json (checked: ${candidates.join(', ')}). `
      + 'Run `buddy build:web-components` first or pass `--manifest <path>`.',
    )
  }

  const outDir = resolve(root, options.outDir ?? join('storage/framework/libs/components', options.framework))
  const rawManifest = readFileSync(manifestPath, 'utf8')
  const { generateReactPackage, generateSveltePackage, writeFrameworkAdapterPackage } = await import('@stacksjs/ui')
  const adapterOptions = {
    ...(options.elementsImport ? { elementsImport: options.elementsImport } : {}),
    ...(options.prefix ? { componentPrefix: options.prefix } : {}),
  }
  const pkg = options.framework === 'react'
    ? generateReactPackage(rawManifest, adapterOptions)
    : generateSveltePackage(rawManifest, adapterOptions)
  const written = await writeFrameworkAdapterPackage(pkg, outDir)

  return {
    framework: options.framework,
    manifestPath,
    outDir: written.outDir,
    components: pkg.components,
    files: written.files,
  }
}

export function build(buddy: CLI): void {
  const descriptions = {
    build: 'Build your application, native apps, or packages for production',
    components: 'Build your component library',
    webComponents: 'Build your framework-agnostic web component library',
    elements: 'An alias to the -w flag',
    buddy: 'Build the Buddy binary',
    functions: 'Build your function library',
    libs: 'Build every package configured in config/library.ts',
    desktop: 'Build the desktop application',
    tray: 'Build the system tray application',
    mobile: 'Build the native iOS and Android applications',
    android: 'Build the native Android application',
    ios: 'Build the native iOS application',
    native: 'Build and package native desktop and mobile applications from shared STX/TS sources with offline verification',
    dmg: 'Package the desktop build as a macOS .app inside a .dmg',
    pages: 'Build your frontend',
    docs: 'Build your documentation',
    framework: 'Build Stacks framework',
    cli: 'Build the Buddy CLI binary',
    server: 'Build the Stacks cloud server (Docker image)',
    frontendStatic: 'Build the prerendered marketing/public static site (storage/framework/frontend-dist)',
    select: 'What are you trying to build?',
    project: 'Target a specific project',
    verbose: 'Enable verbose output',
  }

  buddy
    .command('build [type]', descriptions.build)
    .option('-c, --components', descriptions.components)
    .option('-w, --web-components', descriptions.webComponents) // also automatically built via the -c flag
    .option('-e, --elements', descriptions.elements) // alias for --web-components
    .option('-f, --functions', descriptions.functions)
    .option('-l, --libs', descriptions.libs)
    .option('-k, --desktop', descriptions.desktop)
    .option('-t, --tray', descriptions.tray)
    .option('-m, --mobile', descriptions.mobile)
    .option('--android', descriptions.android)
    .option('--ios', descriptions.ios)
    .option('-p, --views', descriptions.pages)
    .option('--pages', descriptions.pages) // alias for --views
    .option('-d, --docs', descriptions.docs)
    .option('-b, --buddy', descriptions.buddy, { default: false })
    .option('-s, --stacks', descriptions.framework, { default: false })
    .option('--project [project]', descriptions.project, { default: false })
    .option('--server', descriptions.server, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (server: string | undefined, options: BuildOptions & { config?: string, root?: string }) => {
      log.debug('Running `buddy build` ...', options)

      if (!applyBuildTarget(server, options)) {
        await log.error(`Unknown build target "${server}". Run \`buddy build --help\` to see available targets.`)
        await log.flush()
        process.exit(ExitCode.InvalidArgument)
      }

      if (options.mobile) {
        options.android = true
        options.ios = true
      }

      const desktopSelection = resolveDesktopCommandRoot(options, projectPath())
      if (desktopSelection.explicit)
        process.env[DESKTOP_ROOT_ENV] = desktopSelection.root
      const defaultDesktop = hasNoOptions(options) ? await configuredDesktopAction(false, desktopSelection.root) : undefined
      if (defaultDesktop) options.desktop = true

      if (hasNoOptions(options)) {
        // Bare `buddy build`: ask interactively when a TTY is available.
        if (!isCI && hasTTY && process.stdin.isTTY) {
          const answers = await multiselect({
            message: descriptions.select,
            choices: [
              { label: 'Frontend (views)', value: 'views' },
              { label: 'Components', value: 'components' },
              { label: 'Web Components', value: 'webComponents' },
              { label: 'Functions', value: 'functions' },
              { label: 'All library packages', value: 'libs' },
              { label: 'Desktop application', value: 'desktop' },
              { label: 'System tray application', value: 'tray' },
              { label: 'Mobile applications (iOS + Android)', value: 'mobile' },
              { label: 'Android application', value: 'android' },
              { label: 'iOS application', value: 'ios' },
              { label: 'Documentation', value: 'docs' },
              { label: 'Stacks framework', value: 'stacks' },
              { label: 'Buddy CLI', value: 'buddy' },
              { label: 'Server (Docker image)', value: 'server' },
            ],
          })

          const selected = new Set(answers)
          if (selected.has('views')) options.views = true
          if (selected.has('components')) options.components = true
          if (selected.has('webComponents')) options.webComponents = true
          if (selected.has('functions')) options.functions = true
          if (selected.has('libs')) options.libs = true
          if (selected.has('desktop')) options.desktop = true
          if (selected.has('tray')) options.tray = true

          if (selected.has('mobile')) {
            options.mobile = true
            options.android = true
            options.ios = true
          }

          if (selected.has('android')) options.android = true
          if (selected.has('ios')) options.ios = true
          if (selected.has('docs')) options.docs = true
          if (selected.has('stacks')) options.stacks = true
          if (selected.has('buddy')) options.buddy = true
          if (selected.has('server')) options.server = true
        }

        // Non-interactive shells (CI, pipes) and empty prompt selections fall
        // back to the app default: the frontend. Building the framework stays
        // opt-in via `buddy build --stacks` / `buddy build:stacks`.
        if (hasNoOptions(options)) {
          options.views = true
          log.info('No build target specified, defaulting to the frontend (views). See `buddy build --help` for all targets.')
        }
      }

      if (options.elements)
        options.webComponents = true
      if (options.pages)
        options.views = true

      let succeeded = true

      if (options.docs)
        succeeded = (await runBuildAction(Action.BuildDocs, 'documentation', options)) && succeeded
      if (options.components)
        succeeded = (await runBuildAction(Action.BuildComponentLibs, 'component libraries', options)) && succeeded
      if (options.webComponents)
        succeeded = (await runBuildAction(Action.BuildWebComponentLib, 'web component library', options)) && succeeded
      if (options.functions)
        succeeded = (await runBuildAction(Action.BuildFunctionLib, 'function library', options)) && succeeded
      if (options.libs)
        succeeded = (await runBuildAction(Action.BuildLibs, 'library packages', options)) && succeeded

      if (options.desktop) {
        const target = defaultDesktop ?? await configuredDesktopAction(false, desktopSelection.root) ?? { action: Action.BuildDesktop }
        succeeded = (await runDesktopBuild(target, options)) && succeeded
      }

      if (options.tray) {
        process.env.STACKS_BUILD_TRAY = '1'
        succeeded = (await runBuildAction(Action.BuildDesktop, 'system tray application', options)) && succeeded
      }

      if (options.android)
        succeeded = (await runBuildAction(Action.BuildAndroid, 'Android application', options)) && succeeded
      if (options.ios)
        succeeded = (await runBuildAction(Action.BuildIos, 'iOS application', options)) && succeeded
      if (options.native)
        succeeded = (await runBuildAction(Action.BuildNative, 'native applications', options)) && succeeded
      if (options.views)
        succeeded = (await runBuildAction(Action.BuildViews, 'frontend', options)) && succeeded
      if (options.stacks)
        succeeded = (await runBuildAction(Action.BuildStacks, 'Stacks framework', options)) && succeeded
      if (options.buddy)
        succeeded = (await runBuildAction(Action.BuildCli, 'Buddy CLI', options)) && succeeded
      if (options.server)
        succeeded = (await runBuildAction(Action.BuildServer, 'server', options)) && succeeded

      if (!succeeded)
        process.exit(ExitCode.FatalError)

      process.exit(ExitCode.Success)
    })

  buddy
    .command('build:components', 'Build component libraries for production use and npm/CDN distribution')
    .alias('prod:components')
    .option('-c, --components', descriptions.components, { default: true })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: BuildOptions) => {
      log.debug('Running `buddy build:components` ...', options)
      if (!await runBuildAction(Action.BuildComponentLibs, 'component libraries', options))
        process.exit(ExitCode.FatalError)
    })

  buddy
    .command('build:cli', descriptions.cli)
    .alias('prod:cli')
    .option('-b, --buddy', descriptions.buddy, { default: true })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: BuildOptions) => {
      log.debug('Running `buddy build:cli` ...', options)
      // Each of these used to await runAction() and drop the Result, so a
      // failed build exited 0, as build:functions did before it
      // (stacksjs/stacks#3158).
      if (!await runBuildAction(Action.BuildCli, 'Buddy CLI', options))
        process.exit(ExitCode.FatalError)
    })

  buddy
    .command('build:server', descriptions.server)
    .alias('prod:server')
    .alias('build:docker')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: BuildOptions) => {
      log.debug('Running `buddy build:server` ...', options)
      if (!await runBuildAction(Action.BuildServer, 'server', options))
        process.exit(ExitCode.FatalError)
    })

  buddy
    .command('build:functions', 'Build function library for npm/CDN distribution')
    .option('-f, --functions', descriptions.functions, { default: true })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: BuildOptions) => {
      log.debug('Running `buddy build:functions` ...', options)

      // Discarding this Result is what made `buddy build:functions` exit 0
      // while building nothing: the action file it names did not exist, and
      // the resulting error went straight into the void.
      if (!await runBuildAction(Action.BuildFunctionLib, 'function library', options))
        process.exit(ExitCode.FatalError)
    })

  buddy
    .command('build:libs', descriptions.libs)
    .alias('build:libraries')
    .alias('prod:libs')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: BuildOptions) => {
      log.debug('Running `buddy build:libs` ...', options)

      if (!await runBuildAction(Action.BuildLibs, 'library packages', options))
        process.exit(ExitCode.FatalError)
    })

  buddy
    .command('build:web-components', 'Build Web Component library for npm/CDN distribution')
    .alias('build:wc')
    .alias('prod:web-components')
    .alias('prod:wc')
    .option('-w, --web-components', descriptions.webComponents, {
      default: true,
    })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: BuildOptions) => {
      log.debug('Running `buddy build:web-components` ...', options)
      if (!await runBuildAction(Action.BuildWebComponentLib, 'web component library', options))
        process.exit(ExitCode.FatalError)
    })

  buddy
    .command('build:frontend', descriptions.pages)
    .alias('build:pages')
    .alias('build:views')
    .alias('prod:frontend')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: BuildOptions) => {
      log.debug('Running `buddy build:frontend` ...', options)
      if (!await runBuildAction(Action.BuildViews, 'frontend', options))
        process.exit(ExitCode.FatalError)
    })

  buddy
    .command('build:docs', 'Build your documentation site')
    .alias('prod:docs')
    .alias('build:documentation')
    .alias('prod:documentation')
    .option('-d, --docs', descriptions.docs, { default: true })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: BuildOptions) => {
      log.debug('Running `buddy build:docs` ...', options)
      if (!await runBuildAction(Action.BuildDocs, 'documentation', options))
        process.exit(ExitCode.FatalError)
    })

  buddy
    .command('build:frontend-static', descriptions.frontendStatic)
    .alias('build:public')
    .alias('prod:frontend-static')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: BuildOptions) => {
      log.debug('Running `buddy build:frontend-static` ...', options)
      if (!await runBuildAction(Action.BuildFrontendStatic, 'static frontend', options))
        process.exit(ExitCode.FatalError)
    })

  buddy
    .command('build:core', 'Build the Stacks core packages')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: BuildOptions) => {
      log.debug('Running `buddy build:core` ...', options)

      const startTime = await intro('buddy build:core')
      const result = await runAction(Action.BuildCore, options)

      if (resultFailed(result)) {
        await log.error('Failed to build the Stacks core.', result.error)
        process.exit(ExitCode.FatalError)
      }

      await outro('Core packages built successfully', {
        startTime,
        useSeconds: true,
      })
    })

  buddy
    .command('build:desktop', descriptions.desktop)
    .alias('prod:desktop')
    .option('--target <targets>', 'Web view app: comma-separated targets (darwin-arm64, linux-x64, win32-x64, ...) or all. Default: this machine')
    .option('--package', 'Web view app: also make the installers this operating system can make (MSI on Windows; AppImage, deb, rpm on Linux)', { default: false })
    .option('--import <folder>', 'Web view app: add targets built on another machine (their output folder, with its build.json) to this build, checked against their recorded hashes')
    .option('--identity <identity>', 'Web view app, macOS: the certificate to sign with (or DESKTOP_SIGNING_IDENTITY). A release needs a Developer ID Application certificate')
    .option('--native', 'Build the AppKit app (`macos`) when the config also declares a web view app', { default: false })
    .option('--config <path>', 'Path to a desktop config directory or config/desktop.ts file')
    .option('--root <dir>', 'Directory holding config/desktop.ts and its native screens')
    .option('--tray', 'Build as a menu-bar / system tray utility (hides dock icon)', { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: BuildOptions & { target?: string, package?: boolean, native?: boolean, config?: string, root?: string, tray?: boolean, import?: string, identity?: string }) => {
      log.debug('Running `buddy build:desktop` ...', options)

      const perf = await intro('buddy build:desktop')
      if (options.tray)
        process.env.STACKS_BUILD_TRAY = '1'
      let desktopSelection: { root: string, explicit: boolean }

      try {
        desktopSelection = resolveDesktopCommandRoot(options, projectPath())
      }
      catch (error) {
        await outro(
          error instanceof Error ? error.message : String(error),
          { startTime: perf, useSeconds: true, type: 'error' },
        )
        process.exit(ExitCode.InvalidArgument)
      }

      if (desktopSelection.explicit)
        process.env[DESKTOP_ROOT_ENV] = desktopSelection.root
      // `webview` in config/desktop.ts is a web view window on a local agent, on
      // every platform; `macos` is the AppKit app (no web view); a project with
      // neither keeps the older Craft web-view build.
      const configured = options.tray ? undefined : await configuredDesktopAction(options.native, desktopSelection.root)

      if (!options.tray && desktopSelection.explicit && !configured) {
        await outro(
          options.native
            ? `config/desktop.ts in ${desktopSelection.root} has no macos section.`
            : `config/desktop.ts in ${desktopSelection.root} has no desktop target configured.`,
          { startTime: perf, useSeconds: true, type: 'error' },
        )
        process.exit(ExitCode.FatalError)
      }

      const target = options.tray ? { action: Action.BuildDesktop } : (configured ?? { action: Action.BuildDesktop })

      if (target.action === Action.BuildDesktopWebview) {
        if (options.target) process.env.DESKTOP_TARGETS = options.target
        if (options.package) process.env.DESKTOP_PACKAGE = '1'
        if (options.import) process.env.DESKTOP_IMPORT = options.import
        if (options.identity) process.env.DESKTOP_SIGNING_IDENTITY = options.identity
      }

      const result = await runAction(target.action, options)

      if (resultFailed(result)) {
        await outro(
          'While running the build:desktop command, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      if (target.packageLauncher && !await runBuildAction(Action.BuildDmg, 'macOS installer', options))
        process.exit(ExitCode.FatalError)

      console.log('')
      await outro('Exited', { startTime: perf, useSeconds: true })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('build:tray', descriptions.tray)
    .alias('build:system-tray')
    .alias('prod:tray')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy build:tray')
    .action(async (options: BuildOptions) => {
      log.debug('Running `buddy build:tray` ...', options)

      process.env.STACKS_BUILD_TRAY = '1'
      const perf = await intro('buddy build:tray')
      const result = await runAction(Action.BuildDesktop, options)

      if (resultFailed(result)) {
        await outro(
          'While building the system tray application, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      await outro('System tray application built', { startTime: perf, useSeconds: true })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('build:mobile', descriptions.mobile)
    .alias('prod:mobile')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: BuildOptions) => {
      log.debug('Running `buddy build:mobile` ...', options)

      const perf = await intro('buddy build:mobile')
      const androidSucceeded = await runBuildAction(Action.BuildAndroid, 'Android application', options)
      const iosSucceeded = await runBuildAction(Action.BuildIos, 'iOS application', options)

      if (!androidSucceeded || !iosSucceeded) {
        await outro('One or more mobile application builds failed', { startTime: perf, useSeconds: true, type: 'error' })
        process.exit(ExitCode.FatalError)
      }

      await outro('iOS and Android applications built', { startTime: perf, useSeconds: true })
    })

  buddy
    .command('build:android', descriptions.android)
    .alias('prod:android')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--bundle', 'Build a signed Android App Bundle (.aab) for Google Play (CRAFT_ANDROID_KEYSTORE and friends)', { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: BuildOptions & { bundle?: boolean }) => {
      log.debug('Running `buddy build:android` ...', options)
      // The action runs as its own process: it reads the choice from the environment.
      if (options.bundle) process.env.STACKS_ANDROID_BUNDLE = '1'

      const perf = await intro('buddy build:android')
      const result = await runAction(Action.BuildAndroid, options)

      if (resultFailed(result)) {
        await outro('While building the Android application, there was an issue', { startTime: perf, useSeconds: true }, result.error)
        process.exit(ExitCode.FatalError)
      }

      await outro('Android application built', { startTime: perf, useSeconds: true })
    })

  buddy
    .command('build:ios', descriptions.ios)
    .alias('prod:ios')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: BuildOptions) => {
      log.debug('Running `buddy build:ios` ...', options)

      const perf = await intro('buddy build:ios')
      const result = await runAction(Action.BuildIos, options)

      if (resultFailed(result)) {
        await outro('While building the iOS application, there was an issue', { startTime: perf, useSeconds: true }, result.error)
        process.exit(ExitCode.FatalError)
      }

      await outro('iOS application built', { startTime: perf, useSeconds: true })
    })

  buddy
    .command('build:native', descriptions.native)
    .alias('prod:native')
    .option('--target <targets>', 'Comma-separated targets (macos, ios, android, or all). Defaults to all configured native targets')
    .option('--receipt <path>', 'Write the SHA-256 verifiable build receipt to this path')
    .option('--no-verify-offline', 'Skip offline bundle evaluation after packaging')
    .option('--allow-webview', 'Permit WebView renderer configurations instead of enforcing strict native targets', { default: false })
    .option('--json', 'Print the build receipt as JSON', { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: BuildOptions & { target?: string, receipt?: string, verifyOffline?: boolean, allowWebview?: boolean, json?: boolean }) => {
      log.debug('Running `buddy build:native` ...', options)
      if (options.target) process.env.STACKS_NATIVE_TARGETS = options.target
      if (options.receipt) process.env.STACKS_NATIVE_RECEIPT_PATH = options.receipt
      if (options.verifyOffline === false) process.env.STACKS_NATIVE_VERIFY_OFFLINE = '0'
      if (options.allowWebview) process.env.STACKS_NATIVE_ALLOW_WEBVIEW = '1'
      if (options.json) process.env.STACKS_NATIVE_JSON = '1'

      const perf = options.json ? undefined : await intro('buddy build:native')
      const result = await runAction(Action.BuildNative, options)

      if (resultFailed(result)) {
        if (!options.json)
          await outro('While building the native application(s), there was an issue', { startTime: perf, useSeconds: true }, result.error)
        process.exit(ExitCode.FatalError)
      }

      if (!options.json)
        await outro('Native application build complete', { startTime: perf, useSeconds: true })
    })

  buddy
    .command('build:tvos', 'Build the native Apple TV (tvOS) application')
    .option('--simulator', 'Compile for the Apple TV Simulator (default)', { default: true })
    .option('--device', 'Compile for Apple TV hardware (appletvos)', { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: BuildOptions) => {
      log.debug('Running `buddy build:tvos` ...', options)

      const perf = await intro('buddy build:tvos')
      const result = await runAction(Action.BuildTvos, options)

      if (resultFailed(result)) {
        await outro('While building the tvOS application, there was an issue', { startTime: perf, useSeconds: true }, result.error)
        process.exit(ExitCode.FatalError)
      }

      await outro('tvOS application built', { startTime: perf, useSeconds: true })
    })

  buddy
    .command('build:dmg', descriptions.dmg)
    .option('--app-name <name>', 'Bundle display name (or DESKTOP_APP_NAME / APP_NAME)')
    .option('--app-version <version>', "Bundle version (or DESKTOP_APP_VERSION; defaults to the project's package.json)")
    .option('--bundle-id <id>', 'Reverse-DNS bundle identifier (or DESKTOP_BUNDLE_ID)')
    .option('--signing-identity <identity>', 'Developer ID identity to sign with (or DESKTOP_SIGNING_IDENTITY). An AppKit app (`macos`) is then built for direct distribution: not sandboxed, with its updater when it has `macos.updates`')
    .option('--notary-profile <profile>', 'notarytool keychain profile to notarize and staple with (or DESKTOP_NOTARY_PROFILE)')
    .option('--notarize', 'Notarize and staple with an App Store Connect API key (or DESKTOP_NOTARIZE)')
    .option('--api-key-id <id>', 'App Store Connect API key ID (or APP_STORE_CONNECT_API_KEY_ID)')
    .option('--api-issuer-id <id>', 'App Store Connect API issuer ID (or APP_STORE_CONNECT_API_ISSUER_ID)')
    .option('--api-key-path <path>', 'The AuthKey_*.p8 file (or APP_STORE_CONNECT_API_KEY_PATH, or its PEM in APP_STORE_CONNECT_API_KEY)')
    .option('--volume-name <name>', 'Name the mounted image shows (or DESKTOP_VOLUME_NAME)')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: DmgOptions) => {
      log.debug('Running `buddy build:dmg` ...', options)

      const perf = await intro('buddy build:dmg')
      // A `macos` app in config/desktop.ts is built natively, not as the Craft web-view app.
      const { hasMacosDesktop } = await import('@stacksjs/desktop-build')
      const result = await runAction((await hasMacosDesktop(projectPath())) ? Action.BuildDmgMacos : Action.BuildDmg, options)

      if (resultFailed(result)) {
        await outro(
          'While running the build:dmg command, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      console.log('')
      await outro('Exited', { startTime: perf, useSeconds: true })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('build:react', 'Generate typed React component wrappers and JSX declarations from custom-elements.json')
    .option('--manifest <path>', 'Path to custom-elements.json manifest')
    .option('--out-dir <dir>', 'Output directory for generated React wrappers')
    .option('--elements-import <specifier>', 'Import specifier for the custom elements registration bundle')
    .option('--prefix <prefix>', 'Optional prefix prepended to generated component names')
    .option('--json', 'Emit JSON report')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: { manifest?: string, outDir?: string, elementsImport?: string, prefix?: string, json?: boolean }) => {
      log.debug('Running `buddy build:react` ...', options)
      const startTime = options.json ? 0 : await intro('buddy build:react')

      try {
        const result = await buildFrameworkAdapters({
          framework: 'react',
          manifest: options.manifest,
          outDir: options.outDir,
          elementsImport: options.elementsImport,
          prefix: options.prefix,
        })

        if (options.json) {
          console.log(JSON.stringify(result, null, 2))
          process.exit(ExitCode.Success)
        }

        await outro(`Generated ${result.components.length} React components in ${result.outDir}`, { startTime, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error(error instanceof Error ? error.message : String(error))
        await log.flush()
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('build:svelte', 'Generate typed Svelte 5 component wrappers and svelteHTML declarations from custom-elements.json')
    .option('--manifest <path>', 'Path to custom-elements.json manifest')
    .option('--out-dir <dir>', 'Output directory for generated Svelte wrappers')
    .option('--elements-import <specifier>', 'Import specifier for the custom elements registration bundle')
    .option('--prefix <prefix>', 'Optional prefix prepended to generated component names')
    .option('--json', 'Emit JSON report')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: { manifest?: string, outDir?: string, elementsImport?: string, prefix?: string, json?: boolean }) => {
      log.debug('Running `buddy build:svelte` ...', options)
      const startTime = options.json ? 0 : await intro('buddy build:svelte')

      try {
        const result = await buildFrameworkAdapters({
          framework: 'svelte',
          manifest: options.manifest,
          outDir: options.outDir,
          elementsImport: options.elementsImport,
          prefix: options.prefix,
        })

        if (options.json) {
          console.log(JSON.stringify(result, null, 2))
          process.exit(ExitCode.Success)
        }

        await outro(`Generated ${result.components.length} Svelte components in ${result.outDir}`, { startTime, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error(error instanceof Error ? error.message : String(error))
        await log.flush()
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('build:vr', 'Build and stage a visionOS (Apple Vision Pro) app manifest and Xcode build plan (#874)')
    .option('--app-name <name>', 'Application display name')
    .option('--bundle-id <id>', 'Reverse-DNS Apple bundle identifier')
    .option('--app-version <version>', 'Marketing version (X.Y or X.Y.Z)')
    .option('--mode <mode>', 'Window mode: ipad-compat or spatial', { default: 'ipad-compat' })
    .option('--volume', 'Enable volumetric spatial scenes (requires --mode spatial)', { default: false })
    .option('--immersive', 'Enable immersive space scenes (requires --mode spatial)', { default: false })
    .option('--simulator', 'Target xrsimulator instead of xros hardware', { default: false })
    .option('--team-id <id>', '10-character Apple Developer Team ID')
    .option('--out-dir <dir>', 'Directory to write Info.plist, entitlements, and build-plan.json')
    .option('--json', 'Emit JSON build plan report')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: {
      appName?: string
      bundleId?: string
      appVersion?: string
      mode?: 'ipad-compat' | 'spatial'
      volume?: boolean
      immersive?: boolean
      simulator?: boolean
      teamId?: string
      outDir?: string
      json?: boolean
    }) => {
      log.debug('Running `buddy build:vr` ...', options)
      const startTime = options.json ? 0 : await intro('buddy build:vr')
      try {
        const { buildVisionOsPlan, writeApplePlatformPlanArtifacts } = await import('@stacksjs/desktop-build')
        const outDir = resolve(projectPath(), options.outDir ?? 'storage/framework/desktop/visionos')
        const plan = buildVisionOsPlan({
          appName: options.appName || 'StacksVision',
          bundleId: options.bundleId || 'com.stacksjs.vision',
          version: options.appVersion || '1.0.0',
          mode: options.mode ?? 'ipad-compat',
          supportsVolume: Boolean(options.volume),
          supportsImmersiveSpace: Boolean(options.immersive),
          sdk: options.simulator ? 'xrsimulator' : 'xros',
          ...(options.teamId ? { teamId: options.teamId } : {}),
        }, { outDir })
        const artifacts = writeApplePlatformPlanArtifacts(plan, outDir)

        if (options.json) {
          console.log(JSON.stringify({ ...plan, artifacts }, null, 2))
          process.exit(ExitCode.Success)
        }

        await outro(`Prepared visionOS (${plan.sdk}) build plan in ${outDir}`, { startTime, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error(error instanceof Error ? error.message : String(error))
        await log.flush()
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('build:tv', 'Build and stage a tvOS (Apple TV) native Craft manifest and Xcode build plan (#875)')
    .option('--app-name <name>', 'Application display name')
    .option('--bundle-id <id>', 'Reverse-DNS Apple bundle identifier')
    .option('--app-version <version>', 'Marketing version (X.Y or X.Y.Z)')
    .option('--screen <spec>', 'Native screen entry as name=path (defaults to main=resources/views/tv/index.stx)')
    .option('--top-shelf <style>', 'Top Shelf style: sectioned, inset, or carousel')
    .option('--simulator', 'Target appletvsimulator instead of appletvos hardware', { default: false })
    .option('--team-id <id>', '10-character Apple Developer Team ID')
    .option('--out-dir <dir>', 'Directory to write Info.plist, entitlements, and build-plan.json')
    .option('--json', 'Emit JSON build plan report')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: {
      appName?: string
      bundleId?: string
      appVersion?: string
      screen?: string
      topShelf?: 'sectioned' | 'inset' | 'carousel'
      simulator?: boolean
      teamId?: string
      outDir?: string
      json?: boolean
    }) => {
      log.debug('Running `buddy build:tv` ...', options)
      const startTime = options.json ? 0 : await intro('buddy build:tv')
      try {
        const { buildTvOsPlan, writeApplePlatformPlanArtifacts } = await import('@stacksjs/desktop-build')
        const outDir = resolve(projectPath(), options.outDir ?? 'storage/framework/desktop/tvos')
        const nativeScreens: Record<string, string> = {}

        if (options.screen) {
          const [name, file] = options.screen.includes('=') ? options.screen.split('=', 2) : ['main', options.screen]
          nativeScreens[name!.trim()] = file!.trim()
        }
        else {
          nativeScreens.main = 'resources/views/tv/index.stx'
        }

        const plan = buildTvOsPlan({
          appName: options.appName || 'StacksTV',
          bundleId: options.bundleId || 'com.stacksjs.tv',
          version: options.appVersion || '1.0.0',
          sdk: options.simulator ? 'appletvsimulator' : 'appletvos',
          nativeScreens,
          ...(options.topShelf ? { topShelf: { style: options.topShelf } } : {}),
          ...(options.teamId ? { teamId: options.teamId } : {}),
        }, { outDir })
        const artifacts = writeApplePlatformPlanArtifacts(plan, outDir)

        if (options.json) {
          console.log(JSON.stringify({ ...plan, artifacts }, null, 2))
          process.exit(ExitCode.Success)
        }

        await outro(`Prepared tvOS (${plan.sdk}) build plan in ${outDir}`, { startTime, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error(error instanceof Error ? error.message : String(error))
        await log.flush()
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('build:stacks', 'Build the Stacks framework')
    .option('-s, --stacks', descriptions.framework, { default: true })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: BuildOptions) => {
      log.debug('Running `buddy build:stacks` ...', options)

      const startTime = await intro('buddy build:stacks')
      const result = await runAction(Action.BuildStacks, options)

      if (resultFailed(result)) {
        await log.error('Failed to build Stacks.', result.error)
        process.exit(ExitCode.FatalError)
      }

      await outro('Stacks built successfully', { startTime, useSeconds: true })
    })

  onUnknownSubcommand(buddy, "build")
}

function hasNoOptions(options: BuildOptions) {
  return (
    !options.components
    && !options.webComponents
    && !options.elements
    && !options.functions
    && !options.libs
    && !options.desktop
    && !options.tray
    && !options.mobile
    && !options.android
    && !options.ios
    && !options.native
    && !options.views
    && !options.pages
    && !options.docs
    && !options.stacks
    && !options.buddy
    && !options.server
  )
}

export function applyBuildTarget(target: string | undefined, options: BuildOptions): boolean {
  if (!target)
    return true

  switch (target) {
    case 'components':
      options.components = true
      return true
    case 'web-components':
    case 'elements':
      options.webComponents = true
      return true
    case 'functions':
      options.functions = true
      return true
    case 'libs':
    case 'libraries':
      options.libs = true
      return true
    case 'desktop':
      options.desktop = true
      return true
    case 'tray':
    case 'system-tray':
      options.tray = true
      return true
    case 'mobile':
      options.mobile = true
      options.android = true
      options.ios = true
      return true
    case 'android':
      options.android = true
      return true
    case 'ios':
      options.ios = true
      return true
    case 'native':
      options.native = true
      return true
    case 'views':
    case 'pages':
    case 'frontend':
      options.views = true
      return true
    case 'docs':
      options.docs = true
      return true
    case 'buddy':
    case 'cli':
      options.buddy = true
      return true
    case 'stacks':
      options.stacks = true
      return true
    case 'server':
      options.server = true
      return true
    default:
      return false
  }
}

/**
 * Runs a build action and reports failures instead of letting them exit 0.
 * Returns true when the build succeeded.
 */
async function runBuildAction(action: Action, target: string, options?: BuildOptions): Promise<boolean> {
  const result = await runAction(action, options)

  if (resultFailed(result)) {
    await log.error(`Failed to build ${target}.`, result.error)
    await log.flush()
    return false
  }

  return true
}
