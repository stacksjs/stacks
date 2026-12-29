import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import process from 'node:process'
import { defaultsPath, projectPath } from '@stacksjs/path'
import { dashboardAppIconPath } from '../dashboard-app-icon'
import { dashboardWindowExecutable } from './dashboard-app-bundle'

export type CraftBinaryResolver = (explicit?: string) => string
export type CraftPathLocator = (binary: string) => string | null

export interface DashboardCraftResolutionOptions {
  disabled?: boolean
  explicit?: string
  findOnPath?: CraftPathLocator
}

/**
 * Detect the JS `craft` CLI wrapper shim (e.g. `~/.bun/bin/craft`), which uses
 * `@stacksjs/clapp` and rejects the native Craft binary flags (`--url`,
 * `--titlebar-hidden`, `--persistent-storage`). Compiled native binaries and
 * lightweight test shell stubs (`#!/bin/sh`) return `false`.
 */
export function isCraftCliShim(binaryPath: string): boolean {
  if (!binaryPath || !existsSync(binaryPath))
    return false

  let fd: number | undefined

  try {
    if (!statSync(binaryPath).isFile())
      return false

    fd = openSync(binaryPath, 'r')
    const buffer = Buffer.alloc(2048)
    const bytesRead = readSync(fd, buffer, 0, buffer.length, 0)
    if (bytesRead < 2 || buffer[0] !== 0x23 || buffer[1] !== 0x21)
      return false

    const header = buffer.subarray(0, bytesRead).toString('utf8')
    return header.includes('CRAFT_CLI_SPAWN_MARKER') || header.includes('@stacksjs/clapp')
  }
  catch {
    return false
  }
  finally {
    if (fd !== undefined) {
      try { closeSync(fd) }
      catch {}
    }
  }
}

export function resolveDashboardCraftExecutable(
  resolveCraftBinary: CraftBinaryResolver,
  options: DashboardCraftResolutionOptions = {},
): string | undefined {
  const disabled = options.disabled ?? process.env.STACKS_NO_NATIVE === '1'
  if (disabled) return undefined

  const explicit = options.explicit ?? process.env.CRAFT_BIN
  const resolved = resolveCraftBinary(explicit)
  if (resolved !== 'craft') return resolved

  const findOnPath = options.findOnPath ?? (binary => Bun.which(binary))
  const located = findOnPath(resolved) ?? undefined
  if (!located || isCraftCliShim(located))
    return undefined

  return located
}

export type DashboardDesktopPresence = 'dock' | 'menubar' | 'both'

export function dashboardCraftCommand(options: {
  binary: string
  url: string
  title?: string
  icon?: string
  presence?: DashboardDesktopPresence
  verbose?: boolean
}): string[] {

  const windowTitle = options.title?.trim() || 'Stacks Admin Panel'
  const showTray = options.presence === 'menubar' || options.presence === 'both'
  const hideDock = options.presence === 'menubar'
  // Both webviews need the same WebKit data store for the session cookie and
  // for appearance changes to reach the dashboard while Settings is open.
  return [
    options.binary,
    '--url', options.url,
    '--title', windowTitle,
    '--app-name', windowTitle,
    '--width', '1400',
    '--height', '900',
    '--titlebar-hidden',
    '--persistent-storage',
    ...(options.icon ? ['--icon', options.icon] : []),
    ...(showTray ? ['--system-tray'] : []),
    ...(hideDock ? ['--hide-dock-icon'] : []),
    ...(options.verbose ? ['--dev-tools'] : ['--quiet']),
  ]
}

/**
 * What the window, the Dock and the app menu call the panel: the app's own
 * brand (`dashboard.brand`) when it has one, as its pages do, and otherwise
 * the framework's name beside the app's.
 */
