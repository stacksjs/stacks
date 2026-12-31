import type {
  AndroidMobileConfig,
  IosMobileConfig,
  MobileCapabilities,
  MobileConfig,
  MobileOrientation,
  MobilePrivacyManifest,
  MobileSplashConfig,
} from '@stacksjs/types/mobile'

/**
 * Standard Apple privacy manifest for Craft mobile apps: declares no tracking
 * and the required-reason UserDefaults API (CA92.1) used for local settings.
 */
export const DEFAULT_IOS_PRIVACY_MANIFEST: MobilePrivacyManifest = {
  tracking: false,
  collectedDataTypes: [],
  accessedApiTypes: [
    {
      type: 'NSPrivacyAccessedAPICategoryUserDefaults',
      reasons: ['CA92.1'],
    },
  ],
}

export const MOBILE_DEFAULTS = {
  iosDeploymentTarget: '16.0',
  iosRemoteSiteDeploymentTarget: '17.0',
  androidMinSdk: 26,
  androidHealthServicesMinSdk: 30,
  androidTargetSdk: 35,
  orientations: ['portrait', 'portrait-upside-down', 'landscape-left', 'landscape-right'] as MobileOrientation[],
} as const

export interface MobileProjectInference {
  appName?: string
  slug?: string
  version?: string
  url?: string
  appIcon?: string
  splashLogo?: string
  nativeScreensDir?: string
}

export interface MobileResolveOptions {
  env?: Record<string, string | undefined>
  inferred?: MobileProjectInference
}

export interface ResolvedIosMobileConfig extends Omit<IosMobileConfig, 'appName' | 'bundleId'> {
  appName: string
  bundleId: string
}

export interface ResolvedAndroidMobileConfig extends Omit<AndroidMobileConfig, 'appName' | 'packageName'> {
  appName: string
  packageName: string
}

