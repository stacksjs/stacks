import type { MobileConfig } from '@stacksjs/types'
import { existsSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import process from 'node:process'
import { bold, cyan, dim, green, intro, log, outro, yellow } from '@stacksjs/cli'
import { spawnOwnedProcess } from '@stacksjs/cli/owned-process'
import { Action } from '@stacksjs/enums'
import { probeMobileProjectDefaults, resolveAndroidMobileConfig, resolveIosMobileConfig } from '@stacksjs/actions/build/mobile-project-defaults'
import { projectPath, storagePath } from '@stacksjs/path'
import { ExitCode } from '@stacksjs/types'
import { resultFailed } from '../result'

export interface MobileDevOptions {
  device?: string
  url?: string
  xcode?: boolean
  skipBuild?: boolean
  server?: boolean
  ios?: boolean
  android?: boolean
  project?: string | boolean
  verbose?: boolean
}

export interface SimulatorDevice {
  name: string
  udid: string
  state: string
  runtime: string
}

/**
 * Resolve the local dev server URL a mobile target should talk to.
 *
 * iOS Simulator shares the Mac's loopback (`localhost`), while the Android
 * emulator reaches the host machine at `10.0.2.2`. An explicit `--url` flag or
 * `MOBILE_URL` environment override always wins.
 */
export function resolveMobileDevUrl(
  platform: 'ios' | 'android',
  explicitUrl?: string,
  port: number = Number(process.env.PORT) || 3000,
  envUrl: string | undefined = process.env.MOBILE_URL,
): string {
  const override = explicitUrl?.trim() || envUrl?.trim()
  if (override)
    return /^https?:\/\//i.test(override) ? override : `http://${override}`

  const host = platform === 'android' ? '10.0.2.2' : 'localhost'
  return `http://${host}:${port}`
}

/** Pick the requested iOS simulator device, or the currently booted / newest iPhone. */
export function selectIosSimulatorDevice(devices: SimulatorDevice[], wanted?: string): SimulatorDevice | undefined {
  const name = wanted?.trim()
  if (name)
    return devices.find(device => device.name === name)

  return devices.find(device => device.state === 'Booted') ?? devices[0]
}

/** Find the debug APK Gradle produces for a Craft Android project. */
export function detectAndroidDebugApk(outputDir: string): string | undefined {
  const standard = join(outputDir, 'app/build/outputs/apk/debug/app-debug.apk')
  if (existsSync(standard))
    return standard

  const debugDir = join(outputDir, 'app/build/outputs/apk/debug')
  if (!existsSync(debugDir))
    return undefined

  const apk = readdirSync(debugDir).find(entry => entry.endsWith('.apk'))
  return apk ? join(debugDir, apk) : undefined
}

async function loadMobileConfig(root: string): Promise<MobileConfig | null> {
  const configPath = join(root, 'config/mobile.ts')
  if (!existsSync(configPath))
    return null

  const mod = await import(`${pathToFileURL(configPath).href}?t=${Date.now()}`) as { default?: MobileConfig }
  return mod.default ?? null
}

function resolveOutputPath(root: string, configured: string | undefined, fallback: string): string {
  if (!configured)
    return fallback

  return configured.startsWith('/') ? configured : resolve(root, configured)
}

async function spawnText(command: string[], timeoutMs = 120_000): Promise<{ ok: boolean, stdout: string, stderr: string }> {
  const child = spawnOwnedProcess(command, {
    stdout: 'pipe',
    stderr: 'pipe',
    stopGraceMs: 250,
  })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    void child.stop()
  }, timeoutMs)

  try {
    // Drain stdout and stderr concurrently with process exit to prevent pipe
    // buffer deadlocks on verbose builds (e.g. >64 KiB xcodebuild output).
    const [stdout, stderr, exit] = await Promise.all([
      child.stdout ? new Response(child.stdout).text() : Promise.resolve(''),
      child.stderr ? new Response(child.stderr).text() : Promise.resolve(''),
      child.exited,
    ])
    if (timedOut)
      return { ok: false, stdout, stderr: `${command[0]} timed out after ${Math.round(timeoutMs / 1000)}s` }

    return {
      ok: exit.code === 0,
      stdout,
      stderr,
    }
  }
  finally {
    clearTimeout(timer)
    await child.stop().catch(() => {})
  }
}