export function dashboardWindowTitle(settings: { brand?: unknown } | undefined, appName: unknown): string {
  const named = typeof appName === 'string' ? appName.trim() : ''
  const { brand } = settings ?? {}

  if (brand && typeof brand === 'object') {
    const { name } = brand as { name?: unknown }
    const own = (typeof name === 'string' ? name.trim() : '') || named
    if (own)
      return own
  }

  if (named && !['stacks', 'stacks dashboard', 'stacks admin panel'].includes(named.toLowerCase()))
    return `${named} - Stacks Admin Panel`

  return 'Stacks Admin Panel'
}

export async function resolveDashboardWindowTitle(): Promise<string> {
  try {
    const { config, overridesReady } = await import('@stacksjs/config')
    await overridesReady
    return dashboardWindowTitle(config.dashboard, config.app?.name)
  }
  catch { /* fall back to default title */ }
  return dashboardWindowTitle(undefined, undefined)
}

/** The supervisor owns the native window so its webviews survive worker swaps. */
export async function openDashboardNativeWindow(
  url: string,
  verbose: boolean,
  signal?: AbortSignal,
): Promise<Bun.Subprocess<'inherit' | 'ignore', 'inherit' | 'ignore', 'inherit'> | undefined> {
  if (signal?.aborted)
    return undefined

  if (process.env.STACKS_NO_NATIVE === '1') {
    console.log('  Native window disabled by STACKS_NO_NATIVE=1. Open the dashboard URL in a browser.')
    return undefined
  }

  let resolveCraftBinary: CraftBinaryResolver | undefined
  const explicitCraftSdk = process.env.CRAFT_SDK_SRC

  if (explicitCraftSdk) {
    try {
      ;({ resolveCraftBinary } = await import(explicitCraftSdk) as { resolveCraftBinary?: CraftBinaryResolver })
      if (!resolveCraftBinary)
        throw new Error('CRAFT_SDK_SRC must export resolveCraftBinary')
    }
    catch (error) {
      throw new Error(`Could not load CRAFT_SDK_SRC ${explicitCraftSdk}: ${error instanceof Error ? error.message : error}`)
    }
  }
  else {
    try {
      ;({ resolveCraftBinary } = await import('craft-native') as { resolveCraftBinary?: CraftBinaryResolver })
    }
    catch { /* fall back to the browser when Craft is unavailable */ }
  }

  if (signal?.aborted)
    return undefined

  const binary = resolveCraftBinary && resolveDashboardCraftExecutable(resolveCraftBinary)

  if (!binary) {
    console.log('  Native window unavailable. Run pantry install craft, set CRAFT_BIN, or open the dashboard URL in a browser.')
    return undefined
  }

  // The launcher is machine-local and runs before the browser signs anyone in.
  // The local viewer's persisted choice is the only preference it may read.
  const defaults = defaultsPath()
  const project = projectPath()
  let iconPreference: unknown
  let presence: DashboardDesktopPresence | undefined

  try {
    const { readDashboardPreferences } = await import(
      defaultsPath('app/Actions/Dashboard/Settings/dashboard-preferences-store.ts')
    )
    const savedAppearance = (await readDashboardPreferences('local', project)).preferences.appearance
    iconPreference = savedAppearance?.appIcon
    if (savedAppearance?.desktopPresence === 'dock' || savedAppearance?.desktopPresence === 'menubar' || savedAppearance?.desktopPresence === 'both')
      presence = savedAppearance.desktopPresence
  }
  catch { /* A malformed local preference must not keep the window from opening. */ }
  const icon = await dashboardAppIconPath(defaults, project, iconPreference)
  const title = await resolveDashboardWindowTitle()
  if (signal?.aborted)
    return undefined

  const executable = await dashboardWindowExecutable({ binary, name: title, icon, directory: projectPath('storage/framework/runtime/dashboard-app') })
  if (signal?.aborted)
    return undefined

  return Bun.spawn(dashboardCraftCommand({ binary: executable, url, title, icon, presence, verbose }), {
    stdin: verbose ? 'inherit' : 'ignore',
    stdout: verbose ? 'inherit' : 'ignore',
    stderr: 'inherit',
  })
}
