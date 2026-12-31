import type { DesktopConfig, DesktopUpdatesConfig, MacosAgentConfig, MacosDesktopConfig, MacosPermissions, MacosPrewarmWindowConfig, MacosSplashConfig } from '@stacksjs/types'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { plistValue, renderUserlandPlistEntries, xmlEscape } from './index'
import type { DesktopResolveContext } from './inferred-defaults'
import { extractSharedDesktopConfig, inferDesktopProjectDefaults, mergeSharedMacosDesktopConfig, resolveUpdatesWithFeedUrl } from './inferred-defaults'
import { desktopUpdatesProblems } from './update-signing'

/**
 * The native macOS app (`config/desktop.ts` `macos`): Craft's AppKit host
 * drawing the project's stx screens, with no launcher and no web view. Every
 * function here is a pure function of the config, so the bundle's contents can
 * be asserted without building or signing anything; `build/desktop-macos.ts`
 * does the building.
 */

export const MACOS_DEFAULTS = {
  minimumSystemVersion: '13.0',
  category: 'public.app-category.productivity',
  nativeScreensDir: 'resources/native',
  initialScreen: 'Main',
  window: { width: 1180, height: 760, minWidth: 820, minHeight: 520 },
} as const

/** What the build writes into `Contents/Resources` itself, so `macos.agent.resources` cannot use these names. */
export const RESERVED_RESOURCES: ReadonlySet<string> = new Set(['web', 'native-screen.js', 'native-screens', 'craft-app.json', 'desktop-agent.json', 'PrivacyInfo.xcprivacy', 'AppIcon.icns'])

export interface ResolvedMacosDesktop extends Omit<MacosDesktopConfig, 'agent' | 'appName' | 'bundleId' | 'nativeScreens' | 'updates'> {
  appName: string
  bundleId: string
  nativeScreens: string[] | Record<string, string>
  updates?: DesktopUpdatesConfig & { feedUrl: string }
  /** `macos.agent`, with `true` spelled out; null when the app talks to a hosted API or runs standalone. */
  agent: MacosAgentConfig | null
  /** Offline standalone native app with no remote URL or local Bun agent. */
  standalone: boolean
  /** The hosted API, the agent's loopback origin, or empty string when `standalone` without a `url`. */
  url: string
  version: string
  buildNumber: string
  minimumSystemVersion: string
  category: string
  nativeScreensDir: string
  initialScreen: string
  sandbox: boolean
  /** The executable's name inside `Contents/MacOS`: the app's name, as it shows in prompts and Activity Monitor. */
  executable: string
}

/**
 * The directory a desktop build reads `config/desktop.ts` and its screens from:
 * `STACKS_DESKTOP_ROOT` (`buddy dev:desktop --root <dir>`), resolved against
 * the project, else the project itself. A sample app inside a project is such
 * a directory: its own config and screens, the project's packages.
 */
export function desktopRoot(projectRoot: string, env: Record<string, string | undefined> = process.env): string {
  const chosen = env.STACKS_DESKTOP_ROOT?.trim()
  return chosen ? resolve(projectRoot, chosen) : projectRoot
}

/** `dir` resolved against the project for `--root`, or why it cannot be one. */
export function checkDesktopRoot(dir: string, projectRoot: string): { root: string } | { error: string } {
  const root = resolve(projectRoot, dir)
  if (!existsSync(join(root, 'config/desktop.ts')))
    return { error: `${root} has no config/desktop.ts. --root names a directory that declares a desktop app, such as a sample inside this project.` }

  return { root }
}

/** `config/desktop.ts` of a project, or null when it has none or no `macos` section. */
export async function loadDesktopConfig(root: string): Promise<DesktopConfig | null> {
  const file = join(root, 'config/desktop.ts')
  if (!existsSync(file)) return null

  const module = await import(`${pathToFileURL(file).href}?t=${Date.now()}`) as { default?: DesktopConfig }
  return module.default ?? null
}

/** Whether the project declares a native macOS app. */
export async function hasMacosDesktop(root: string): Promise<boolean> {
  return Boolean((await loadDesktopConfig(root))?.macos)
}

export async function loadMacosDesktop(root: string, packageVersion = '0.0.0'): Promise<ResolvedMacosDesktop | null> {
  const config = await loadDesktopConfig(root)
  if (!config?.macos) return null

  const inferred = inferDesktopProjectDefaults(root)
  return resolveMacosDesktop(config.macos, packageVersion, { shared: extractSharedDesktopConfig(config), inferred })
}

function isRouteMapNativeScreens(nativeScreens: MacosDesktopConfig['nativeScreens']): boolean {
  if (Array.isArray(nativeScreens) || !nativeScreens || typeof nativeScreens !== 'object')
    return false

  const keys = Object.keys(nativeScreens)
  return keys.length > 0 && keys.every(key => key.startsWith('/'))
}

function screenNameFromTarget(target: string): string {
  const trimmed = target.trim()

  if (trimmed.endsWith('.stx')) {
    const base = trimmed.split('/').pop() ?? trimmed
    return base.slice(0, -4)
  }

  return trimmed
}