async function listIosSimulators(): Promise<SimulatorDevice[]> {
  const result = await spawnText(['xcrun', 'simctl', 'list', 'devices', 'available', '--json'], 30_000)
  if (!result.ok)
    return []

  try {
    const parsed = JSON.parse(result.stdout) as { devices?: Record<string, Array<{ name: string, udid: string, state: string }>> }
    const found: SimulatorDevice[] = []

    for (const [runtime, list] of Object.entries(parsed.devices ?? {})) {
      for (const device of list)
        found.push({ ...device, runtime: runtime.split('.').pop() ?? runtime })
    }

    return found.sort((left, right) => {
      const phone = Number(right.name.startsWith('iPhone')) - Number(left.name.startsWith('iPhone'))
      return phone !== 0 ? phone : right.runtime.localeCompare(left.runtime)
    })
  }
  catch {
    return []
  }
}

async function listAdbDevices(): Promise<string[]> {
  const result = await spawnText(['adb', 'devices'], 15_000)
  if (!result.ok)
    return []

  return result.stdout
    .split('\n')
    .slice(1)
    .map(line => line.trim())
    .filter(line => line && /\tdevice$/.test(line))
    .map(line => line.split('\t')[0]!)
}

async function isPortOpen(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(800) })
    return response.status > 0
  }
  catch {
    return false
  }
}

async function ensureLocalDevServer(root: string, port: number, enabled: boolean, verbose: boolean): Promise<{ stop: () => Promise<void> } | null> {
  if (!enabled || await isPortOpen(port))
    return null

  log.info(`Starting local Stacks dev server on http://localhost:${port} ...`)
  const { startAppDevSession } = await import('@stacksjs/actions/dev/app-session')
  const session = startAppDevSession({
    root,
    frontendPort: port,
    verbose,
    waitForPort: async (targetPort: number, timeoutMs = 15_000) => {
      const deadline = Date.now() + timeoutMs

      while (Date.now() < deadline) {
        if (await isPortOpen(targetPort))
          return true

        await Bun.sleep(250)
      }

      return false
    },
    reportError: (message: string) => { void log.error(message) },
  })
  return session
}

export async function runIosDev(options: MobileDevOptions): Promise<void> {
  if (process.platform !== 'darwin') {
    await log.error('`buddy dev:ios` requires macOS with Xcode and the iOS Simulator.')
    process.exit(ExitCode.FatalError)
  }

  const root = projectPath()
  const config = await loadMobileConfig(root)

  if (!config?.ios) {
    await log.error('Missing `ios` configuration in config/mobile.ts. Add an `ios` section and run `buddy setup:ios` first.')
    process.exit(ExitCode.FatalError)
  }

  const port = Number(process.env.PORT) || 3000
  const devUrl = resolveMobileDevUrl('ios', options.url, port)
  process.env.MOBILE_URL = devUrl

  const perf = await intro('buddy dev:ios')
  console.log(`  ${green('➜')}  ${bold('iOS Dev URL')}: ${cyan(devUrl)}`)

  const session = await ensureLocalDevServer(root, port, options.server !== false && !options.url, Boolean(options.verbose))
  const shutdown = () => {
    if (session)
      void session.stop()
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)

  let failedExitCode: number | null = null

  try {
    const output = resolveOutputPath(root, config.ios.output, storagePath('framework/mobile/ios'))

    if (!options.skipBuild) {
      const { runAction } = await import('@stacksjs/actions/run-action')
      const result = await runAction(Action.BuildIos, { verbose: Boolean(options.verbose) })

      if (resultFailed(result)) {
        await outro('While preparing the iOS development build, there was an issue', { startTime: perf, useSeconds: true }, result.error)
        failedExitCode = ExitCode.FatalError
        return
      }
    }

    if (options.xcode) {
      const projectFile = existsSync(output)
        ? readdirSync(output).find(entry => entry.endsWith('.xcodeproj'))
        : undefined

      if (!projectFile) {
        await log.error(`No .xcodeproj found in ${output}. Run \`buddy dev:ios\` without --skip-build first.`)
        failedExitCode = ExitCode.FatalError
        return
      }

      await spawnText(['open', join(output, projectFile)], 30_000)
      await outro(`Opened ${projectFile} in Xcode`, { startTime: perf, useSeconds: true })
      return
    }

    const simulators = await listIosSimulators()
    const device = selectIosSimulatorDevice(simulators, options.device)

    if (!device) {
      console.log(`  ${yellow('⚠')}  ${yellow('No iOS Simulator device available.')} ${dim('Run `buddy simulator:doctor` to inspect Xcode and iOS runtimes.')}`)
      await outro('iOS project generated; open it in Xcode or install a Simulator runtime', { startTime: perf, useSeconds: true })
      return
    }

    if (device.state !== 'Booted') {
      log.info(`Booting iOS Simulator: ${device.name} (${device.runtime})...`)
      const boot = await spawnText(['xcrun', 'simctl', 'boot', device.udid], 180_000)

      if (!boot.ok && !boot.stderr.includes('current state: Booted')) {
        await log.error(`Could not boot ${device.name}: ${boot.stderr.trim()}`)
        failedExitCode = ExitCode.FatalError
        return
      }

      await spawnText(['xcrun', 'simctl', 'bootstatus', device.udid], 180_000)
    }

    await spawnText(['open', '-a', 'Simulator'], 30_000)

    const projectFile = existsSync(output)
      ? readdirSync(output).find(entry => entry.endsWith('.xcodeproj'))
      : undefined

    if (projectFile) {
      const resolvedIos = resolveIosMobileConfig(config, { env: process.env, inferred: probeMobileProjectDefaults(root) })
      const derivedData = join(output, 'build/simulator')
      const scheme = resolvedIos.appName
      log.info(`Compiling ${scheme} for ${device.name}...`)
      const build = await spawnText([
        'xcodebuild',
        '-project', join(output, projectFile),
        '-scheme', scheme,
        '-destination', `id=${device.udid}`,
        '-derivedDataPath', derivedData,
        'build',
      ], 300_000)

      if (build.ok) {
        const productsDir = join(derivedData, 'Build/Products/Debug-iphonesimulator')
        const appBundle = existsSync(productsDir)
          ? readdirSync(productsDir).find(entry => entry.endsWith('.app'))
          : undefined

        if (appBundle) {
          await spawnText(['xcrun', 'simctl', 'install', device.udid, join(productsDir, appBundle)], 60_000)
          await spawnText(['xcrun', 'simctl', 'launch', device.udid, resolvedIos.bundleId], 60_000)
          console.log(`  ${green('✓')}  Launched ${bold(resolvedIos.appName)} on ${device.name} (${device.runtime})`)
        }
      }
      else {
        log.warn(`xcodebuild did not finish cleanly. Opening ${devUrl} in Simulator Safari as fallback (use --xcode to inspect the project).`)
        await spawnText(['xcrun', 'simctl', 'openurl', device.udid, devUrl], 60_000)
      }
    }
    else {
      await spawnText(['xcrun', 'simctl', 'openurl', device.udid, devUrl], 60_000)
    }

    if (session) {
      console.log(`\n  ${dim('Press Ctrl+C to stop the local dev server.')}\n`)
      await new Promise<void>((done) => {
        process.once('SIGINT', done)
        process.once('SIGTERM', done)
      })
    }

    await outro('iOS development session finished', { startTime: perf, useSeconds: true })
  }
  finally {
    process.off('SIGINT', shutdown)
    process.off('SIGTERM', shutdown)
    if (session)
      await session.stop()
  }

  if (failedExitCode !== null)
    process.exit(failedExitCode)
}

