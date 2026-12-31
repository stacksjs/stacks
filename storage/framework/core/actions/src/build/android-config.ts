import { assertCraftSupportsNativeSensors, nativeSensorCapabilityKeys } from './native-sensors'
import type { AndroidMobileConfig, MobileCapabilities } from '@stacksjs/types'
import { NATIVE_APP_ROUTE, normalizeMobileUrl, toCraftCrashReporting } from './ios-config'
import { validateNativeAssets } from './native-assets'
import { nativeScreenRoutes } from './native-screens'

export interface CraftAndroidConfig {
  [key: string]: unknown
  nativeFonts?: AndroidMobileConfig['nativeFonts']
  appName: string
  mapProvider?: AndroidMobileConfig['mapProvider']
  nativeGate?: AndroidMobileConfig['nativeGate']
  packageName: string
  version?: string
  versionCode?: number
  minSdk?: number
  targetSdk?: number
  darkMode?: boolean
  appearance?: AndroidMobileConfig['appearance']
  backgroundColor?: string
  tintColor?: string
  backgroundColorDark?: string
  fontFamily?: string
  headingFontFamily?: string
  devServerURL?: string
  trustedOrigins?: string[]
  urlSchemes?: string[]
  appLinks?: AndroidMobileConfig['appLinks']
  appIconPath?: string
  /** A res-shaped directory of `splash_icon.png` / `splash_logo.png` (Craft 0.0.443 and later). */
  splashResources?: string
  notificationIconPath?: string
  notificationColor?: string
  googleServicesFile?: string
  mapsApiKey?: string
  enableBluetooth?: boolean
  enableHeartRate?: boolean
  enableShakeGesture?: boolean
  enableHealthServices?: boolean
  enableWallet?: boolean
  enableHealthConnect?: boolean
  renderer?: AndroidMobileConfig['renderer']
  nativeScreens?: Record<string, string>
  nativeScreenConstraints?: AndroidMobileConfig['nativeScreenConstraints']
  /** The bundle route the app script runs under (stx's `__app`). */
  nativeApp?: string
  tabs?: AndroidMobileConfig['tabs']
  backgroundRefresh?: AndroidMobileConfig['backgroundRefresh']
  healthConnect?: AndroidMobileConfig['healthConnect']
  privacyPolicyURL?: string
}

/**
 * An app's `android.capabilities` names, and the Craft `enable…` flag each
 * sets. Closed, like ios-config.ts's map, and checked against the installed
 * Craft by tests/craft-capability-parity.test.ts.
 */
const CAPABILITY_KEYS = {
  speechRecognition: 'enableSpeechRecognition',
  audioRecording: 'enableAudioRecording',
  haptics: 'enableHaptics',
  share: 'enableShare',
  camera: 'enableCamera',
  biometric: 'enableBiometric',
  pushNotifications: 'enablePushNotifications',
  secureStorage: 'enableSecureStorage',
  geolocation: 'enableGeolocation',
  backgroundLocation: 'enableBackgroundLocation',
  keepAwake: 'enableKeepAwake',
  deepLinks: 'enableDeepLinks',
  healthConnect: 'enableHealthConnect',
  bluetooth: 'enableBluetooth',
  heartRate: 'enableHeartRate',
  localNetwork: 'enableLocalNetwork',
  localDatabase: 'enableLocalDatabase',
  localNotifications: 'enableLocalNotifications',
  shakeGesture: 'enableShakeGesture',
  healthServices: 'enableHealthServices',
  wallet: 'enableWallet',
  videoExport: 'enableVideoExport',
  // Libraries craft-native 0.0.577 includes only when asked (it included them
  // unconditionally before, so an older Craft needs no floor for these).
  inAppPurchase: 'enableInAppPurchase',
  fileDownload: 'enableFileDownload',
  qrScanner: 'enableQRScanner',
  machineLearning: 'enableMLKit',
  appReview: 'enableAppReview',
  maps: 'enableMaps',
  browser: 'enableBrowser',
  sounds: 'enableSounds',
  textToSpeech: 'enableTextToSpeech',
  cardScanner: 'enableCardScanner',
} as const

