import type { DesktopConfig, DesktopUpdatesConfig, MacosDesktopConfig, MobilePrivacyManifest, WebviewDesktopConfig } from '@stacksjs/types'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

/**
 * Conventional icon paths searched in priority order when `config/desktop.ts`
 * omits `icon`. Matches the canonical app icon conventions used by HQ apps.
 */
export const CONVENTIONAL_DESKTOP_ICON_PATHS: readonly string[] = [
  'resources/desktop/icon.png',
  'resources/desktop/icon.icns',
  'app/Desktop/AppIcon.icns',
  'resources/assets/images/app-icon.png',
  'resources/app-icons/icon.png',
  'public/assets/images/app/app-icon.png',
  'public/icon.png',
]

/** Default macOS traffic-light inset [x, y] in points for transparent titlebars. */
export const MACOS_TRANSPARENT_TRAFFIC_LIGHTS: [number, number] = [18, 18]

/** Conventional macOS resource entries probed under `resources/desktop/`. */
export const CONVENTIONAL_MACOS_ASSETS: Readonly<Record<string, string>> = {
  'sidebar': 'resources/desktop/sidebar',
  'launch-lockup.png': 'resources/desktop/launch-lockup.png',
  'Assets.car': 'resources/desktop/Assets.car',
}

/**
 * Standard Apple privacy manifest declaring no tracking and the UserDefaults
 * required-reason API (CA92.1) that Craft's native macOS host uses for local
 * preferences and window state.
 */
export const DEFAULT_APPLE_PRIVACY_MANIFEST: MobilePrivacyManifest = {
  tracking: false,
  collectedDataTypes: [],
  accessedApiTypes: [
    {
      type: 'NSPrivacyAccessedAPICategoryUserDefaults',
      reasons: ['CA92.1'],
    },
  ],
}

export interface InferredDesktopProjectDefaults {
  root?: string
  appName?: string
  slug?: string
  bundleId?: string
  webviewAppId?: string
  teamId?: string
  version?: string
  macosVersion?: string
  buildNumber?: string
  url?: string
  description?: string
  homepage?: string
  icon?: string
  urlScheme?: string
  nativeScreensDir?: string
  nativeScreens?: string[]
  macosAgentEntry?: string
  webviewAgentEntry?: string
  macosAssets?: Record<string, string>
  updatePublicKey?: string
  updateFeedUrl?: string
  updateChannel?: string
}

export interface DesktopResolveContext {
  shared?: Omit<DesktopConfig, 'macos' | 'webview' | 'launcher'>
  inferred?: InferredDesktopProjectDefaults
}

/** Extract the shared top-level fields of a `DesktopConfig` without target sections. */
export function extractSharedDesktopConfig(config: DesktopConfig): Omit<DesktopConfig, 'macos' | 'webview' | 'launcher'> {
  return {
    ...(config.appName !== undefined ? { appName: config.appName } : {}),
    ...(config.bundleId !== undefined ? { bundleId: config.bundleId } : {}),
    ...(config.teamId !== undefined ? { teamId: config.teamId } : {}),
    ...(config.category !== undefined ? { category: config.category } : {}),
    ...(config.version !== undefined ? { version: config.version } : {}),
    ...(config.url !== undefined ? { url: config.url } : {}),
    ...(config.icon !== undefined ? { icon: config.icon } : {}),
    ...(config.urlSchemes !== undefined ? { urlSchemes: config.urlSchemes } : {}),
    ...(config.updates !== undefined ? { updates: config.updates } : {}),
    ...(config.privacy !== undefined ? { privacy: config.privacy } : {}),
  }
}