export async function runAndroidDev(options: MobileDevOptions): Promise<void> {
  const root = projectPath()
  const config = await loadMobileConfig(root)

  if (!config?.android) {
    await log.error('Missing `android` configuration in config/mobile.ts. Add an `android` section first.')
    process.exit(ExitCode.FatalError)
  }

  const port = Number(process.env.PORT) || 3000
  const devUrl = resolveMobileDevUrl('android', options.url, port)
  process.env.MOBILE_URL = devUrl

  const perf = await intro('buddy dev:android')
  console.log(`  ${green('➜')}  ${bold('Android Dev URL')}: ${cyan(devUrl)}`)

  const session = await ensureLocalDevServer(root, port, options.server !== false && !options.url, Boolean(options.verbose))
  const shutdown = () => {
    if (session)
      void session.stop()
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)

  let failedExitCode: number | null = null

  try {
    const output = resolveOutputPath(root, config.android.output, storagePath('framework/mobile/android'))

    if (!options.skipBuild) {
      const { runAction } = await import('@stacksjs/actions/run-action')
      const result = await runAction(Action.BuildAndroid, { verbose: Boolean(options.verbose) })

      if (resultFailed(result)) {
        await outro('While preparing the Android development build, there was an issue', { startTime: perf, useSeconds: true }, result.error)
        failedExitCode = ExitCode.FatalError
        return
      }
    }

    const devices = await listAdbDevices()
    const target = options.device?.trim() || devices[0]

    if (!target) {
      console.log(`  ${yellow('⚠')}  ${yellow('No running Android emulator or connected device detected via `adb devices`.')}`)
      console.log(`  ${dim('Start an emulator from Android Studio or run `emulator -avd <name>`, then re-run `buddy dev:android --skip-build`.')}`)
      await outro('Android debug build ready', { startTime: perf, useSeconds: true })
      return
    }

    // Forward the dev server port so physical USB devices can also reach localhost:<port>.
    await spawnText(['adb', '-s', target, 'reverse', `tcp:${port}`, `tcp:${port}`], 15_000)

    const apk = detectAndroidDebugApk(output)

    if (!apk) {
      log.warn(`Debug APK not found under ${output}/app/build/outputs/apk/debug.`)
      await outro('Android project ready', { startTime: perf, useSeconds: true })
      return
    }

    log.info(`Installing ${apk} onto ${target}...`)
    const installed = await spawnText(['adb', '-s', target, 'install', '-r', apk], 120_000)

    if (!installed.ok) {
      await log.error(`Failed to install APK on ${target}: ${installed.stderr.trim()}`)
      failedExitCode = ExitCode.FatalError
      return
    }

    const resolvedAndroid = resolveAndroidMobileConfig(config, { env: process.env, inferred: probeMobileProjectDefaults(root) })
    await spawnText(['adb', '-s', target, 'shell', 'monkey', '-p', resolvedAndroid.packageName, '-c', 'android.intent.category.LAUNCHER', '1'], 30_000)
    console.log(`  ${green('✓')}  Launched ${bold(resolvedAndroid.appName)} (${resolvedAndroid.packageName}) on ${target}`)

    if (session) {
      console.log(`\n  ${dim('Press Ctrl+C to stop the local dev server.')}\n`)
      await new Promise<void>((done) => {
        process.once('SIGINT', done)
        process.once('SIGTERM', done)
      })
    }

    await outro('Android development session finished', { startTime: perf, useSeconds: true })
  }
  finally {
    process.off('SIGINT', shutdown)
    process.off('SIGTERM', shutdown)
    if (session)
      await session.stop()
  }

  if (failedExitCode !== null)
    process.exit(failedExitCode)
}