export { CAPABILITY_KEYS as ANDROID_CAPABILITY_KEYS }

/** The exact flag map generated for the selected published builder. */
export function androidCapabilityKeys(nativeSensorCapabilities?: readonly string[]): Partial<Record<keyof MobileCapabilities, `enable${string}`>> {
  return { ...CAPABILITY_KEYS, ...nativeSensorCapabilityKeys('android', nativeSensorCapabilities) }
}

/** Craft Android flags no `android.capabilities` name sets, each with why. */
export const ANDROID_UNMAPPED_CRAFT_FLAGS: Readonly<Record<`enable${string}`, string>> = {
  enableHealthConnectBackground: 'Craft sets it from healthConnect.background, which toCraftAndroidConfig forwards',
  enableHealthConnectHistory: 'Craft sets it from healthConnect.history, which toCraftAndroidConfig forwards',
}

/**
 * The first craft-native release whose Android template honours a feature
 * of `config/mobile.ts`'s android section, the Android sibling of
 * ios-config.ts's CRAFT_CAPABILITY_FLOORS. An older template copies the
 * keys into craft.config.json and has no Kotlin reading them: the build
 * succeeds and the app opens one bare screen, with no tabs, no Health
 * Connect reads and no background refresh.
 */
export const CRAFT_ANDROID_FLOORS = {
  /** The native chrome's accent: Back, bar buttons and the selected tab. */
  tintColor: '0.0.502',
  audioRecording: '0.0.324',
  /** The native app shell: tabs, paths to screens, the app script, synchronous stores. */
  nativeShell: '0.0.169',
  /** Verified HTTPS hosts and ordered website path exclusions. */
  appLinks: '0.0.201',
  bluetooth: '0.0.178',
  /** CraftHeartRate.kt: Bluetooth heart-rate straps, the same `craft.heartRate` as iOS. */
  heartRate: '0.0.247',
  /** Health Connect for native screens (workouts, sleep, heart rate, mindful, nutrition). */
  healthConnect: '0.0.169',
  /** WorkManager background refresh for the app script. */
  backgroundRefresh: '0.0.169',
  /** `bundleRelease` (an AAB for Google Play) and release signing from the environment. */
  appBundle: '0.0.169',
  /** CraftCrashReporter.kt: uncaught exceptions, ANRs, JavaScript errors, the outbox. */
  crashReporting: '0.0.179',
  /** A white notification glyph and tint for push, local and recording notifications. */
  notificationIcon: '0.0.241',
  /** The accelerometer's `shake` event. Tagged at 0.0.427, first published in 0.0.435. */
  shakeGesture: '0.0.435',
  /** `files.exportVideo` through Media3 Transformer (craft-native#595). */
  videoExport: '0.0.540',
  /** The camera card scanner. Tagged at 0.0.602, first published in 0.0.605. */
  cardScanner: '0.0.605',
} as const

export type AndroidCraftFeature = keyof typeof CRAFT_ANDROID_FLOORS

/** An explicit provider must be implemented by the resolved published builder. */
export function assertCraftSupportsAndroidMapProvider(config: AndroidMobileConfig, providers?: readonly string[]): void {
  if (config.mapProvider && !providers?.includes(config.mapProvider)) {
    throw new Error(`The resolved Craft Android builder does not advertise native map provider '${config.mapProvider}'. Upgrade craft-native to a published SDK supporting that provider before building this app.`)
  }
}