/** Convert a package or app name into a lowercase slug suitable for schemes and bundle IDs. */
export function deriveAppSlug(rawName: string | undefined): string {
  const cleaned = (rawName ?? '').trim().replace(/^@[^/]+\//, '')
  return cleaned.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

/** Convert a lowercase package slug into a readable display name (preserving already mixed-case names). */
export function deriveDisplayName(rawName: string | undefined): string | undefined {
  const cleaned = (rawName ?? '').trim().replace(/^@[^/]+\//, '')
  if (!cleaned) return undefined
  if (/[A-Z]/.test(cleaned) && !/[-_]/.test(cleaned)) return cleaned

  return cleaned.replace(/[-_]+/g, ' ').replace(/(^|\s)\w/g, char => char.toUpperCase())
}

/** Normalize a raw URL or bare hostname into an origin string, or undefined when invalid. */
export function normalizeDesktopUrl(rawUrl: string | undefined): string | undefined {
  const trimmed = rawUrl?.trim()
  if (!trimmed) return undefined

  try {
    const parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined

    return parsed.toString().replace(/\/+$/, '')
  }
  catch {
    return undefined
  }
}

/**
 * Derive a reverse-DNS bundle or application identifier from a hosted URL
 * (for example `https://bughq.org` -> `org.bughq.app`), falling back to
 * `com.stacks.<slug>` when only a local/package slug is available.
 */
export function deriveReverseDnsId(
  url: string | undefined,
  slug: string | undefined,
  suffix = 'app',
): string | undefined {
  const cleanSuffix = (suffix || 'app').toLowerCase().replace(/[^a-z0-9-]+/g, '') || 'app'
  const normalized = normalizeDesktopUrl(url)

  if (normalized) {
    try {
      const host = new URL(normalized).hostname.toLowerCase().replace(/^www\./, '')
      const isLocal = host === 'localhost'
        || host.endsWith('.localhost')
        || host.endsWith('.local')
        || /^\d+(?:\.\d+){3}$/.test(host)

      if (!isLocal && host.includes('.')) {
        const reversed = host.split('.').filter(Boolean).reverse()

        if (reversed.length >= 2) {
          const safe = reversed.map(part => part.replace(/[^a-z0-9-]/g, '')).filter(Boolean)
          if (safe.length >= 2) return `${safe.join('.')}.${cleanSuffix}`
        }
      }
    }
    catch {}
  }

  const cleanSlug = (slug ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '')
  if (!cleanSlug) return undefined

  return cleanSuffix === 'app' ? `com.stacks.${cleanSlug}` : `com.stacks.${cleanSlug}.${cleanSuffix}`
}

/** Derive a valid RFC 3986 custom URL scheme from an app name or slug (for example `BugHQ` -> `bughq`). */
export function deriveUrlScheme(nameOrSlug: string | undefined): string | undefined {
  const compact = (nameOrSlug ?? '').trim().replace(/^@[^/]+\//, '').toLowerCase().replace(/[^a-z0-9]+/g, '')
  if (!compact || !/^[a-z]/.test(compact)) return undefined

  return compact
}

/** Probe conventional icon locations relative to a project root. */
export function probeConventionalIcon(root: string, candidates: readonly string[] = CONVENTIONAL_DESKTOP_ICON_PATHS): string | undefined {
  for (const rel of candidates) {
    const abs = join(root, rel)
    if (existsSync(abs) && statSync(abs).isFile()) return rel
  }

  return undefined
}

function listStxScreenNames(dir: string): string[] {
  if (!existsSync(dir)) return []

  try {
    return readdirSync(dir)
      .filter(entry => entry.endsWith('.stx') && statSync(join(dir, entry)).isFile())
      .map(entry => entry.slice(0, -4))
      .sort((a, b) => (a === 'Main' ? -1 : b === 'Main' ? 1 : a.localeCompare(b)))
  }
  catch {
    return []
  }
}

/**
 * Prefer `resources/native/desktop` when it exists with `.stx` screens (or when
 * `resources/native` has no direct `.stx` screens), else `resources/native`.
 */
export function probeDesktopScreensDir(root: string): string {
  const desktopDir = 'resources/native/desktop'
  const fallbackDir = 'resources/native'
  const desktopScreens = listStxScreenNames(join(root, desktopDir))
  if (desktopScreens.length > 0) return desktopDir

  const fallbackScreens = listStxScreenNames(join(root, fallbackDir))
  if (fallbackScreens.length > 0) return fallbackDir
  if (existsSync(join(root, desktopDir))) return desktopDir

  return fallbackDir
}

/** Discover `.stx` screen names inside `screensDir` relative to `root`, placing `Main` first. */
export function discoverDesktopNativeScreens(root: string, screensDir: string): string[] {
  return listStxScreenNames(join(root, screensDir))
}

/** Probe for a conventional native agent entry file (such as `app/Desktop/NativeAgent.ts`). */
export function probeConventionalAgentEntry(
  root: string,
  candidates: readonly string[] = ['app/Desktop/NativeAgent.ts', 'app/Desktop/Agent.ts'],
): string | undefined {
  for (const rel of candidates) {
    const abs = join(root, rel)
    if (existsSync(abs) && statSync(abs).isFile()) return rel
  }

  return undefined
}

/** Probe conventional macOS resource files and directories under a project root. */
export function probeConventionalMacosAssets(
  root: string,
  candidates: Readonly<Record<string, string>> = CONVENTIONAL_MACOS_ASSETS,
): Record<string, string> | undefined {
  const found: Record<string, string> = {}

  for (const [name, rel] of Object.entries(candidates)) {
    const abs = join(root, rel)
    if (existsSync(abs)) found[name] = rel
  }

  return Object.keys(found).length > 0 ? found : undefined
}

/** Infer `updates.feedUrl` (and optional env-driven `updates`) from a hosted origin and environment. */
export function resolveUpdatesWithFeedUrl(
  updates: DesktopUpdatesConfig | undefined,
  fallbackUrl: string | undefined,
  inferred?: Pick<InferredDesktopProjectDefaults, 'updatePublicKey' | 'updateFeedUrl' | 'updateChannel'>,
): (DesktopUpdatesConfig & { feedUrl: string }) | undefined {
  const effective: DesktopUpdatesConfig | undefined = updates
    ?? (inferred?.updatePublicKey
      ? {
          publicKeys: { primary: inferred.updatePublicKey },
          ...(inferred.updateChannel ? { channel: inferred.updateChannel } : { channel: 'stable' }),
          ...(inferred.updateFeedUrl ? { feedUrl: inferred.updateFeedUrl } : {}),
        }
      : undefined)

  if (!effective) return undefined

  const channel = effective.channel ?? inferred?.updateChannel
  if (effective.feedUrl !== undefined) {
    return {
      ...effective,
      ...(channel !== undefined ? { channel } : {}),
      feedUrl: effective.feedUrl,
    }
  }

  const envFeedUrl = normalizeDesktopUrl(inferred?.updateFeedUrl)
  if (envFeedUrl) {
    return {
      ...effective,
      ...(channel !== undefined ? { channel } : {}),
      feedUrl: envFeedUrl,
    }
  }

  const normalized = normalizeDesktopUrl(fallbackUrl)
  if (!normalized) return { ...effective, ...(channel !== undefined ? { channel } : {}), feedUrl: '' }

  try {
    return {
      ...effective,
      ...(channel !== undefined ? { channel } : {}),
      feedUrl: `${new URL(normalized).origin}/api/updates`,
    }
  }
  catch {
    return { ...effective, ...(channel !== undefined ? { channel } : {}), feedUrl: '' }
  }
}

/**
 * Inspect a project root's `package.json`, environment variables, and
 * conventional files to build inferred defaults for `config/desktop.ts`.
 */
export function inferDesktopProjectDefaults(
  root: string,
  env: Record<string, string | undefined> = process.env,
): InferredDesktopProjectDefaults {
  let pkg: { name?: string, version?: string, description?: string, homepage?: string } = {}
  const pkgPath = join(root, 'package.json')

  if (existsSync(pkgPath)) {
    try {
      pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as typeof pkg
    }
    catch {}
  }

  const slug = deriveAppSlug(pkg.name)
  const appName = env.APP_NAME?.trim() || deriveDisplayName(pkg.name)
  const rawUrl = env.APP_URL?.trim() || pkg.homepage?.trim()
  const url = normalizeDesktopUrl(rawUrl)
  const bundleId = deriveReverseDnsId(url, slug, 'app')
  const webviewAppId = deriveReverseDnsId(url, slug, 'desktop') ?? bundleId
  const teamId = env.APPLE_TEAM_ID?.trim() || undefined
  const version = env.MACOS_APP_VERSION?.trim() || env.DESKTOP_APP_VERSION?.trim() || pkg.version?.trim() || undefined
  const macosVersion = version ? version.replace(/[-+].*$/, '') : undefined
  const buildNumber = env.APPLE_BUILD_NUMBER?.trim()
    || env.DESKTOP_BUILD_NUMBER?.trim()
    || env.GITHUB_RUN_NUMBER?.trim()
    || undefined
  const icon = probeConventionalIcon(root)
  const nativeScreensDir = probeDesktopScreensDir(root)
  const nativeScreens = discoverDesktopNativeScreens(root, nativeScreensDir)
  const macosAgentEntry = probeConventionalAgentEntry(root, ['app/Desktop/NativeAgent.ts', 'app/Desktop/Agent.ts'])
  const webviewAgentEntry = probeConventionalAgentEntry(root, ['app/Desktop/Agent.ts', 'app/Desktop/NativeAgent.ts'])
  const macosAssets = probeConventionalMacosAssets(root)
  const urlScheme = deriveUrlScheme(appName ?? slug)
  const updatePublicKey = env.DESKTOP_UPDATE_PUBLIC_KEY?.trim() || undefined
  const updateFeedUrl = env.DESKTOP_UPDATE_FEED_URL?.trim() || undefined
  const updateChannel = env.DESKTOP_UPDATE_CHANNEL?.trim() || undefined

  return {
    root,
    ...(appName ? { appName } : {}),
    ...(slug ? { slug } : {}),
    ...(bundleId ? { bundleId } : {}),
    ...(webviewAppId ? { webviewAppId } : {}),
    ...(teamId ? { teamId } : {}),
    ...(version ? { version } : {}),
    ...(macosVersion ? { macosVersion } : {}),
    ...(buildNumber ? { buildNumber } : {}),
    ...(url ? { url } : {}),
    ...(pkg.description?.trim() ? { description: pkg.description.trim() } : {}),
    ...(url ? { homepage: url } : {}),
    ...(icon ? { icon } : {}),
    ...(urlScheme ? { urlScheme } : {}),
    nativeScreensDir,
    ...(nativeScreens.length ? { nativeScreens } : {}),
    ...(macosAgentEntry ? { macosAgentEntry } : {}),
    ...(webviewAgentEntry ? { webviewAgentEntry } : {}),
    ...(macosAssets ? { macosAssets } : {}),
    ...(updatePublicKey ? { updatePublicKey } : {}),
    ...(updateFeedUrl ? { updateFeedUrl } : {}),
    ...(updateChannel ? { updateChannel } : {}),
  }
}

/** Merge shared top-level `DesktopConfig` fields and inferred project defaults under `macos` overrides. */
export function mergeSharedMacosDesktopConfig(
  macos: MacosDesktopConfig,
  context?: DesktopResolveContext,
): MacosDesktopConfig {
  if (!context?.shared && !context?.inferred) return macos

  const shared = context.shared
  const inferred = context.inferred
  const appName = macos.appName ?? shared?.appName ?? inferred?.appName
  const url = macos.url ?? shared?.url ?? (macos.agent || macos.standalone ? undefined : inferred?.url)
  const bundleId = macos.bundleId ?? shared?.bundleId ?? deriveReverseDnsId(url ?? shared?.url, inferred?.slug, 'app') ?? inferred?.bundleId
  const teamId = macos.teamId ?? shared?.teamId ?? inferred?.teamId
  const category = macos.category ?? shared?.category
  const version = macos.version ?? shared?.version ?? inferred?.macosVersion ?? inferred?.version
  const buildNumber = macos.buildNumber ?? inferred?.buildNumber
  const icon = macos.icon ?? shared?.icon ?? inferred?.icon
  const nativeScreensDir = macos.nativeScreensDir ?? inferred?.nativeScreensDir
  const discoveredScreens = macos.nativeScreens === undefined && inferred?.root && nativeScreensDir
    ? discoverDesktopNativeScreens(inferred.root, nativeScreensDir)
    : undefined
  const nativeScreens = macos.nativeScreens ?? (discoveredScreens?.length ? discoveredScreens : inferred?.nativeScreens)
  const rawUpdates = macos.updates ?? shared?.updates
  const updates = resolveUpdatesWithFeedUrl(rawUpdates, url ?? shared?.url ?? inferred?.url, inferred)
  const inferredUrlScheme = inferred ? (deriveUrlScheme(appName) ?? inferred.urlScheme) : undefined
  const urlSchemes = macos.urlSchemes ?? shared?.urlSchemes ?? (inferredUrlScheme ? [inferredUrlScheme] : undefined)
  const privacy = macos.privacy ?? shared?.privacy ?? (inferred ? DEFAULT_APPLE_PRIVACY_MANIFEST : undefined)
  const agent = macos.agent === true && inferred?.macosAgentEntry
    ? { entry: inferred.macosAgentEntry }
    : macos.agent
  const effectiveTitlebarStyle = macos.window?.titlebarStyle ?? (inferred ? 'transparent' : undefined)
  const window = macos.window || effectiveTitlebarStyle
    ? {
        ...(macos.window ?? {}),
        ...(effectiveTitlebarStyle !== undefined ? { titlebarStyle: effectiveTitlebarStyle } : {}),
        ...(effectiveTitlebarStyle === 'transparent' && macos.window?.trafficLights === undefined
          ? { trafficLights: [...MACOS_TRANSPARENT_TRAFFIC_LIGHTS] as [number, number] }
          : {}),
      }
    : undefined
  const agentResourceNames = new Set(Object.keys(typeof agent === 'object' && agent ? (agent.resources ?? {}) : {}))
  const inferredAssets = inferred?.macosAssets
    ? Object.fromEntries(Object.entries(inferred.macosAssets).filter(([name]) => !agentResourceNames.has(name)))
    : undefined
  const assets = inferredAssets || macos.assets
    ? { ...(inferredAssets ?? {}), ...(macos.assets ?? {}) }
    : undefined
  const hasAssetsCar = Boolean(assets && 'Assets.car' in assets)
  const infoPlist = hasAssetsCar && macos.infoPlist?.CFBundleIconName === undefined
    ? { CFBundleIconName: 'AppIcon', ...(macos.infoPlist ?? {}) }
    : macos.infoPlist

  return {
    ...macos,
    ...(appName !== undefined ? { appName } : {}),
    ...(bundleId !== undefined ? { bundleId } : {}),
    ...(teamId !== undefined ? { teamId } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(buildNumber !== undefined ? { buildNumber } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(icon !== undefined ? { icon } : {}),
    ...(nativeScreensDir !== undefined ? { nativeScreensDir } : {}),
    ...(nativeScreens !== undefined ? { nativeScreens } : {}),
    ...(updates !== undefined ? { updates } : {}),
    ...(urlSchemes !== undefined ? { urlSchemes } : {}),
    ...(privacy !== undefined ? { privacy } : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...(window !== undefined ? { window } : {}),
    ...(assets !== undefined && Object.keys(assets).length > 0 ? { assets } : {}),
    ...(infoPlist !== undefined ? { infoPlist } : {}),
  }
}

/** Merge shared top-level `DesktopConfig` fields and inferred project defaults under `webview` overrides. */
export function mergeSharedWebviewDesktopConfig(
  webview: WebviewDesktopConfig,
  context?: DesktopResolveContext,
): WebviewDesktopConfig {
  if (!context?.shared && !context?.inferred) return webview

  const shared = context.shared
  const inferred = context.inferred
  const appName = webview.appName ?? shared?.appName ?? inferred?.appName
  const homepage = webview.homepage ?? shared?.url ?? inferred?.homepage
  const appId = webview.appId ?? shared?.bundleId ?? deriveReverseDnsId(homepage, inferred?.slug, 'desktop') ?? inferred?.webviewAppId
  const version = webview.version ?? shared?.version ?? inferred?.version
  const buildNumber = webview.buildNumber ?? inferred?.buildNumber
  const description = webview.description ?? inferred?.description
  const icon = webview.icon ?? shared?.icon ?? inferred?.icon
  const rawUpdates = webview.updates ?? shared?.updates
  const updates = resolveUpdatesWithFeedUrl(rawUpdates, homepage ?? shared?.url ?? inferred?.url, inferred)
  const inferredUrlScheme = inferred ? (deriveUrlScheme(appName) ?? inferred.urlScheme) : undefined
  const urlSchemes = webview.urlSchemes ?? shared?.urlSchemes ?? (inferredUrlScheme ? [inferredUrlScheme] : undefined)
  const teamId = webview.appStore?.teamId ?? shared?.teamId ?? inferred?.teamId
  const appStore = webview.appStore || teamId
    ? { ...(webview.appStore ?? {}), ...(teamId && !webview.appStore?.teamId ? { teamId } : {}) }
    : undefined
  const agent = webview.agent || inferred?.webviewAgentEntry
    ? {
        ...(inferred?.webviewAgentEntry && webview.agent?.entry === undefined ? { entry: inferred.webviewAgentEntry } : {}),
        ...(webview.agent ?? {}),
      }
    : undefined
  const macosTarget = webview.macos || shared?.category
    ? {
        ...(appId && webview.macos?.bundleId === undefined ? { bundleId: appId } : {}),
        ...(shared?.category && webview.macos?.category === undefined ? { category: shared.category } : {}),
        ...(webview.macos ?? {}),
      }
    : undefined

  return {
    ...webview,
    ...(appName !== undefined ? { appName } : {}),
    ...(appId !== undefined ? { appId } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(buildNumber !== undefined ? { buildNumber } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(homepage !== undefined ? { homepage } : {}),
    ...(icon !== undefined ? { icon } : {}),
    ...(updates !== undefined ? { updates } : {}),
    ...(urlSchemes !== undefined ? { urlSchemes } : {}),
    ...(appStore ? { appStore } : {}),
    ...(agent ? { agent } : {}),
    ...(macosTarget ? { macos: macosTarget } : {}),
  }
}