export function resolveMacosDesktop(
  rawConfig: MacosDesktopConfig,
  packageVersion = '0.0.0',
  context?: DesktopResolveContext,
): ResolvedMacosDesktop {
  const config = mergeSharedMacosDesktopConfig(rawConfig, context)
  const version = config.version ?? packageVersion
  const agent = config.agent ? (config.agent === true ? {} : { ...config.agent }) : null
  const nativeScreens = config.nativeScreens ?? []
  const routeMap = isRouteMapNativeScreens(nativeScreens)
  const derivedRoutes = routeMap
    ? Object.fromEntries(Object.entries(nativeScreens).map(([pattern, target]) => [pattern, screenNameFromTarget(target)]))
    : undefined
  const routes = derivedRoutes || config.routes
    ? { ...(derivedRoutes ?? {}), ...(config.routes ?? {}) }
    : undefined
  const screenNames = Object.keys(macosScreens({ nativeScreens, nativeScreensDir: config.nativeScreensDir }))
  const defaultInitial = (routeMap ? derivedRoutes?.['/'] : undefined)
    ?? (screenNames.includes('Main') ? 'Main' : screenNames[0])
    ?? MACOS_DEFAULTS.initialScreen
  const appName = config.appName ?? ''
  const bundleId = config.bundleId ?? ''
  const { updates: rawUpdates, ...restConfig } = config
  const updates = resolveUpdatesWithFeedUrl(rawUpdates, config.url)
  return {
    ...restConfig,
    appName,
    bundleId,
    nativeScreens,
    ...(updates ? { updates } : {}),
    ...(routes ? { routes } : {}),
    agent,
    standalone: config.standalone === true,
    url: agent ? 'http://127.0.0.1' : config.url ?? '',
    version,
    buildNumber: config.buildNumber ?? version.split(/[-+]/)[0]!,
    minimumSystemVersion: config.minimumSystemVersion ?? MACOS_DEFAULTS.minimumSystemVersion,
    category: config.category ?? MACOS_DEFAULTS.category,
    nativeScreensDir: config.nativeScreensDir ?? MACOS_DEFAULTS.nativeScreensDir,
    initialScreen: config.initialScreen ?? defaultInitial,
    sandbox: config.sandbox !== false,
    executable: appName,
  }
}

/** Why a config cannot build, as a list; empty when it can. */
export function validateMacosDesktop(config: ResolvedMacosDesktop): string[] {
  const errors: string[] = []
  if (!config.appName?.trim()) errors.push('macos.appName is required')
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]*\.[A-Za-z0-9.-]+$/.test(config.bundleId ?? '')) errors.push('macos.bundleId must be a reverse-DNS identifier such as com.example.app')
  if (config.teamId !== undefined && !/^[A-Z0-9]{10}$/.test(config.teamId)) errors.push('macos.teamId must be the 10-character Apple Developer team ID')
  if (!/^\d+(?:\.\d+){0,2}$/.test(config.version)) errors.push(`macos.version must be one to three numeric components, not "${config.version}"`)
  if (!/^[A-Za-z0-9.-]+$/.test(config.buildNumber)) errors.push('macos.buildNumber must contain only letters, numbers, periods and hyphens')
  if (!/^\d+(?:\.\d+){0,2}$/.test(config.minimumSystemVersion)) errors.push('macos.minimumSystemVersion must be a macOS version such as 13.0')
  if (!/^public\.app-category\.[a-z][a-z0-9-]*$/.test(config.category)) errors.push('macos.category must be an LSApplicationCategoryType such as public.app-category.productivity')

  if (!config.agent) {
    if (config.url) {
      try {
        const url = new URL(config.url)
        if (!['http:', 'https:'].includes(url.protocol)) errors.push('macos.url must be an http(s) origin')
      }
      catch { errors.push('macos.url must be the server origin the app talks to, e.g. https://example.com, turn on macos.agent, or set macos.standalone: true') }
    }
    else if (!config.standalone) {
      errors.push('macos.url must be the server origin the app talks to, e.g. https://example.com, or turn on macos.agent to run the API inside the app')
    }
  }
  else {
    if (config.agent.port !== undefined && !(Number.isInteger(config.agent.port) && config.agent.port > 1024 && config.agent.port < 65536))
      errors.push('macos.agent.port must be a port above 1024')

    for (const [name, path] of Object.entries(config.agent.resources ?? {})) {
      // Each becomes Contents/Resources/<name>, beside what the build itself writes there.
      if (!/^[\w-][\w.-]*$/.test(name) || RESERVED_RESOURCES.has(name))
        errors.push(`macos.agent.resources: "${name}" must be a plain file name (letters, digits, . _ -) other than ${[...RESERVED_RESOURCES].join(', ')}`)
      if (typeof path !== 'string' || !path.trim()) errors.push(`macos.agent.resources.${name} must be a path in the project`)
    }
  }

  const agentResourceNames = new Set(Object.keys(config.agent?.resources ?? {}))

  for (const [name, path] of Object.entries(config.assets ?? {})) {
    if (!/^[\w-][\w.-]*$/.test(name) || RESERVED_RESOURCES.has(name))
      errors.push(`macos.assets: "${name}" must be a plain file name (letters, digits, . _ -) other than ${[...RESERVED_RESOURCES].join(', ')}`)
    if (typeof path !== 'string' || !path.trim())
      errors.push(`macos.assets.${name} must be a path in the project`)
    if (agentResourceNames.has(name))
      errors.push(`macos.assets.${name} collides with macos.agent.resources.${name}`)
  }

  const lights = config.window?.trafficLights
  if (lights !== undefined && !(Array.isArray(lights) && lights.length === 2 && lights.every(value => Number.isFinite(value) && value >= 0)))
    errors.push('macos.window.trafficLights must be [x, y], two points from the window\'s top-left')

  for (const [index, item] of (config.dockMenu ?? []).entries()) {
    if (!item?.title?.trim()) errors.push(`macos.dockMenu[${index}] needs a title`)
    if (!item?.action?.trim()) errors.push(`macos.dockMenu[${index}] needs an action`)
  }

  const names = Object.keys(macosScreens(config))
  errors.push(...menuBarProblems(config, names))
  errors.push(...splashAndPrewarmProblems(config, names))
  if (!names.length) errors.push('macos.nativeScreens must name at least one screen')
  if (names.length && !names.includes(config.initialScreen)) errors.push(`macos.initialScreen "${config.initialScreen}" is not one of the native screens (${names.join(', ')})`)

  for (const [pattern, screen] of Object.entries(config.routes ?? {})) {
    if (!pattern.startsWith('/')) errors.push(`macos.routes: "${pattern}" must start with "/"`)
    if (!names.includes(screen)) errors.push(`macos.routes["${pattern}"] targets "${screen}", which is not one of the native screens (${names.join(', ')})`)
  }

  for (const scheme of config.urlSchemes ?? []) if (!/^[a-z][a-z0-9+.-]*$/.test(scheme)) errors.push(`macos.urlSchemes: "${scheme}" is not a valid URL scheme`)

  if (config.updates) {
    errors.push(...desktopUpdatesProblems(config.updates, 'macos.updates', { decodeKeys: true }))
    // An update is offered when its version is newer, which only full versions can say.
    if (!/^\d+\.\d+\.\d+$/.test(config.version)) errors.push(`macos.version must be major.minor.patch (1.4.0) when macos.updates is set, not "${config.version}": the app compares versions to know an update is newer`)
  }

  return errors
}