/** Which floored features this android config uses. */
export function androidCraftFeatures(config: AndroidMobileConfig, options: { appBundle?: boolean } = {}): AndroidCraftFeature[] {
  const features: AndroidCraftFeature[] = []
  if (config.renderer === 'native' && Object.keys(config.nativeScreens ?? {}).length) features.push('nativeShell')
  if (config.appLinks?.length && config.capabilities?.deepLinks) features.push('appLinks')
  if (config.capabilities?.bluetooth) features.push('bluetooth')
  if (config.capabilities?.heartRate) features.push('heartRate')
  if (config.capabilities?.audioRecording) features.push('audioRecording')
  if (config.capabilities?.shakeGesture) features.push('shakeGesture')
  if (config.capabilities?.videoExport) features.push('videoExport')
  if (config.capabilities?.cardScanner) features.push('cardScanner')
  if (config.capabilities?.healthConnect && config.renderer === 'native') features.push('healthConnect')
  if (config.backgroundRefresh?.enabled) features.push('backgroundRefresh')
  if (options.appBundle) features.push('appBundle')
  if (config.crashReporting?.key) features.push('crashReporting')
  if (config.notificationIcon || config.notificationColor) features.push('notificationIcon')
  if (config.tintColor !== undefined) features.push('tintColor')
  return features
}

/** Refuse to generate an app the resolved Craft would build without what config/mobile.ts asks for. */
export function assertCraftSupportsAndroid(config: AndroidMobileConfig, version: string, source: string, options: { appBundle?: boolean } = {}): void {
  const missing = androidCraftFeatures(config, options)
    .filter(feature => !Bun.semver.satisfies(version, `>=${CRAFT_ANDROID_FLOORS[feature]}`))
  if (!missing.length) return
  const needed = missing.map(feature => CRAFT_ANDROID_FLOORS[feature]).reduce((max, next) => (Bun.semver.order(next, max) > 0 ? next : max), '0.0.0')
  throw new Error(
    `The Craft Android builder is craft-native ${version} (${source}), which would build the app without `
    + `${missing.map(feature => `${feature} (needs >= ${CRAFT_ANDROID_FLOORS[feature]})`).join(', ')}. `
    + `Install craft-native >= ${needed}: look for an older copy nested under @stacksjs/mobile in bun.lock, `
    + 'or raise the app\'s own craft-native pin.',
  )
}

export function toCraftAndroidConfig(config: AndroidMobileConfig, nativeSensorCapabilities?: readonly string[]): CraftAndroidConfig {
  assertCraftSupportsNativeSensors('android', config.capabilities, nativeSensorCapabilities)
  const devServerURL = normalizeMobileUrl(config.url)
  const trustedOrigins = new Set(config.trustedOrigins ?? [])
  if (devServerURL) trustedOrigins.add(new URL(devServerURL).origin)
  const native = config.renderer === 'native'
  const craft: CraftAndroidConfig = {
    nativeFonts: config.nativeFonts,
    appName: config.appName ?? '',
    mapProvider: config.mapProvider,
    packageName: config.packageName ?? '',
    version: config.version,
    versionCode: config.versionCode,
    minSdk: config.minSdk,
    targetSdk: config.targetSdk,
    darkMode: config.darkMode,
    appearance: config.appearance,
    backgroundColor: config.backgroundColor,
    tintColor: config.tintColor,
    backgroundColorDark: config.backgroundColorDark,
    fontFamily: config.fontFamily,
    headingFontFamily: config.headingFontFamily,
    devServerURL,
    trustedOrigins: [...trustedOrigins],
    urlSchemes: config.urlSchemes,
    appLinks: config.appLinks,
    appIconPath: config.appIcon,
    notificationColor: config.notificationColor,
    googleServicesFile: config.googleServicesFile,
    mapsApiKey: config.mapsApiKey,
    renderer: config.renderer,
    nativeScreens: native ? nativeScreenRoutes(config) : undefined,
    nativeScreenConstraints: native ? config.nativeScreenConstraints : undefined,
    nativeApp: native && config.nativeApp ? NATIVE_APP_ROUTE : undefined,
    tabs: native ? config.tabs : undefined,
    backgroundRefresh: native ? config.backgroundRefresh : undefined,
    healthConnect: config.capabilities?.healthConnect ? config.healthConnect : undefined,
    privacyPolicyURL: config.privacyPolicyUrl,
    crashReporting: toCraftCrashReporting(config.crashReporting),
    nativeGate: config.nativeGate,
  }
  for (const [key, nativeKey] of Object.entries(androidCapabilityKeys(nativeSensorCapabilities))) {
    const enabled = config.capabilities?.[key as keyof MobileCapabilities]
    if (enabled !== undefined) craft[nativeKey] = enabled
  }
  if (config.capabilities?.backgroundLocation) craft.enableGeolocation = true
  // Unset options are left out, so Craft's defaults stand.
  for (const key of Object.keys(craft)) {
    if (craft[key] === undefined) delete craft[key]
  }
  return craft
}