export async function runMobileDev(options: MobileDevOptions): Promise<void> {
  const root = projectPath()
  const config = await loadMobileConfig(root)

  if (!config?.ios && !config?.android) {
    await log.error('Missing `ios` or `android` configuration in config/mobile.ts.')
    process.exit(ExitCode.FatalError)
  }

  const runIos = options.ios || (!options.android && Boolean(config.ios) && process.platform === 'darwin')
  const runAndroid = options.android || (!options.ios && Boolean(config.android))

  if (runIos && runAndroid) {
    const port = Number(process.env.PORT) || 3000
    const session = await ensureLocalDevServer(root, port, options.server !== false && !options.url, Boolean(options.verbose))

    try {
      await runIosDev({ ...options, server: false })
      await runAndroidDev({ ...options, server: false })

      if (session) {
        console.log(`\n  ${dim('Press Ctrl+C to stop the local dev server.')}\n`)
        await new Promise<void>((done) => {
          process.once('SIGINT', done)
          process.once('SIGTERM', done)
        })
      }
    }
    finally {
      if (session)
        await session.stop()
    }

    return
  }

  if (runIos)
    await runIosDev(options)
  else if (runAndroid)
    await runAndroidDev(options)
}

export async function runTvosDev(options: MobileDevOptions): Promise<void> {
  const perf = await intro('buddy dev:tvos')
  const { runAction } = await import('@stacksjs/actions/run-action')
  const buildResult = await runAction(Action.BuildTvos, { verbose: Boolean(options.verbose) })

  if (resultFailed(buildResult)) {
    await outro('While building the tvOS app for development, there was an issue', { startTime: perf, useSeconds: true }, buildResult.error)
    process.exit(ExitCode.FatalError)
  }

  // Check if an Apple TV Simulator device is available locally; if not, guide installing the runtime.
  const simCheck = Bun.spawnSync(['xcrun', 'simctl', 'list', 'devices', 'available', '--json'], { stdout: 'pipe', stderr: 'pipe' })
  let tvUdid: string | undefined

  if (simCheck.exitCode === 0) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(simCheck.stdout)) as { devices?: Record<string, Array<{ udid: string; name: string; isAvailable?: boolean }>> }

      for (const [runtime, devices] of Object.entries(parsed.devices ?? {})) {
        if (!runtime.toLowerCase().includes('tvos')) continue

        const found = devices.find(d => d.isAvailable !== false)
        if (found) { tvUdid = found.udid; break }
      }
    }
    catch {}
  }

  if (!tvUdid) {
    await log.info('tvOS Simulator app compiled cleanly, but no Apple TV Simulator runtime is installed yet.')
    await log.info('Install the Apple TV Simulator runtime with: xcodebuild -downloadPlatform tvOS')
    await outro('tvOS build ready', { startTime: perf, useSeconds: true })
    return
  }

  await log.info(`Booting Apple TV Simulator (${tvUdid})...`)
  Bun.spawnSync(['xcrun', 'simctl', 'boot', tvUdid], { stdout: 'ignore', stderr: 'ignore' })
  Bun.spawnSync(['open', '-a', 'Simulator'], { stdout: 'ignore', stderr: 'ignore' })
  await outro('Apple TV Simulator launched', { startTime: perf, useSeconds: true })
}