/**
 * What the AppKit host reads as `updates` in `craft-app.json`: only what an
 * installed app needs to ask and to verify. Where a release is stored (`disk`,
 * `prefix`, `artifactBaseUrl`) stays on the releaser's side. The channel and
 * the interval are written out in full, so the host needs no defaults of its own.
 */
export interface MacosHostUpdates {
  feedUrl: string
  publicKeys: Record<string, string>
  channel: string
  checkEveryHours: number
}

export function macosHostUpdates(updates: DesktopUpdatesConfig): MacosHostUpdates {
  return {
    feedUrl: (updates.feedUrl ?? '').replace(/\/+$/, ''),
    publicKeys: { ...updates.publicKeys },
    channel: updates.channel || 'stable',
    checkEveryHours: updates.checkEveryHours ?? 24,
  }
}

/**
 * Whether a build of this distribution updates itself: it has `macos.updates`
 * and it is not for the Mac App Store. The Store replaces its own apps, and
 * App Review rejects one that downloads and installs code, so a Store build
 * carries neither the `updates` settings nor the updater in its host.
 */
export function macosSelfUpdates(config: Pick<MacosDesktopConfig, 'updates'>, distribution: MacosDistribution | undefined): boolean {
  return Boolean(config.updates) && (distribution === 'development' || distribution === 'developer-id')
}

/** Screen name to its `.stx` source, relative to the project root. */
export function macosScreens(config: Pick<MacosDesktopConfig, 'nativeScreens' | 'nativeScreensDir'>): Record<string, string> {
  const dir = config.nativeScreensDir ?? MACOS_DEFAULTS.nativeScreensDir
  if (!config.nativeScreens) return {}
  if (Array.isArray(config.nativeScreens)) return Object.fromEntries(config.nativeScreens.map(name => [name, `${dir}/${name}.stx`]))

  const screenMap: Record<string, string> = config.nativeScreens

  if (isRouteMapNativeScreens(screenMap)) {
    const screens: Record<string, string> = {}

    for (const target of Object.values(screenMap)) {
      const name = screenNameFromTarget(target)
      const path = target.trim().endsWith('.stx') ? target.trim() : `${dir}/${name}.stx`
      screens[name] ??= path
    }

    return screens
  }

  return { ...screenMap }
}

/** Modifiers an accelerator may name, as the AppKit host reads them. */
const ACCELERATOR_MODIFIERS = new Set(['cmd', 'command', 'meta', 'super', 'cmdorctrl', 'commandorcontrol', 'commandorctrl', 'cmdorcontrol', 'ctrl', 'control', 'alt', 'option', 'opt', 'shift'])
/** Keys an accelerator may end with, beside letters, digits and F1 to F20. */
const ACCELERATOR_KEYS = new Set(['-', 'minus', '=', 'equal', 'plus', '[', ']', ';', '\'', ',', '.', '/', '\\', '`', 'space', 'return', 'enter', 'tab', 'escape', 'esc', 'backspace', 'delete', 'forwarddelete', 'up', 'down', 'left', 'right', 'home', 'end', 'pageup', 'pagedown'])

/** Why a global shortcut's accelerator would be refused by the host, or null when it would not. */
export function acceleratorProblem(accelerator: string): string | null {
  const parts = accelerator.toLowerCase().split('+').map(part => part.trim())
  const key = parts.at(-1) ?? ''
  if (!key || parts.slice(0, -1).includes('')) return 'is not a shortcut: write modifiers and a key, like cmd+shift+k'

  const unknown = parts.slice(0, -1).find(part => !ACCELERATOR_MODIFIERS.has(part))
  if (unknown) return `names "${unknown}", which is not a modifier: use cmd, ctrl, alt or shift`

  const functionKey = /^f(?:[1-9]|1\d|20)$/.test(key)
  if (!/^[a-z0-9]$/.test(key) && !functionKey && !ACCELERATOR_KEYS.has(key)) return `ends with "${key}", which is not a key a shortcut can use`

  const modifiers = parts.slice(0, -1)
  if (!functionKey && !modifiers.some(part => part !== 'shift')) return 'needs cmd, ctrl or alt: without one it would take the key from every app\'s typing'

  return null
}