function normalizeUrlCandidate(rawUrl: string | undefined): string | undefined {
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

/** Derive a reverse-DNS bundle/package identifier from a hosted origin or package slug. */
export function deriveMobileReverseDnsId(
  url: string | undefined,
  slug: string | undefined,
  suffix = 'app',
): string | undefined {
  const cleanSuffix = (suffix || 'app').toLowerCase().replace(/[^a-z0-9]+/g, '') || 'app'
  const normalized = normalizeUrlCandidate(url)

  if (normalized) {
    try {
      const host = new URL(normalized).hostname.toLowerCase().replace(/^www\./, '')
      const isLocal = host === 'localhost'
        || host.endsWith('.localhost')
        || host.endsWith('.local')
        || /^\d+(?:\.\d+){3}$/.test(host)

      if (!isLocal && host.includes('.')) {
        const reversed = host.split('.').filter(Boolean).reverse()
        const safe = reversed.map(part => part.replace(/[^a-z0-9]/g, '')).filter(Boolean)
        if (safe.length >= 2) return `${safe.join('.')}.${cleanSuffix}`
      }
    }
    catch {}
  }

  const cleanSlug = (slug ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '')
  if (!cleanSlug) return undefined

  return `com.stacks.${cleanSlug}`
}

/** Derive an RFC 3986 custom URL scheme from an app name or slug (for example `BugHQ` -> `bughq`). */
export function deriveMobileUrlScheme(nameOrSlug: string | undefined): string | undefined {
  const compact = (nameOrSlug ?? '').trim().replace(/^@[^/]+\//, '').toLowerCase().replace(/[^a-z0-9]+/g, '')
  if (!compact || !/^[a-z]/.test(compact)) return undefined

  return compact
}

function mergeCapabilities(
  shared: MobileCapabilities | undefined,
  platform: MobileCapabilities | undefined,
): MobileCapabilities | undefined {
  if (!shared && !platform) return undefined

  return { ...(shared ?? {}), ...(platform ?? {}) }
}

function mergeNativeAssets(
  shared: Record<string, string> | undefined,
  platform: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!shared && !platform) return undefined

  const merged: Record<string, string> = {}

  for (const [key, value] of Object.entries(shared ?? {})) {
    if (value) merged[key] = value
  }

  for (const [key, value] of Object.entries(platform ?? {})) {
    if (!value) delete merged[key]
    else merged[key] = value
  }

  return Object.keys(merged).length > 0 ? merged : undefined
}

function inferRenderer(
  explicit: 'web' | 'native' | undefined,
  options: {
    nativeScreens?: Record<string, string>
    tabs?: Array<{ id: string, title: string, symbol?: string }>
    url?: string
    webAssets?: string
    remoteSiteSelection?: unknown
  },
): 'web' | 'native' | undefined {
  if (explicit !== undefined) return explicit
  if (options.webAssets || options.remoteSiteSelection) return undefined

  const screenKeys = Object.keys(options.nativeScreens ?? {})
  if (!screenKeys.length) return undefined
  if (!options.url) return 'native'
  if (options.tabs?.length) return 'native'

  return undefined
}

const SIX_DIGIT_HEX = /^#[0-9a-f]{6}$/i

function resolveSplashWithPreloadRoutes(
  splash: MobileSplashConfig | false | undefined,
  tabs: Array<{ id: string, title: string, symbol?: string }> | undefined,
  tintColor?: string,
  inferredSplashLogo?: string,
): MobileSplashConfig | false | undefined {
  if (splash === false) return false

  if (splash === undefined) {
    if (!inferredSplashLogo) return undefined

    return {
      logo: inferredSplashLogo,
      ...(tintColor && SIX_DIGIT_HEX.test(tintColor) ? { accent: tintColor } : {}),
    }
  }

  let resolved: MobileSplashConfig = splash
  if (resolved.logo === undefined && inferredSplashLogo)
    resolved = { ...resolved, logo: inferredSplashLogo }
  if (resolved.accent === undefined && tintColor && SIX_DIGIT_HEX.test(tintColor))
    resolved = { ...resolved, accent: tintColor }

  if (resolved.waitsForReady && resolved.preloadRoutes === undefined && tabs?.length) {
    const inferredRoutes = tabs
      .map(tab => tab.id)
      .filter(id => typeof id === 'string' && id.startsWith('/') && id !== '/')
    if (inferredRoutes.length > 0)
      return { ...resolved, preloadRoutes: [...new Set(inferredRoutes)] }
  }

  return resolved
}

function parsePositiveInt(value: string | number | undefined): number | undefined {
  if (typeof value === 'number') return Number.isInteger(value) && value > 0 ? value : undefined

  if (typeof value === 'string' && value.trim()) {
    const parsed = Number.parseInt(value.trim(), 10)
    return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
  }

  return undefined
}

/**
 * Resolve `config/mobile.ts` `ios` section by cascading shared top-level
 * `MobileConfig` properties and inferred project/env defaults under explicit
 * iOS overrides. Pure and browser-safe (no filesystem access).
 */
export function resolveIosMobileConfig(
  mobile: MobileConfig,
  options: MobileResolveOptions = {},
): ResolvedIosMobileConfig {
  const ios = mobile.ios ?? {}
  const env = options.env ?? {}
  const inferred = options.inferred
  const appName = ios.appName ?? mobile.appName ?? env.APP_NAME?.trim() ?? inferred?.appName ?? ''
  const slug = inferred?.slug || deriveMobileUrlScheme(appName)
  const usesOwnWebSource = Boolean(ios.webAssets || ios.remoteSiteSelection)
  const url = ios.url ?? (usesOwnWebSource ? undefined : (mobile.url ?? env.MOBILE_URL?.trim() ?? inferred?.url ?? normalizeUrlCandidate(env.APP_URL)))
  const bundleId = ios.bundleId
    ?? env.IOS_BUNDLE_ID?.trim()
    ?? mobile.bundleId
    ?? mobile.android?.packageName
    ?? deriveMobileReverseDnsId(url ?? mobile.url ?? env.APP_URL, slug, 'app')
    ?? ''
  const version = ios.version ?? env.IOS_APP_VERSION?.trim() ?? mobile.version ?? inferred?.version ?? '1.0.0'
  const sharedBuild = mobile.buildNumber !== undefined ? String(mobile.buildNumber) : undefined
  const buildNumber = ios.buildNumber
    ?? env.IOS_BUILD_NUMBER?.trim()
    ?? env.APPLE_BUILD_NUMBER?.trim()
    ?? env.GITHUB_RUN_NUMBER?.trim()
    ?? sharedBuild
    ?? '1'
  const teamId = ios.teamId ?? mobile.teamId ?? (env.APPLE_TEAM_ID?.trim() || undefined)
  const deploymentTarget = ios.deploymentTarget ?? (ios.remoteSiteSelection ? MOBILE_DEFAULTS.iosRemoteSiteDeploymentTarget : MOBILE_DEFAULTS.iosDeploymentTarget)
  const nativeScreens = ios.nativeScreens ?? mobile.nativeScreens
  const nativeScreensDir = ios.nativeScreensDir ?? mobile.nativeScreensDir ?? inferred?.nativeScreensDir
  const tabs = ios.tabs ?? mobile.tabs
  const renderer = inferRenderer(ios.renderer ?? mobile.renderer, {
    nativeScreens,
    tabs,
    url,
    webAssets: ios.webAssets,
    remoteSiteSelection: ios.remoteSiteSelection,
  })
  const appearance = ios.appearance ?? mobile.appearance ?? (ios.darkMode === undefined && mobile.darkMode === undefined ? 'system' : undefined)
  const backgroundColor = ios.backgroundColor ?? mobile.backgroundColor ?? mobile.android?.backgroundColor
  const backgroundColorDark = ios.backgroundColorDark ?? mobile.backgroundColorDark ?? mobile.android?.backgroundColorDark
  const darkMode = ios.darkMode ?? mobile.darkMode ?? (appearance === 'system' || backgroundColorDark !== undefined ? true : undefined)
  const tintColor = ios.tintColor ?? mobile.tintColor ?? mobile.android?.tintColor
  const fontFamily = ios.fontFamily ?? mobile.fontFamily
  const headingFontFamily = ios.headingFontFamily ?? mobile.headingFontFamily
  const nativeFonts = ios.nativeFonts ?? mobile.nativeFonts
  const nativeScreenConstraints = ios.nativeScreenConstraints ?? mobile.nativeScreenConstraints
  const nativeApp = ios.nativeApp ?? mobile.nativeApp
  const nativeMessages = ios.nativeMessages ?? mobile.nativeMessages
  const appIcon = ios.appIcon ?? mobile.appIcon ?? mobile.android?.appIcon ?? inferred?.appIcon
  const splash = resolveSplashWithPreloadRoutes(ios.splash !== undefined ? ios.splash : mobile.splash, tabs, tintColor, inferred?.splashLogo)
  const derivedScheme = deriveMobileUrlScheme(appName || slug)
  const urlSchemes = ios.urlSchemes ?? mobile.urlSchemes ?? (derivedScheme ? [derivedScheme] : undefined)
  const trustedOrigins = ios.trustedOrigins ?? mobile.trustedOrigins
  const capabilities = mergeCapabilities(mobile.capabilities, ios.capabilities)
  const backgroundRefresh = ios.backgroundRefresh ?? mobile.backgroundRefresh
  const orientations = ios.orientations ?? mobile.orientations ?? [...MOBILE_DEFAULTS.orientations]
  const privacy = ios.privacy ?? mobile.privacy ?? DEFAULT_IOS_PRIVACY_MANIFEST
  const nativeAssets = mergeNativeAssets(mobile.nativeAssets, ios.nativeAssets)
  const nativeGate = ios.nativeGate ?? mobile.nativeGate

  return {
    ...ios,
    appName,
    bundleId,
    version,
    buildNumber,
    deploymentTarget,
    ...(teamId !== undefined ? { teamId } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(renderer !== undefined ? { renderer } : {}),
    ...(nativeScreens !== undefined ? { nativeScreens } : {}),
    ...(nativeScreensDir !== undefined ? { nativeScreensDir } : {}),
    ...(nativeScreenConstraints !== undefined ? { nativeScreenConstraints } : {}),
    ...(nativeApp !== undefined ? { nativeApp } : {}),
    ...(nativeMessages !== undefined ? { nativeMessages } : {}),
    ...(nativeFonts !== undefined ? { nativeFonts } : {}),
    ...(tabs !== undefined ? { tabs } : {}),
    ...(appearance !== undefined ? { appearance } : {}),
    ...(darkMode !== undefined ? { darkMode } : {}),
    ...(backgroundColor !== undefined ? { backgroundColor } : {}),
    ...(backgroundColorDark !== undefined ? { backgroundColorDark } : {}),
    ...(tintColor !== undefined ? { tintColor } : {}),
    ...(fontFamily !== undefined ? { fontFamily } : {}),
    ...(headingFontFamily !== undefined ? { headingFontFamily } : {}),
    ...(appIcon !== undefined ? { appIcon } : {}),
    ...(splash !== undefined ? { splash } : {}),
    ...(urlSchemes !== undefined ? { urlSchemes } : {}),
    ...(trustedOrigins !== undefined ? { trustedOrigins } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(backgroundRefresh !== undefined ? { backgroundRefresh } : {}),
    orientations,
    privacy,
    ...(nativeAssets !== undefined ? { nativeAssets } : {}),
    ...(nativeGate !== undefined ? { nativeGate } : {}),
  }
}

/**
 * Resolve `config/mobile.ts` `android` section by cascading shared top-level
 * `MobileConfig` properties and inferred project/env defaults under explicit
 * Android overrides. Pure and browser-safe (no filesystem access).
 */
export function resolveAndroidMobileConfig(
  mobile: MobileConfig,
  options: MobileResolveOptions = {},
): ResolvedAndroidMobileConfig {
  const android = mobile.android ?? {}
  const env = options.env ?? {}
  const inferred = options.inferred
  const appName = android.appName ?? mobile.appName ?? env.APP_NAME?.trim() ?? inferred?.appName ?? ''
  const slug = inferred?.slug || deriveMobileUrlScheme(appName)
  const usesOwnWebSource = Boolean(android.webAssets)
  const url = android.url ?? (usesOwnWebSource ? undefined : (mobile.url ?? env.MOBILE_URL?.trim() ?? inferred?.url ?? normalizeUrlCandidate(env.APP_URL)))
  const packageName = android.packageName
    ?? env.ANDROID_PACKAGE_NAME?.trim()
    ?? mobile.bundleId
    ?? mobile.ios?.bundleId
    ?? deriveMobileReverseDnsId(url ?? mobile.url ?? env.APP_URL, slug, 'app')
    ?? ''
  const version = android.version ?? env.ANDROID_APP_VERSION?.trim() ?? mobile.version ?? inferred?.version ?? '1.0.0'
  const versionCode = android.versionCode
    ?? parsePositiveInt(env.ANDROID_VERSION_CODE)
    ?? parsePositiveInt(env.GITHUB_RUN_NUMBER)
    ?? parsePositiveInt(mobile.buildNumber)
    ?? parsePositiveInt(mobile.ios?.buildNumber)
    ?? 1
  const capabilities = mergeCapabilities(mobile.capabilities, android.capabilities)
  const minSdk = android.minSdk ?? (capabilities?.healthServices ? MOBILE_DEFAULTS.androidHealthServicesMinSdk : MOBILE_DEFAULTS.androidMinSdk)
  const targetSdk = android.targetSdk ?? MOBILE_DEFAULTS.androidTargetSdk
  const nativeScreens = android.nativeScreens ?? mobile.nativeScreens
  const nativeScreensDir = android.nativeScreensDir ?? mobile.nativeScreensDir ?? inferred?.nativeScreensDir
  const tabs = android.tabs ?? mobile.tabs
  const renderer = inferRenderer(android.renderer ?? mobile.renderer, {
    nativeScreens,
    tabs,
    url,
    webAssets: android.webAssets,
  })
  const appearance = android.appearance ?? mobile.appearance ?? (android.darkMode === undefined && mobile.darkMode === undefined ? 'system' : undefined)
  const backgroundColor = android.backgroundColor ?? mobile.backgroundColor ?? mobile.ios?.backgroundColor
  const backgroundColorDark = android.backgroundColorDark ?? mobile.backgroundColorDark ?? mobile.ios?.backgroundColorDark
  const darkMode = android.darkMode ?? mobile.darkMode ?? (appearance === 'system' || backgroundColorDark !== undefined ? true : undefined)
  const tintColor = android.tintColor ?? mobile.tintColor ?? mobile.ios?.tintColor
  const fontFamily = android.fontFamily ?? mobile.fontFamily
  const headingFontFamily = android.headingFontFamily ?? mobile.headingFontFamily
  const nativeFonts = android.nativeFonts ?? mobile.nativeFonts
  const nativeScreenConstraints = android.nativeScreenConstraints ?? mobile.nativeScreenConstraints
  const nativeApp = android.nativeApp ?? mobile.nativeApp
  const nativeMessages = android.nativeMessages ?? mobile.nativeMessages
  const appIcon = android.appIcon ?? mobile.appIcon ?? mobile.ios?.appIcon ?? inferred?.appIcon
  const splash = resolveSplashWithPreloadRoutes(android.splash !== undefined ? android.splash : mobile.splash, tabs, tintColor, inferred?.splashLogo)
  const notificationColor = android.notificationColor ?? (tintColor && SIX_DIGIT_HEX.test(tintColor) ? tintColor : undefined)
  const backgroundRefresh = android.backgroundRefresh ?? (mobile.backgroundRefresh
    ? {
        enabled: mobile.backgroundRefresh.enabled,
        ...(mobile.backgroundRefresh.minimumIntervalMinutes !== undefined
          ? { minimumIntervalMinutes: mobile.backgroundRefresh.minimumIntervalMinutes }
          : {}),
      }
    : undefined)
  const derivedScheme = deriveMobileUrlScheme(appName || slug)
  const urlSchemes = android.urlSchemes ?? mobile.urlSchemes ?? (derivedScheme ? [derivedScheme] : undefined)
  const trustedOrigins = android.trustedOrigins ?? mobile.trustedOrigins
  const nativeAssets = mergeNativeAssets(mobile.nativeAssets, android.nativeAssets)
  const nativeGate = android.nativeGate ?? mobile.nativeGate

  return {
    ...android,
    appName,
    packageName,
    version,
    versionCode,
    minSdk,
    targetSdk,
    ...(url !== undefined ? { url } : {}),
    ...(renderer !== undefined ? { renderer } : {}),
    ...(nativeScreens !== undefined ? { nativeScreens } : {}),
    ...(nativeScreensDir !== undefined ? { nativeScreensDir } : {}),
    ...(nativeScreenConstraints !== undefined ? { nativeScreenConstraints } : {}),
    ...(nativeApp !== undefined ? { nativeApp } : {}),
    ...(nativeMessages !== undefined ? { nativeMessages } : {}),
    ...(nativeFonts !== undefined ? { nativeFonts } : {}),
    ...(tabs !== undefined ? { tabs } : {}),
    ...(appearance !== undefined ? { appearance } : {}),
    ...(darkMode !== undefined ? { darkMode } : {}),
    ...(backgroundColor !== undefined ? { backgroundColor } : {}),
    ...(backgroundColorDark !== undefined ? { backgroundColorDark } : {}),
    ...(tintColor !== undefined ? { tintColor } : {}),
    ...(fontFamily !== undefined ? { fontFamily } : {}),
    ...(headingFontFamily !== undefined ? { headingFontFamily } : {}),
    ...(appIcon !== undefined ? { appIcon } : {}),
    ...(splash !== undefined ? { splash } : {}),
    ...(notificationColor !== undefined ? { notificationColor } : {}),
    ...(backgroundRefresh !== undefined ? { backgroundRefresh } : {}),
    ...(urlSchemes !== undefined ? { urlSchemes } : {}),
    ...(trustedOrigins !== undefined ? { trustedOrigins } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(nativeAssets !== undefined ? { nativeAssets } : {}),
    ...(nativeGate !== undefined ? { nativeGate } : {}),
  }
}