export function validateAndroidMobileConfig(config: AndroidMobileConfig): void {
  if (config.mapProvider !== undefined && config.mapProvider !== 'google' && config.mapProvider !== 'maplibre')
    throw new Error(`android.mapProvider must be 'google' or 'maplibre', not ${String(config.mapProvider)}`)
  if (config.mapProvider && config.renderer !== 'native')
    throw new Error('android.mapProvider configures native map views: set android.renderer to \'native\'')
  if (config.nativeIcons && config.renderer !== 'native')
    throw new Error('android.nativeIcons configures native screen and chrome icons: set android.renderer to \'native\'')
  if (!config.appName?.trim()) throw new Error('config/mobile.ts must define android.appName')
  if (!/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/.test(config.packageName ?? '')) {
    throw new Error(`Invalid Android package name: ${config.packageName}`)
  }
  if (config.notificationColor !== undefined && !/^#[0-9a-f]{6}$/i.test(config.notificationColor))
    throw new Error(`android.notificationColor must be #RRGGBB, not ${String(config.notificationColor)}`)
  if (config.notificationIcon !== undefined && !/\.(png|xml)$/i.test(config.notificationIcon))
    throw new Error('android.notificationIcon must be an Android vector drawable (.xml) or a white-on-transparent .png')
  if (config.mapsApiKey !== undefined && (typeof config.mapsApiKey !== 'string' || !config.mapsApiKey.trim()))
    throw new Error('android.mapsApiKey must be a non-empty Google Maps Android SDK key')
  if (config.tintColor !== undefined && !/^#[0-9a-f]{6}$/i.test(config.tintColor))
    throw new Error('android.tintColor must be a #RRGGBB color')
  if (config.renderer !== undefined && config.renderer !== 'web' && config.renderer !== 'native')
    throw new Error(`android.renderer must be 'web' or 'native', not ${String(config.renderer)}`)
  if (config.renderer === 'native') {
    const screens = config.nativeScreens ?? {}
    if (!Object.keys(screens).length)
      throw new Error('android.renderer \'native\' draws every screen natively: list them in android.nativeScreens')
    if (config.webAssets)
      throw new Error('android.renderer \'native\' has no web view to show android.webAssets in: set android.url to the app\'s site instead')
    if (config.fallbackWebAssets)
      throw new Error('android.fallbackWebAssets is the web view\'s offline page; android.renderer \'native\' has no web view')
    if (!config.url && !Object.prototype.hasOwnProperty.call(screens, '/'))
      throw new Error('android.renderer \'native\' needs android.url or a \'/\' entry in android.nativeScreens as the initial screen')
  }
  else {
    if (config.url && config.webAssets) throw new Error('Choose either android.url or android.webAssets in config/mobile.ts, not both')
    if (!config.url && !config.webAssets) throw new Error('config/mobile.ts must define android.url or android.webAssets')
    if (config.fallbackWebAssets && !config.url) throw new Error('android.fallbackWebAssets requires android.url')
  }
  if (config.nativeApp && config.renderer !== 'native')
    throw new Error('android.nativeApp runs beside native screens: set android.renderer to \'native\'')
  for (const tab of config.tabs ?? []) {
    if (!tab.id?.startsWith('/')) throw new Error(`An android.tabs entry needs an id that is an app path, like /m (got ${String(tab.id)})`)
  }
  if (config.url) {
    const normalized = normalizeMobileUrl(config.url)
    const url = new URL(normalized!)
    const isLocal = ['localhost', '127.0.0.1', '10.0.2.2'].includes(url.hostname)
    if (url.protocol !== 'https:' && !isLocal) throw new Error('android.url must use HTTPS outside local development')
  }
  if (config.capabilities?.healthConnect && (config.minSdk ?? 26) < 26) {
    throw new Error('Android Health Connect requires android.minSdk 26 or newer')
  }
  // Craft raises minSdk to 30 itself when the app sets none, and refuses one below it.
  if (config.capabilities?.healthServices && config.minSdk !== undefined && config.minSdk < 30)
    throw new Error('Android Health Services requires android.minSdk 30 or newer (Android 11), or leave minSdk unset')
  if (config.healthConnect && !config.capabilities?.healthConnect)
    throw new Error('android.healthConnect lists Health Connect data, but android.capabilities.healthConnect is off')
  const minutes = config.backgroundRefresh?.minimumIntervalMinutes
  if (minutes !== undefined && (!Number.isFinite(minutes) || minutes < 15))
    throw new Error('android.backgroundRefresh.minimumIntervalMinutes is at least 15 (WorkManager\'s shortest period)')
  for (const scheme of config.urlSchemes ?? []) {
    if (!/^[a-z][a-z0-9+.-]*$/i.test(scheme)) throw new Error(`Invalid Android URL scheme: ${scheme}`)
  }
  if (config.nativeAssets && Object.keys(config.nativeAssets).length > 0) {
    if (config.renderer !== 'native' && !Object.keys(config.nativeScreens ?? {}).length)
      throw new Error('android.nativeAssets requires android.renderer \'native\' or android.nativeScreens; for web views use android.webAssets')
    const assetErrors = validateNativeAssets(config.nativeAssets, 'android.nativeAssets')
    if (assetErrors.length > 0)
      throw new Error(assetErrors[0]!)
  }
}

/** The release an Android build's events name, and so the one its R8 mapping is stored under. */
export function androidRelease(config: Pick<AndroidMobileConfig, 'version' | 'versionCode' | 'crashReporting'>): string {
  if (config.crashReporting?.release) return config.crashReporting.release
  const version = config.version || '1.0.0'
  return `${version}+${config.versionCode || 1}`
}

/**
 * Upload a release build's R8 mapping to bughq, so its obfuscated crash
 * frames retrace. Needs the secret `BUGHQ_UPLOAD_TOKEN` in the build's
 * environment. Answers what happened, and never throws: a missing upload must
 * not fail a release build.
 */
export async function uploadAndroidMapping(mappingPath: string, host: string, release: string, token: string | undefined, send: typeof fetch = fetch): Promise<{ ok: boolean, message: string }> {
  if (!token) return { ok: false, message: 'BUGHQ_UPLOAD_TOKEN is not set, so the R8 mapping was not uploaded and this build\'s Android crashes will show obfuscated names.' }
  const file = Bun.file(mappingPath)
  if (!(await file.exists())) return { ok: false, message: `No R8 mapping at ${mappingPath}, so nothing was uploaded.` }
  try {
    const body = Bun.gzipSync(new Uint8Array(await file.arrayBuffer()))
    const response = await send(`${host.replace(/\/$/, '')}/api/debug-files?kind=proguard&release=${encodeURIComponent(release)}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
      body,
    })
    if (!response.ok) return { ok: false, message: `bughq refused the R8 mapping (${response.status}): ${(await response.text()).slice(0, 200)}` }
    return { ok: true, message: `Uploaded the R8 mapping for ${release} to bughq.` }
  }
  catch (error) {
    return { ok: false, message: `Could not upload the R8 mapping: ${error instanceof Error ? error.message : String(error)}` }
  }
}