function menuBarProblems(config: ResolvedMacosDesktop, screens: string[]): string[] {
  const errors: string[] = []
  const items = config.statusItems ?? []
  if (config.menuBarOnly && !items.length) errors.push('macos.menuBarOnly needs at least one macos.statusItems entry: without one the app has no way to be reached')
  const seen = new Set<string>()

  for (const [index, item] of items.entries()) {
    const where = `macos.statusItems[${index}]`
    if (!item?.id?.trim()) errors.push(`${where} needs an id`)
    else if (seen.has(item.id)) errors.push(`${where}: the id "${item.id}" is used twice`)
    else seen.add(item.id)
    if (!item?.icon?.trim() && !item?.title?.trim()) errors.push(`${where} needs an icon or a title`)

    if (item?.popover) {
      if (!screens.includes(item.popover.screen)) errors.push(`${where}.popover.screen "${item.popover.screen}" is not one of the native screens (${screens.join(', ')})`)

      for (const side of ['width', 'height'] as const) {
        const value = item.popover[side]
        if (value !== undefined && !(Number.isFinite(value) && value > 0)) errors.push(`${where}.popover.${side} must be a positive number of points`)
      }
    }

    for (const [position, entry] of (item?.menu ?? []).entries()) {
      if (!entry?.separator && (!entry?.id?.trim() || !entry?.label?.trim())) errors.push(`${where}.menu[${position}] needs an id and a label, or separator: true`)
    }
  }

  const shortcuts = new Set<string>()

  for (const [index, shortcut] of (config.globalShortcuts ?? []).entries()) {
    const where = `macos.globalShortcuts[${index}]`
    if (!shortcut?.id?.trim()) errors.push(`${where} needs an id`)
    else if (shortcuts.has(shortcut.id)) errors.push(`${where}: the id "${shortcut.id}" is used twice`)
    else shortcuts.add(shortcut.id)
    const problem = typeof shortcut?.accelerator === 'string' ? acceleratorProblem(shortcut.accelerator) : 'is missing'
    if (problem) errors.push(`${where}.accelerator ${problem}`)
  }

  return errors
}

/** Normalized secondary-window prewarm entry written into `craft-app.json`. */
export interface ResolvedMacosPrewarmWindow {
  name: string
  screen: string
  route: string
  title?: string
  width?: number
  height?: number
  minWidth?: number
  minHeight?: number
  titlebarStyle?: 'standard' | 'transparent'
  trafficLights?: [number, number]
  params?: Record<string, unknown>
  keepAlive: boolean
  closeBehavior: 'hide' | 'dispose'
  when: 'splash' | 'idle'
}

/** Normalized launch splash configuration written into `craft-app.json`. */
export interface ResolvedMacosSplash {
  waitsForReady?: boolean
  maxSeconds?: number
  image?: string
  imageDark?: string
  background?: string
  backgroundDark?: string
  preloadScreens?: string[]
}

const HEX_COLOR = /^#[0-9a-f]{6}$/i

/** Resolve `macos.splash`, deduplicating `preloadScreens` and omitting unset keys. */
export function resolveMacosSplash(splash: MacosSplashConfig | undefined): ResolvedMacosSplash | undefined {
  if (!splash) return undefined

  const resolved: ResolvedMacosSplash = {}
  if (splash.waitsForReady !== undefined) resolved.waitsForReady = splash.waitsForReady
  if (splash.maxSeconds !== undefined) resolved.maxSeconds = splash.maxSeconds
  if (splash.image?.trim()) resolved.image = splash.image.trim()
  if (splash.imageDark?.trim()) resolved.imageDark = splash.imageDark.trim()
  if (splash.background !== undefined) resolved.background = splash.background
  if (splash.backgroundDark !== undefined) resolved.backgroundDark = splash.backgroundDark
  if (splash.preloadScreens?.length) resolved.preloadScreens = [...new Set(splash.preloadScreens)]
  return Object.keys(resolved).length > 0 ? resolved : undefined
}

/** Resolve `macos.prewarmWindows` (shorthand screen names or full entries) into host descriptors. */
export function resolveMacosPrewarmWindows(entries: MacosDesktopConfig['prewarmWindows']): ResolvedMacosPrewarmWindow[] {
  if (!entries?.length) return []

  return entries.map((raw) => {
    const entry: MacosPrewarmWindowConfig = typeof raw === 'string' ? { screen: raw } : raw
    const screen = entry.screen?.trim() ?? ''
    const name = (entry.name ?? screen.toLowerCase()).trim()
    const route = (entry.route ?? screen).trim()
    const keepAlive = entry.keepAlive ?? (entry.closeBehavior !== 'dispose')
    const closeBehavior = entry.closeBehavior ?? (keepAlive ? 'hide' : 'dispose')
    const when = entry.when ?? 'splash'
    return {
      name,
      screen,
      route,
      ...(entry.title !== undefined ? { title: entry.title } : {}),
      ...(entry.width !== undefined ? { width: entry.width } : {}),
      ...(entry.height !== undefined ? { height: entry.height } : {}),
      ...(entry.minWidth !== undefined ? { minWidth: entry.minWidth } : {}),
      ...(entry.minHeight !== undefined ? { minHeight: entry.minHeight } : {}),
      ...(entry.titlebarStyle !== undefined ? { titlebarStyle: entry.titlebarStyle } : {}),
      ...(entry.trafficLights !== undefined ? { trafficLights: entry.trafficLights } : {}),
      ...(entry.params !== undefined ? { params: entry.params } : {}),
      keepAlive,
      closeBehavior,
      when,
    }
  })
}

function splashAndPrewarmProblems(config: ResolvedMacosDesktop, screens: string[]): string[] {
  const errors: string[] = []

  if (config.splash) {
    const { splash } = config
    if (splash.maxSeconds !== undefined && !(Number.isFinite(splash.maxSeconds) && splash.maxSeconds > 0))
      errors.push('macos.splash.maxSeconds must be a positive number of seconds')

    for (const key of ['background', 'backgroundDark'] as const) {
      const value = splash[key]
      if (value !== undefined && !HEX_COLOR.test(value))
        errors.push(`macos.splash.${key} must be a #RRGGBB color`)
    }

    if (splash.image !== undefined && !splash.image.trim())
      errors.push('macos.splash.image must be a non-empty asset path')
    if (splash.imageDark !== undefined && !splash.imageDark.trim())
      errors.push('macos.splash.imageDark must be a non-empty asset path')

    for (const screen of splash.preloadScreens ?? []) {
      if (!screens.includes(screen))
        errors.push(`macos.splash.preloadScreens targets "${screen}", which is not one of the native screens (${screens.join(', ')})`)
    }
  }

  const seenNames = new Set<string>()

  for (const [index, raw] of (config.prewarmWindows ?? []).entries()) {
    const where = `macos.prewarmWindows[${index}]`
    const entry: MacosPrewarmWindowConfig = typeof raw === 'string' ? { screen: raw } : raw
    const screen = entry?.screen?.trim() ?? ''

    if (!screen) {
      errors.push(`${where} needs a screen name`)
      continue
    }

    if (!screens.includes(screen))
      errors.push(`${where}.screen "${screen}" is not one of the native screens (${screens.join(', ')})`)
    const name = (entry.name ?? screen.toLowerCase()).trim()
    if (!name) errors.push(`${where}.name must not be empty`)
    else if (name.toLowerCase() === 'main') errors.push(`${where}.name cannot be "main": the main window is prepared automatically`)
    else if (seenNames.has(name.toLowerCase())) errors.push(`${where}: window name "${name}" is used twice`)
    else seenNames.add(name.toLowerCase())

    for (const side of ['width', 'height', 'minWidth', 'minHeight'] as const) {
      const value = entry[side]
      if (value !== undefined && !(Number.isFinite(value) && value > 0))
        errors.push(`${where}.${side} must be a positive number of points`)
    }

    if (entry.width !== undefined && entry.minWidth !== undefined && entry.minWidth > entry.width)
      errors.push(`${where}.minWidth (${entry.minWidth}) cannot exceed width (${entry.width})`)
    if (entry.height !== undefined && entry.minHeight !== undefined && entry.minHeight > entry.height)
      errors.push(`${where}.minHeight (${entry.minHeight}) cannot exceed height (${entry.height})`)
    if (entry.titlebarStyle !== undefined && entry.titlebarStyle !== 'standard' && entry.titlebarStyle !== 'transparent')
      errors.push(`${where}.titlebarStyle must be "standard" or "transparent"`)
    if (entry.trafficLights !== undefined && !(Array.isArray(entry.trafficLights) && entry.trafficLights.length === 2 && entry.trafficLights.every(value => Number.isFinite(value) && value >= 0)))
      errors.push(`${where}.trafficLights must be [x, y], two non-negative numbers of points`)
    if (entry.closeBehavior !== undefined && entry.closeBehavior !== 'hide' && entry.closeBehavior !== 'dispose')
      errors.push(`${where}.closeBehavior must be "hide" or "dispose"`)
    if (entry.keepAlive === false && entry.closeBehavior === 'hide')
      errors.push(`${where}: keepAlive: false conflicts with closeBehavior: "hide"`)
    if (entry.keepAlive === true && entry.closeBehavior === 'dispose')
      errors.push(`${where}: keepAlive: true conflicts with closeBehavior: "dispose"`)
    if (entry.when !== undefined && entry.when !== 'splash' && entry.when !== 'idle')
      errors.push(`${where}.when must be "splash" or "idle"`)
  }

  return errors
}

/**
 * What the host reads from `Contents/Resources/craft-app.json` when Finder
 * launches it with no arguments. `updates` is written for a development or
 * Developer ID build and for no other: with no distribution named there is
 * none, so a caller cannot put the updater's settings in a Store app by
 * leaving an argument out.
 */
export function renderHostConfig(config: ResolvedMacosDesktop, distribution?: MacosDistribution): string {
  const window = { ...MACOS_DEFAULTS.window, ...config.window }
  const splash = resolveMacosSplash(config.splash)
  const explicitPrewarm = resolveMacosPrewarmWindows(config.prewarmWindows)
  // Bridge splash.preloadScreens into prewarmWindows when not already listed so Craft's AppKit host
  // actually warms those secondary screens during the launch splash without duplicating config.
  const prewarmedScreens = new Set(explicitPrewarm.map(entry => entry.screen))
  const prewarmedNames = new Set(explicitPrewarm.map(entry => entry.name.toLowerCase()))
  const splashDerivedPrewarm: ResolvedMacosPrewarmWindow[] = (splash?.preloadScreens ?? [])
    .filter(screen => screen !== config.initialScreen && !prewarmedScreens.has(screen) && !prewarmedNames.has(screen.toLowerCase()))
    .map(screen => ({
      name: screen.toLowerCase(),
      screen,
      route: screen,
      keepAlive: true,
      closeBehavior: 'hide',
      when: 'splash',
    }))
  const prewarmWindows = [...explicitPrewarm, ...splashDerivedPrewarm]
  return `${JSON.stringify({
    // An agent app with a fixed port bakes its loopback apiUrl into craft-app.json so
    // hardened Release builds (where Craft ignores --api-url overrides) still connect
    // cleanly to the local agent. Ephemeral-port agents rely on --api-url from the launcher.
    ...(config.agent
      ? (config.agent.port ? { apiUrl: `http://127.0.0.1:${config.agent.port}` } : {})
      : (config.url ? { apiUrl: config.url.replace(/\/+$/, '') } : {})),
    ...(config.standalone ? { standalone: true } : {}),
    title: config.appName,
    route: config.initialScreen,
    ...(config.routes && Object.keys(config.routes).length ? { routes: { ...config.routes } } : {}),
    ...(config.nativeApp ? { nativeApp: true } : {}),
    // The agent issues the session cookie at /native/session; a hosted API has no such endpoint.
    session: Boolean(config.agent),
    titlebarStyle: window.titlebarStyle ?? 'standard',
    width: window.width,
    height: window.height,
    minWidth: window.minWidth,
    minHeight: window.minHeight,
    ...(window.trafficLights ? { trafficLights: window.trafficLights } : {}),
    ...(splash ? { splash } : {}),
    ...(prewarmWindows.length ? { prewarmWindows } : {}),
    ...(config.webkit ? { webkit: true } : {}),
    ...(config.dockMenu?.length ? { dockMenu: config.dockMenu.map(item => ({ title: item.title, action: item.action })) } : {}),
    ...(config.menuBarOnly ? { menuBarOnly: true } : {}),
    ...(config.statusItems?.length ? { statusItems: config.statusItems.map(hostStatusItem) } : {}),
    ...(config.globalShortcuts?.length ? { globalShortcuts: config.globalShortcuts.map(({ id, accelerator }) => ({ id, accelerator })) } : {}),
    ...(config.updates && macosSelfUpdates(config, distribution) ? { updates: macosHostUpdates(config.updates) } : {}),
  }, null, 2)}\n`
}

/** A status item as the host reads it: a popover names its screen as the host's `route`. */
function hostStatusItem(item: NonNullable<ResolvedMacosDesktop['statusItems']>[number]): Record<string, unknown> {
  const { popover, ...rest } = item
  if (!popover) return rest

  const { screen, ...size } = popover
  return { ...rest, popover: { route: screen, ...size } }
}

/** The host's command line, for a bare executable run during development. */
export function hostArguments(config: ResolvedMacosDesktop, nativeBundle: string): string[] {
  return [
    ...(config.url ? ['--api-url', config.url.replace(/\/+$/, '')] : []),
    '--native-bundle',
    nativeBundle,
    ...windowArguments(config),
    '--no-session',
  ]
}

/**
 * The host's command line under an agent, less `--api-url` and
 * `--native-bundle`, which the launcher adds once it knows its port and where
 * the screens are. No `--no-session`: the host asks the agent for its session.
 */
export function agentHostArguments(config: ResolvedMacosDesktop): string[] {
  return windowArguments(config)
}

function windowArguments(config: ResolvedMacosDesktop): string[] {
  const window = { ...MACOS_DEFAULTS.window, ...config.window }
  return [
    '--title', config.appName, '--route', config.initialScreen,
    '--titlebar-style', window.titlebarStyle ?? 'standard', '--width', String(window.width), '--height', String(window.height), '--min-width', String(window.minWidth), '--min-height', String(window.minHeight),
    ...(window.trafficLights ? ['--traffic-lights', window.trafficLights.join(',')] : []),
    ...(config.menuBarOnly ? ['--menu-bar-only'] : []),
  ]
}

export interface MacosInfoPlistOptions {
  /** `CFBundleIconFile`, when the bundle carries an icon. */
  iconFile?: string
}

/** Info.plist keys the build owns; an app's `infoPlist` cannot replace them. */
const OWNED_KEYS = ['CFBundleIdentifier', 'CFBundleExecutable', 'CFBundleName', 'CFBundleDisplayName', 'CFBundleShortVersionString', 'CFBundleVersion', 'CFBundlePackageType', 'LSApplicationCategoryType', 'LSMinimumSystemVersion', 'CFBundleIconFile', 'CFBundleURLTypes']

/** What `defaultBrowser` declares the app opens, by Uniform Type Identifier. */
export const BROWSER_DOCUMENT_TYPES: ReadonlyArray<{ name: string, types: string[] }> = [
  { name: 'HTML document', types: ['public.html'] },
  { name: 'XHTML document', types: ['public.xhtml'] },
  { name: 'Web archive', types: ['com.apple.webarchive'] },
  { name: 'PDF document', types: ['com.adobe.pdf'] },
]

/** The prompt sentences `permissions: { camera: true }` and its siblings use when the app gives none. */
export function defaultUsageDescriptions(appName: string): Record<'camera' | 'microphone' | 'location', string> {
  return {
    camera: `${appName} uses the camera when you allow a page or feature to.`,
    microphone: `${appName} uses the microphone when you allow a page or feature to.`,
    location: `${appName} uses your location when you allow a page or feature to.`,
  }
}

/** The `NS*UsageDescription` keys `macos.permissions` asks for. An explicit `usageDescriptions` entry wins. */
export function permissionUsageDescriptions(config: Pick<ResolvedMacosDesktop, 'appName' | 'permissions'>): Record<string, string> {
  const permissions: MacosPermissions = config.permissions ?? {}
  const defaults = defaultUsageDescriptions(config.appName)
  const sentence = (value: boolean | string | undefined, fallback: string): string | undefined => typeof value === 'string' && value.trim() ? value : value ? fallback : undefined
  const usage: Record<string, string> = {}
  const camera = sentence(permissions.camera, defaults.camera)
  if (camera) usage.NSCameraUsageDescription = camera
  const microphone = sentence(permissions.microphone, defaults.microphone)
  if (microphone) usage.NSMicrophoneUsageDescription = microphone
  const location = sentence(permissions.location, defaults.location)

  if (location) {
    usage.NSLocationUsageDescription = location
    usage.NSLocationWhenInUseUsageDescription = location
  }

  return usage
}

export function renderMacosInfoPlist(config: ResolvedMacosDesktop, options: MacosInfoPlistOptions = {}): { xml: string, ignored: string[] } {
  const owns = config.defaultBrowser ? [...OWNED_KEYS, 'CFBundleDocumentTypes'] : OWNED_KEYS
  const declared: Record<string, unknown> = { ...permissionUsageDescriptions(config), ...config.usageDescriptions, ...config.infoPlist }
  // A browser loads whatever page it is given, http included; App Transport
  // Security would otherwise refuse every plain-http page in its web views.
  if (config.defaultBrowser && declared.NSAppTransportSecurity === undefined)
    declared.NSAppTransportSecurity = { NSAllowsArbitraryLoadsInWebContent: true }
  // A menu-bar app never shows a Dock icon, not even for the moment before the host says so.
  if (config.menuBarOnly && declared.LSUIElement === undefined) declared.LSUIElement = true
  const { xml: extra, ignored } = renderUserlandPlistEntries(Object.fromEntries(Object.entries(declared).filter(([key]) => !owns.includes(key))))
  const owned = Object.keys(declared).filter(key => owns.includes(key))
  const urlTypes: Array<Record<string, unknown>> = []
  if (config.urlSchemes?.length) urlTypes.push({ CFBundleURLName: config.bundleId, CFBundleURLSchemes: config.urlSchemes })
  if (config.defaultBrowser) urlTypes.push({ CFBundleURLName: 'Web site URL', CFBundleTypeRole: 'Viewer', CFBundleURLSchemes: ['http', 'https'] })
  const schemes = urlTypes.length ? `  <key>CFBundleURLTypes</key>${plistValue(urlTypes, '  ')}\n` : ''
  const documents = config.defaultBrowser
    ? `  <key>CFBundleDocumentTypes</key>${plistValue(BROWSER_DOCUMENT_TYPES.map(type => ({ CFBundleTypeName: type.name, CFBundleTypeRole: 'Viewer', LSHandlerRank: 'Default', LSItemContentTypes: type.types })), '  ')}\n`
    : ''
  const icon = options.iconFile ? `  <key>CFBundleIconFile</key><string>${xmlEscape(options.iconFile)}</string>\n` : ''
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleDisplayName</key><string>${xmlEscape(config.appName)}</string>
  <key>CFBundleExecutable</key><string>${xmlEscape(config.executable)}</string>
  <key>CFBundleIdentifier</key><string>${xmlEscape(config.bundleId)}</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>${xmlEscape(config.appName)}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${xmlEscape(config.version)}</string>
  <key>CFBundleVersion</key><string>${xmlEscape(config.buildNumber)}</string>
  <key>LSApplicationCategoryType</key><string>${xmlEscape(config.category)}</string>
  <key>LSMinimumSystemVersion</key><string>${xmlEscape(config.minimumSystemVersion)}</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key><true/>
  <key>ITSAppUsesNonExemptEncryption</key><false/>
${icon}${schemes}${documents}${extra}</dict>
</plist>
`
  return { xml, ignored: [...ignored, ...owned] }
}

/**
 * Who a build is for.
 *
 * - `development`: this Mac. Signed with an Apple Development identity when
 *   there is one, else ad hoc.
 * - `developer-id`: people who download it from you (`buddy release:desktop`,
 *   `buddy build:dmg` with an identity). Signed with a Developer ID
 *   Application certificate under the hardened runtime, notarized, and never
 *   sandboxed: an app that updates itself replaces its own bundle, which the
 *   App Sandbox does not allow. It carries none of the Store's entitlements.
 * - `app-store`: the Mac App Store (`buddy desktop:apple:package`). Sandboxed,
 *   with the application identifier and Keychain group, and no updater.
 */
export type MacosDistribution = 'development' | 'developer-id' | 'app-store'

/**
 * The signed app's entitlements. The sandbox and outbound network are what
 * the Mac App Store requires of an app that only talks to a server; the
 * application identifier and keychain access group are what let the app keep
 * its sign-in in the data-protection Keychain, and need a team. A development
 * build carries neither (it is signed ad hoc, which cannot hold them), and
 * nor does a Developer ID build: those entitlements are restricted, and
 * outside the Store they need a provisioning profile a downloaded app has none of.
 *
 * A Developer ID build is not sandboxed, whatever `macos.sandbox` says: see
 * `MacosDistribution`.
 *
 * `permissions` adds a device entitlement for each device the app asks for,
 * sandboxed or not: the hardened runtime refuses the camera, microphone and
 * location without one. Folders, printing and the network are sandbox
 * entitlements, so they only appear in a sandboxed app.
 *
 * Under `agent` the executable is Bun, whose JIT the hardened runtime blocks
 * unless it is allowed, and the agent listens on 127.0.0.1, which a
 * sandboxed app may only do with `network.server`.
 */
export function renderMacosEntitlements(config: ResolvedMacosDesktop, distribution: MacosDistribution): string {
  const entitlements: Record<string, boolean | string | string[]> = {}
  const permissions: MacosPermissions = config.permissions ?? {}

  if (config.sandbox && distribution !== 'developer-id') {
    entitlements['com.apple.security.app-sandbox'] = true
    if (permissions.network !== false) entitlements['com.apple.security.network.client'] = true
    if (config.agent) entitlements['com.apple.security.network.server'] = true
    if (permissions.downloads) entitlements[permissions.downloads === 'read-only' ? 'com.apple.security.files.downloads.read-only' : 'com.apple.security.files.downloads.read-write'] = true
    if (permissions.printing) entitlements['com.apple.security.print'] = true
  }

  if (permissions.camera) entitlements['com.apple.security.device.camera'] = true
  if (permissions.microphone) entitlements['com.apple.security.device.audio-input'] = true
  if (permissions.location) entitlements['com.apple.security.personal-information.location'] = true
  // The host runs the screens in JavaScriptCore, which the hardened runtime
  // leaves interpreting every line, about three times slower, without this.
  entitlements['com.apple.security.cs.allow-jit'] = true

  if (config.agent) {
    entitlements['com.apple.security.cs.allow-unsigned-executable-memory'] = true
    entitlements['com.apple.security.cs.disable-library-validation'] = true
  }

  if (distribution === 'app-store') {
    if (!config.teamId) throw new Error('macos.teamId is required to sign for the Mac App Store')

    entitlements['com.apple.application-identifier'] = `${config.teamId}.${config.bundleId}`
    entitlements['com.apple.developer.team-identifier'] = config.teamId
    entitlements['keychain-access-groups'] = [`${config.teamId}.${config.bundleId}`]
  }

  Object.assign(entitlements, config.entitlements)
  return renderEntitlementsPlist(entitlements)
}

/**
 * The entitlements of the AppKit host when an agent launches it from inside
 * the bundle. A sandboxed parent's child may hold only the sandbox and
 * `inherit` (it then runs in the parent's sandbox, with the parent's
 * permissions); unsandboxed, it needs its own device entitlements, because
 * the host is the process whose web views use the camera and microphone.
 */
export function renderMacosHostEntitlements(config: ResolvedMacosDesktop, distribution?: MacosDistribution): string {
  if (config.sandbox && distribution !== 'developer-id') return renderEntitlementsPlist({ 'com.apple.security.app-sandbox': true, 'com.apple.security.inherit': true })

  const permissions: MacosPermissions = config.permissions ?? {}
  const entitlements: Record<string, boolean> = {}
  if (permissions.camera) entitlements['com.apple.security.device.camera'] = true
  if (permissions.microphone) entitlements['com.apple.security.device.audio-input'] = true
  if (permissions.location) entitlements['com.apple.security.personal-information.location'] = true
  entitlements['com.apple.security.cs.allow-jit'] = true
  return renderEntitlementsPlist(entitlements)
}

function renderEntitlementsPlist(entitlements: Record<string, boolean | string | string[]>): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
${plistValue(entitlements)}
</plist>
`
}

/** `PrivacyInfo.xcprivacy`: what the app collects and which required-reason APIs it uses. */
export function renderPrivacyManifest(config: Pick<ResolvedMacosDesktop, 'privacy'>): string {
  const privacy = config.privacy ?? {}
  const manifest = {
    NSPrivacyTracking: privacy.tracking === true,
    NSPrivacyTrackingDomains: privacy.trackingDomains ?? [],
    NSPrivacyCollectedDataTypes: (privacy.collectedDataTypes ?? []).map(item => ({
      NSPrivacyCollectedDataType: item.type,
      NSPrivacyCollectedDataTypeLinked: item.linked === true,
      NSPrivacyCollectedDataTypeTracking: item.tracking === true,
      NSPrivacyCollectedDataTypePurposes: item.purposes,
    })),
    NSPrivacyAccessedAPITypes: (privacy.accessedApiTypes ?? []).map(item => ({
      NSPrivacyAccessedAPIType: item.type,
      NSPrivacyAccessedAPITypeReasons: item.reasons,
    })),
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
${plistValue(manifest)}
</plist>
`
}

/** The icon sizes `iconutil` wants in an `.iconset`, from one 1024 pixel PNG. */
export const ICONSET_SIZES: ReadonlyArray<{ file: string, pixels: number }> = [16, 32, 128, 256, 512].flatMap(size => [
  { file: `icon_${size}x${size}.png`, pixels: size },
  { file: `icon_${size}x${size}@2x.png`, pixels: size * 2 },
])

/** Where the build writes a project's app, relative to the project root unless absolute. */
export function macosOutputDirectory(root: string, config: Pick<MacosDesktopConfig, 'output'>): string {
  return config.output ? resolve(root, config.output) : join(root, 'storage/framework/desktop/macos')
}
