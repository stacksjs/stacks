export type MobileOrientation = 'portrait' | 'landscape-left' | 'landscape-right' | 'portrait-upside-down'
export type IosDeviceFamily = 'iphone' | 'ipad'

/** Rules for complete decoded native path parameters, applied before query items. */
export interface NativeParameterConstraint {
  pattern?: string
  exclude?: readonly string[]
  /** Normalize decoded values and exclusions before case-sensitive grammar validation. */
  normalize?: 'lowercase'
}

export type NativeRouteConstraints = Record<string, Record<string, NativeParameterConstraint>>

export interface MobileCapabilities {
  speechRecognition?: boolean
  haptics?: boolean
  share?: boolean
  camera?: boolean
  biometric?: boolean
  /** iOS passkeys through AuthenticationServices; requires a webcredentials associated domain. */
  passkeys?: boolean
  pushNotifications?: boolean
  /** iOS rich push extension, explicitly opt-in. Requires pushNotifications and a separate extension signing profile. */
  notificationAttachments?: boolean
  secureStorage?: boolean
  geolocation?: boolean
  backgroundLocation?: boolean
  clipboard?: boolean
  contacts?: boolean
  calendar?: boolean
  localNotifications?: boolean
  inAppPurchase?: boolean
  keepAwake?: boolean
  orientationLock?: boolean
  deepLinks?: boolean
  qrScanner?: boolean
  /** Reach the person's own devices on the same network (a Mac companion); iOS asks first. */
  localNetwork?: boolean
  filePicker?: boolean
  fileDownload?: boolean
  socialAuth?: boolean
  audioRecording?: boolean
  videoRecording?: boolean
  motionSensors?: boolean
  barometer?: boolean
  pedometer?: boolean
  /** iOS observers and persisted incremental HealthKit delivery. Requires healthKit. */
  healthKitBackground?: boolean
  /**
   * Shaking the phone raises a `shake` event, on iOS and Android. Craft arms
   * the accelerometer only while the app is in front.
   */
  shakeGesture?: boolean
  localDatabase?: boolean
  bluetooth?: boolean
  nfc?: boolean
  healthKit?: boolean
  healthConnect?: boolean
  /**
   * Android: live exercise tracking through Health Services, so a native
   * screen's `craft.health.startWorkout()` (and `pause`, `resume`, `end`)
   * runs there. Requires `android.minSdk` 30, which Craft sets when the app
   * leaves it unset.
   */
  healthServices?: boolean
  /**
   * Native screens add passes through stx's `craft.wallet`: Apple Wallet on
   * iOS (a base64 `.pkpass` or an https URL), Google Wallet on Android (an
   * https save URL). On iOS `craft.wallet.has()` cannot find a pass yet,
   * because Craft adds no pass-type entitlement and iOS shows an app only the
   * passes its entitlement covers.
   */
  wallet?: boolean
  /**
   * Convert a picked clip on the device (`craft.files.exportVideo`): an
   * upright H.264 MP4 within a box, with a poster. Android only, where it
   * adds Media3 Transformer (craft-native 0.0.540 and later); on iOS it is
   * always there.
   */
  videoExport?: boolean
  /**
   * Read a payment card with the camera (`craft.cardScanner` in native
   * screens), on iOS and Android. The text is recognized on the device, and
   * the app gets the number and expiry to fill in its own form. Adds the
   * camera permission; needs craft-native 0.0.605 or later.
   */
  cardScanner?: boolean
  /**
   * iOS: show and steer what the Music app is playing (`music` from
   * @stacksjs/mobile). Apple Music only; iOS asks for media library access
   * the first time the page calls `music.requestAuthorization()`.
   */
  appleMusic?: boolean
  /**
   * iOS: read a Bluetooth heart-rate strap, or a watch broadcasting its heart
   * rate (`heartRate` from @stacksjs/mobile). Adds the `bluetooth-central`
   * background mode so a workout keeps reading it with the screen locked; iOS
   * asks for Bluetooth the first time the page scans or connects.
   */
  heartRate?: boolean
  /**
   * iOS: keep sound playing with the screen locked (a sleep soundscape, a
   * meditation's ambience). Adds the `audio` background mode; App Review
   * expects an app that asks for it to play audible content.
   */
  backgroundAudio?: boolean
  /**
   * iOS 17+: schedule structured workouts onto the paired Apple Watch
   * (`scheduledWorkouts` from @stacksjs/mobile, WorkoutKit's
   * WorkoutScheduler). Only an app with it compiles in and links WorkoutKit;
   * iOS asks the person the first time the page calls
   * `scheduledWorkouts.requestAuthorization()`.
   */
  scheduledWorkouts?: boolean
  liveActivities?: boolean
  watchApp?: boolean
  backgroundTasks?: boolean
  screenCapture?: boolean
  pdfViewer?: boolean
  augmentedReality?: boolean
  machineLearning?: boolean
  /**
   * Ask for a store rating in the app (StoreKit's review prompt on iOS,
   * Play In-App Review on Android). From craft-native 0.0.577 the frameworks
   * are linked only for an app that asks.
   */
  appReview?: boolean
  /**
   * Native maps in native screens: MapKit on iOS, the configured map provider
   * on Android (`mapProvider`). iOS links MapKit for this or `geolocation`.
   */
  maps?: boolean
  /**
   * iOS: native audio and video playback (AVFoundation, AVKit). Also linked
   * for `audioRecording`, `videoRecording` and `backgroundAudio`.
   */
  media?: boolean
  /** iOS: GPU rendering with Metal, for native screens that draw their own graphics. */
  metal?: boolean
  /** iOS: home-screen widgets (WidgetKit). Also linked for `liveActivities`. */
  widgets?: boolean
  /**
   * Android: open web pages in an in-app browser (Custom Tabs). Always on for
   * a native-renderer app and one with `appLinks`.
   */
  browser?: boolean
  /** Android: play short native sounds (`sounds` from @stacksjs/mobile). Also on for `audioRecording`. */
  sounds?: boolean
  /** Android: speak text aloud (TextToSpeech). */
  textToSpeech?: boolean
}

export interface MobilePrivacyDataType {
  type: string
  linked?: boolean
  tracking?: boolean
  purposes: string[]
}

export interface MobilePrivacyAccessedApiType {
  type: string
  reasons: string[]
}

export interface MobilePrivacyManifest {
  tracking?: boolean
  trackingDomains?: string[]
  collectedDataTypes?: MobilePrivacyDataType[]
  accessedApiTypes?: MobilePrivacyAccessedApiType[]
}

/** iOS waking the app now and then to refresh its content (BGAppRefreshTask). */
/**
 * Native screens' messages, a language at a time (stx's `messages`): each
 * language's message modules in a directory of their own,
 * `<dir>/<language>/<area>.ts`, each exporting its messages (plain data) as
 * default and nothing else. The screens' code carries none of them; a
 * screen reads the language it is shown in, and only the areas it uses,
 * when it first looks inside them. Needs a Craft that runs each screen from
 * its own file; with one that does not, the messages stay in the bundle.
 */
export interface NativeMessagesConfig {
  /** The directory (relative to the project) holding a directory per language, e.g. `resources/lang/messages`. */
  dir: string
  /** The languages, each a directory of `dir`, e.g. `['en', 'de']`. */
  languages: string[]
}

export interface IosBackgroundRefreshConfig {
  enabled: boolean
  /** The task's identifier, reverse-DNS. Craft derives one from the bundle id when left out. */
  identifier?: string
  /** The soonest iOS may run it again after the last time, in minutes. iOS decides the rest. */
  minimumIntervalMinutes?: number
}

/** Custom native text fonts; the key is the font's PostScript name on both phones. */
export type NativeFontsConfig = Record<string, { src: string, license?: string }>

/**
 * A native app's launch screen. Every Stacks mobile app gets one by default:
 * `buddy build:ios` / `build:android` render the app icon (or `logo`) with
 * ts-images' splash preset at every scale the platform needs (iOS @1x/@2x/@3x,
 * Android 12's splash icon and the legacy window logo per density), light and
 * dark, on the app's own background colours, so nothing is cropped or blurred
 * and nothing flashes between the launch screen and the first frame.
 */
export interface MobileSplashConfig {
  /**
   * A hand-made launch image, used as it is instead of the generated one.
   * PNG, PDF or SVG, drawn at its own size in points (iOS only; a PNG may
   * have `@2x`/`@3x` files beside it).
   */
  image?: string
  /** The hand-made launch image in Dark Mode. */
  imageDark?: string
  /** The logo to generate from: SVG or PNG. Default `appIcon`, masked to an app icon's rounded corners. */
  logo?: string
  /** The logo in Dark Mode, when it differs. */
  logoDark?: string
  /** A line under the logo, such as the app's name, set in `font` (a `.ttf`). */
  text?: string
  font?: string
  /** Capitals with open tracking, for a label. Default false. */
  uppercase?: boolean
  /** The soft glow's colour behind the logo. Default `ios.tintColor` (on Android too); `false` for none. */
  accent?: string | false
  /** The logo's optical size in points (the side of a square of equal area). Default 96. */
  size?: number
  /** Mask the logo: default `rounded` for the app icon, `none` for a `logo`. */
  shape?: 'none' | 'rounded' | 'circle'
  /**
   * The launch screen's colour, when it differs from the app's
   * `backgroundColor`: the splash fades from it onto the app (iOS).
   */
  background?: string
  /** The launch colour in Dark Mode. Default `background`, then `backgroundColorDark`. */
  backgroundDark?: string
  /**
   * A launch that folds the full logo to its mark (iOS, craft-native >= 0.0.604):
   * the launch screen shows `lockup.image`, then the name slides in under the
   * mark as the mark moves to the middle, the mark holds until the first
   * screen is ready, and it grows and fades onto the app. The mark is the
   * launch image (`image`, or the one generated from `logo`), so give a
   * hand-made `image` with no glow when the mark and the name sit close.
   */
  lockup?: MobileSplashLockup
  /**
   * Keep the splash up after the first native screen draws, until it calls
   * `craft.splash.hide()` with its data on screen, at most `splashMaxSeconds`
   * from launch (iOS, craft-native >= 0.0.604).
   */
  waitsForReady?: boolean
  /**
   * Native routes to warm up while the launch splash is visible (for example
   * `['/settings', '/notifications']`), paired with `waitsForReady: true` so
   * secondary tabs and screens open without a cold start.
   */
  preloadRoutes?: string[]
}

/** The full logo a folding launch starts from (`MobileSplashConfig.lockup`). */
export interface MobileSplashLockup {
  /** PNG (with `@2x`/`@3x` beside it), PDF or SVG, drawn at its own size in points. */
  image: string
  /** The full logo in Dark Mode. */
  imageDark?: string
  /** Where the mark starts inside the full logo, in points. Default 0. */
  markX?: number
  /** Where the mark's top sits inside the full logo, in points. Default: centred. */
  markY?: number
  /** Where the name starts inside the full logo, in points. Default: the mark's right edge. */
  nameStart?: number
}

export interface IosMobileConfig {
  /** Build-owned App Intents and home-screen actions, routed into the app. */
  appShortcuts?: Array<{ id: string, title: string, subtitle?: string, symbol: string, url: string, phrases: string[] }>
  nativeFonts?: NativeFontsConfig
  /** Display name inherited from `MobileConfig.appName` or inferred from `APP_NAME` / `package.json`. */
  appName?: string
  /** Reverse-DNS bundle ID inherited from `MobileConfig.bundleId`, `IOS_BUNDLE_ID`, or inferred from `url` / `package.json`. */
  bundleId?: string
  version?: string
  buildNumber?: string
  /**
   * The oldest iOS the app runs on. Craft's default suits most apps; the
   * Liquid Glass tab bar and chrome need iOS 26 at run time, and older
   * systems get the classic bars, so raising it is a product decision rather
   * than a requirement.
   */
  deploymentTarget?: string
  watchDeploymentTarget?: string
  teamId?: string
  /**
   * Internal TestFlight group names that receive processed releases. With
   * `testFlightTesters`, the first name is created as an internal group when
   * the app has none by it; otherwise every name must already exist.
   */
  testFlightGroups?: string[]
  /**
   * How `buddy release:ios` gets a build into TestFlight.
   *
   * - `'xcode-cloud'` (default): the release commits the Xcode project and
   *   pushes a tag, and an Xcode Cloud workflow that builds tags does the rest.
   * - `'upload'`: the release archives, signs and uploads the build from the
   *   machine it runs on, then waits until testers have it. Needs a Mac with
   *   Xcode, `teamId`, an Apple Distribution certificate in the keychain, and
   *   an App Store Connect API key. No Xcode Cloud product is involved.
   */
  testFlightDelivery?: 'xcode-cloud' | 'upload'
  /**
   * Email addresses that must be testers in `testFlightGroups`. Synced by
   * `buddy release:ios`, `buddy release:testflight` and `buddy release:testers`
   * through the App Store Connect API. An internal group only takes team
   * users: one who cannot see the app yet is given access to this app, and an
   * address that is not on the team is reported, never invited.
   */
  testFlightTesters?: string[]
  url?: string
  /** Let the user choose a verified HTTPS origin. Uses isolated WebKit profiles on iOS 17 or later. */
  remoteSiteSelection?: {
    verificationPath: string
    expectedJSON: Record<string, string | number | boolean>
    startPath: string
  }
  webAssets?: string
  fallbackWebAssets?: string
  output?: string
  /** Package-owned Swift is generated into the build directory and restored after Xcode Cloud clones the project. */
  shell?: {
    /** Bun version installed by ci_post_clone when Bun is unavailable. Defaults to the version generating the project. */
    bunVersion?: string
  }
  /** Reusable simulator test host, configured in TypeScript rather than app-owned Swift. */
  simulator?: {
    output?: string
    projectName?: string
    bundleIdPrefix?: string
    deploymentTarget?: string
    controlUrl?: string
  }
  /** Pins the interface to Dark (`true`) or Light (`false`). See `appearance`. */
  darkMode?: boolean
  /**
   * `system` follows the phone's Light/Dark setting, and the page's
   * `prefers-color-scheme` with it; `light` and `dark` pin one. Takes
   * precedence over `darkMode`.
   */
  appearance?: 'light' | 'dark' | 'system'
  backgroundColor?: string
  /** Default iOS native control and selected-tab tint, as #RRGGBB. */
  tintColor?: string
  /**
   * CSS font stacks for the app's native chrome (navigation titles, tab and
   * bar button labels), which the screens' own text does not reach. The first
   * family packaged in `nativeFonts` wins; a generic one first (`system-ui`)
   * keeps the system face. Needs craft-native >= 0.0.398.
   */
  fontFamily?: string
  /** Navigation titles; `fontFamily` when unset. */
  headingFontFamily?: string
  /** The launch and webview background while the phone is in Dark Mode. */
  backgroundColorDark?: string
  /**
   * Who answers an edge swipe back. `router` (the default): the stx router's
   * own interactive swipe, which drags the previous screen in under the
   * finger as UINavigationController does, so WebKit's history gesture is
   * left off. `webview`: WebKit's back/forward swipe, for an app whose pages
   * are not on the stx router.
   */
  swipeBack?: 'router' | 'webview'
  /**
   * WebKit's own back/forward edge swipe through the page's history. Off by
   * default, because the stx router swipes back itself and the two would
   * fight over one gesture; `swipeBack` is the clearer way to choose. Set
   * explicitly, it wins.
   */
  swipeNavigation?: boolean
  /** A long press on a link previews it (WebKit's link preview). Off by default, as in native apps. */
  allowsLinkPreview?: boolean
  /** The previous/next/Done bar iOS puts above the keyboard. Off by default, as in native apps. */
  keyboardAccessory?: boolean
  /** Pinch and double-tap zoom off, as a native screen does not zoom. On by default. */
  disableZoom?: boolean
  /** The longest the launch screen waits for the first page to paint, in seconds. Craft's default is 3. */
  splashMaxSeconds?: number
  /** How long the first page load may take before the offline fallback, in seconds. Craft's default is 10. */
  requestTimeoutSeconds?: number
  backgroundRefresh?: IosBackgroundRefreshConfig
  urlSchemes?: string[]
  trustedOrigins?: string[]
  /**
   * Domains the app's web view treats as its own (WKAppBoundDomains). iOS runs
   * service workers, and so offline support, only on these. Unset, Craft uses
   * the hosts of `trustedOrigins`; `[]` declares none.
   */
  appBoundDomains?: string[]
  /**
   * Confine the web view to {@link IosMobileConfig.appBoundDomains}, which is
   * what actually turns the app-bound APIs on.
   *
   * Declaring the domains is only half of it. iOS grants service workers, and
   * so offline support, only to a web view that has *also* opted into the
   * restriction, by setting `limitsNavigationsToAppBoundDomains` on its
   * configuration. Without this, `WKAppBoundDomains` lands in Info.plist and
   * changes nothing, and a service worker silently never registers
   * (stacksjs/stacks#2878).
   *
   * Defaults to on when {@link IosMobileConfig.appBoundDomains} lists at least
   * one domain, because nothing else declares those domains for, and getting
   * the plist key without the APIs is the surprising outcome. Not keyed on
   * `trustedOrigins`, which every app has.
   *
   * The cost is why it remains settable: the web view may then navigate only
   * to those domains, so an app that legitimately sends its web view elsewhere
   * sets this to `false` explicitly, which wins over the default.
   *
   * Craft's config key deliberately drops the `s` that Apple's property has;
   * Craft maps one onto the other.
   */
  limitNavigationsToAppBoundDomains?: boolean
  /**
   * Universal links and shared credentials: `applinks:example.com`,
   * `webcredentials:example.com`. The site serves the matching
   * apple-app-site-association file.
   */
  associatedDomains?: string[]
  /**
   * Screens drawn natively instead of in the web view: an app path to the
   * name of a `.stx` screen in `nativeScreensDir`, e.g.
   * `{ '/m': 'Today', '/m/calendar': 'Calendar' }`. `buddy build:ios`
   * compiles those screens with stx into the app, every other path stays in
   * the web view, and a screen that is missing or throws falls back to the
   * page. A segment may be a parameter (`/m/workout/:id`), the last one `*`.
   * A value may instead be a web view's path from the project root
   * (`'/calendar': 'resources/views/calendar.stx'`): the same source is the
   * web page and the native screen, compiled natively by stx.
   */
  nativeScreens?: Record<string, string>
  /** Constrain named path parameters consistently in the native host and app router. */
  nativeScreenConstraints?: NativeRouteConstraints
  /** Where the native screens' `.stx` files live. Default `resources/native`. */
  nativeScreensDir?: string
  /** The screens' messages, shipped a language at a time (`NativeMessagesConfig`). */
  nativeMessages?: NativeMessagesConfig
  /**
   * What draws the app. `web` (the default) is a web view, with the paths in
   * `nativeScreens` drawn natively over it. `native` is no web view at all:
   * every path the app opens is a native screen from `nativeScreens`, the
   * tabs are `tabs`, and a path no screen draws opens in the in-app browser
   * against `url`, which stays the app's site (its path is the start screen).
   * The page's services then belong in `nativeApp`.
   */
  renderer?: 'web' | 'native'
  /**
   * The app script (relative to the project): a module whose default export
   * runs once, for the app's life, beside the native screens, with the same
   * `craft` bridge (stx's `compileNativeBundle` `app`). What does not belong
   * to one screen lives there: push registration and a tapped notification,
   * background refresh, keeping the account fresh. With it, the app's
   * notification taps, silent pushes and background refreshes reach it
   * instead of the page.
   */
  nativeApp?: string
  /**
   * Where native screens run their JavaScript: `main` (the default) or
   * `background`, a thread of the screens' own, so a screen's script, its
   * timers and its renders never hold the main thread while it scrolls or
   * animates. UIKit still draws on main; a pushed screen waits for its first
   * render (at most 0.3 s) so it never slides in empty.
   */
  nativeScriptThread?: 'main' | 'background'
  /**
   * The native tab bar from the first frame, before the page has loaded and
   * described its own: each tab's root path, title and SF Symbol. The page's
   * NativeTabBar replaces it once it mounts. An app with native screens needs
   * this, or the first screen shows without its tabs.
   */
  tabs?: Array<{ id: string, title: string, symbol?: string }>
  /**
   * Web-storage keys native screens need, mirrored into the Keychain under
   * the name given: `{ auth_token: 'auth.token' }` lets a native screen read
   * the page's sign-in with `craft.secureStorage.getSync('auth.token')`.
   */
  shareStorage?: Record<string, string>
  appGroups?: string[]
  appIcon?: string
  /**
   * The launch screen: a logo on `backgroundColor` (`backgroundColorDark` in
   * Dark Mode). Craft holds it on screen until the first page has painted
   * (NativeAppShell says when), so the app goes from launch to content
   * without a blank web view between. Without a hand-made `image`, the build
   * generates one from `logo` (default `appIcon`) with ts-images' splash
   * preset; `false` turns the logo off and leaves the colour alone.
   */
  splash?: MobileSplashConfig | false
  privacy?: MobilePrivacyManifest
  /**
   * Purpose strings in the app's own words, by Info.plist key, e.g.
   * `{ NSAppleMusicUsageDescription: 'Shows the song playing during a workout.' }`.
   * Each replaces the generic sentence Craft writes for that key.
   */
  usageDescriptions?: Record<string, string>
  /**
   * The purpose strings in other languages, by language code and Info.plist
   * key, e.g. `{ de: { NSCameraUsageDescription: 'Zeigt dem Kurier deine Tür.' } }`.
   * Craft writes each as `<language>.lproj/InfoPlist.strings`, so the
   * permission prompt follows the phone's language.
   */
  localizedUsageDescriptions?: Record<string, Record<string, string>>
  orientations?: MobileOrientation[]
  deviceFamilies?: IosDeviceFamily[]
  healthKitBackgroundTypes?: Array<'steps' | 'heartRate' | 'restingHeartRate' | 'heartRateVariability' | 'activeEnergy' | 'distance' | 'bodyMass' | 'sleep' | 'workouts'>
  /** A scheduling hint; HealthKit may coalesce deliveries. */
  healthKitBackgroundFrequency?: 'immediate' | 'hourly' | 'daily' | 'weekly'
  capabilities?: MobileCapabilities
  /** Crash reporting for iOS, over `MobileConfig.crashReporting`. */
  crashReporting?: MobileCrashReportingConfig
  /** The signed-out launch gate for iOS; replaces `MobileConfig.nativeGate` whole. */
  nativeGate?: MobileNativeGateConfig
  /**
   * Static asset files or directories bundled into iOS `dist/<name>` for offline
   * native screens (sprites, audio, maps, shaders, data), merged over `MobileConfig.nativeAssets`.
   */
  nativeAssets?: Record<string, string>
}

export interface AndroidMobileConfig {
  /** Native map view generated by Craft. MapLibre needs no Google Maps SDK key. */
  mapProvider?: 'google' | 'maplibre'
  /** Use an installed Iconify collection for native screens and chrome. Defaults to the Lucide symbol mapping. */
  nativeIcons?: {
    /** The prefix of an installed @iconify-json package. */
    collection: string
    /** SF Symbol names mapped to icon names in the selected collection. */
    symbols: Record<string, string>
    /** Stroke width in the collection's view box. Defaults to 2. */
    strokeWidth?: number
  }
  nativeFonts?: NativeFontsConfig
  /** Display name inherited from `MobileConfig.appName` or inferred from `APP_NAME` / `package.json`. */
  appName?: string
  /** Reverse-DNS package name inherited from `MobileConfig.bundleId`, `ANDROID_PACKAGE_NAME`, or inferred from `url` / `package.json`. */
  packageName?: string
  version?: string
  versionCode?: number
  minSdk?: number
  targetSdk?: number
  url?: string
  webAssets?: string
  fallbackWebAssets?: string
  output?: string
  darkMode?: boolean
  backgroundColor?: string
  trustedOrigins?: string[]
  /** Verified HTTPS hosts. Ordered `*` path rules keep excluded website pages in the browser. */
  appLinks?: Array<{ host: string, paths?: Array<{ pattern: string, exclude?: boolean }> }>
  /** Custom URI schemes handled by the app, for example `wildloop`. */
  urlSchemes?: string[]
  appIcon?: string
  /**
   * The launch splash, generated from `logo` (default `appIcon`): Android
   * 12's splash icon and the logo older versions centre on the window
   * background, light and dark, on `backgroundColor` / `backgroundColorDark`.
   * `image` is iOS-only; `false` leaves only the background colour.
   */
  splash?: MobileSplashConfig | false
  /**
   * The small icon in the status bar and on every notification: an Android
   * vector drawable (`.xml`) or a `.png`, white on transparent, since
   * Android draws only its shape. The launcher icon there is a white square.
   */
  notificationIcon?: string
  /** The `#RRGGBB` Android tints the notification icon and app name with. */
  notificationColor?: string
  /** Path to Firebase's google-services.json, required for production Android push registration. */
  googleServicesFile?: string
  /** Google Maps Android SDK key for native Map views, restricted to this application. */
  mapsApiKey?: string
  /** Light or dark with the device (`system`), or pinned. */
  appearance?: 'light' | 'dark' | 'system'
  /** Default accent of the native chrome (Back, bar buttons, the selected tab), as #RRGGBB. Needs craft-native >= 0.0.502. */
  tintColor?: string
  /** The background behind screens in dark mode (`backgroundColor` is light's). */
  /**
   * CSS font stacks for the app's native chrome (navigation titles, tab and
   * bar button labels), which the screens' own text does not reach. The first
   * family packaged in `nativeFonts` wins; a generic one first (`system-ui`)
   * keeps the system face. Needs craft-native >= 0.0.398.
   */
  fontFamily?: string
  /** Navigation titles; `fontFamily` when unset. */
  headingFontFamily?: string
  backgroundColorDark?: string
  /**
   * `native` draws every screen from the app's `.stx` screens with Android
   * views and no web view, as the iOS app does (`ios.renderer`). It needs
   * `nativeScreens`; `url` is then the app's site, where its API answers.
   */
  renderer?: 'web' | 'native'
  /** Paths to the screens that draw them (`/m/workout/:id` → `Workout`), as `ios.nativeScreens`. */
  nativeScreens?: Record<string, string>
  /** Constrain named path parameters consistently in the native host and app router. */
  nativeScreenConstraints?: NativeRouteConstraints
  /** Where the screens' `.stx` files are (default `resources/native`). */
  nativeScreensDir?: string
  /** The screens' messages, as `ios.nativeMessages`. */
  nativeMessages?: NativeMessagesConfig
  /** The script that runs beside the screens for the app's life (`ios.nativeApp`). */
  nativeApp?: string
  /** The tab bar: each tab's root path, title and symbol (an SF Symbol name, drawn with Android's glyphs). */
  tabs?: Array<{ id: string, title: string, symbol?: string }>
  /**
   * Wake the app script in the background (`craftBackgroundRefresh`)
   * through WorkManager, at least this many minutes apart (15 at the least).
   */
  backgroundRefresh?: { enabled?: boolean, minimumIntervalMinutes?: number }
  /**
   * The Health Connect data the app reads and writes (`capabilities.healthConnect`),
   * by the shared type names. Play reviews each declared permission, so the
   * manifest lists only these. `background` reads while the app is closed
   * (Android 15), `history` reads past the 30 days before the first grant.
   */
  healthConnect?: {
    read?: AndroidHealthConnectType[]
    write?: AndroidHealthConnectType[]
    background?: boolean
    history?: boolean
  }
  /** The app's privacy policy, linked from Health Connect's permission screen. */
  privacyPolicyUrl?: string
  capabilities?: MobileCapabilities
  /** Crash reporting for Android, over `MobileConfig.crashReporting`. */
  crashReporting?: MobileCrashReportingConfig
  /** The signed-out launch gate for Android; replaces `MobileConfig.nativeGate` whole. */
  nativeGate?: MobileNativeGateConfig
  /**
   * Static asset files or directories bundled into Android `app/src/main/assets/<name>`
   * for offline native screens (sprites, audio, maps, shaders, data), merged over `MobileConfig.nativeAssets`.
   */
  nativeAssets?: Record<string, string>
}

/** Health data types, by the names the iOS build's HealthKit uses. */
export type AndroidHealthConnectType = 'steps' | 'heartRate' | 'activeEnergy' | 'distance' | 'workouts' | 'restingHeartRate'
  | 'heartRateVariability' | 'bodyMass' | 'sleep' | 'mindful' | 'dietaryEnergy' | 'dietaryProtein'
  | 'dietaryCarbohydrates' | 'dietaryFat'
  /** Blood glucose (READ_BLOOD_GLUCOSE), Craft 0.0.291 and later. Health Connect has no insulin; `insulinDelivery` asks for nothing. */
  | 'bloodGlucose' | 'insulinDelivery'

/**
 * One kind of application content a device may index for search.
 *
 * iOS indexes what an app donates as an `NSUserActivity`, and hands a tapped
 * activity back only for an activity type the build declares in `Info.plist` —
 * a list fixed at build time. A type per record id would be unbounded, so each
 * kind gets a fixed number of slots and each slot holds whichever record is
 * currently in it; the oldest donation makes room for the next.
 *
 * That is why `slots` is a budget rather than "index everything": every slot is
 * one line in the generated `Info.plist` and one possible donation at launch.
 */
export interface SpotlightKindConfig {
  /** How many records of this kind the device holds at once. 1 to 64. */
  slots: number
  /** Where a tapped entry opens, with `:id` standing for the record's id. */
  route: string
  /** Names an entry whose record arrived without a name of its own. */
  noun?: string
}

/** What the app lets a device index, and under what identifiers. */
export interface SpotlightConfig {
  /**
   * Index content at all. Defaults to true when any kind is configured.
   *
   * False declares no activity types and leaves every runtime call a no-op —
   * the switch to throw when a device index has to be withdrawn without
   * unpicking the call sites.
   */
  enabled?: boolean

  /**
   * The kinds, keyed by the name their slots are donated under: `trail` gives
   * `trail-slot-0` and so on. The name is part of what the device has already
   * indexed, so renaming one orphans whatever it donated until those slots are
   * donated over.
   */
  kinds: Record<string, SpotlightKindConfig>

  /**
   * Activity types the app donates itself, by bare action name.
   *
   * For anything indexed outside the slot registry — a donated Siri phrase, an
   * App Intent — which needs declaring in `Info.plist` just the same or iOS
   * keeps the tap to itself.
   */
  activityTypes?: string[]
}

/**
 * Crash and error reporting to bughq (https://bughq.org) from the native app:
 * crashes, hangs and ANRs, uncaught JavaScript errors in native screens, the
 * app script and web views, sent from an on-disk outbox so offline events
 * arrive later. On when a `key` is set. `MobileConfig.crashReporting` applies
 * to both platforms; `ios.crashReporting` and `android.crashReporting`
 * override it field by field (a project, and so a key, per platform).
 */
/**
 * Where a signed-out launch may start (Craft's `nativeGate`, craft-native
 * >= 0.0.488).
 *
 * The shell checks the start path against it before the first frame is
 * drawn, so a signed-out cold launch opens on `redirect` instead of showing
 * the signed-in home and its tab bar until the app script pushes sign-in on
 * top. The app script runs after that first frame, so only the shell can.
 *
 * The gate checks the start path (the path of `url`), never a deep link.
 * Craft validates it when it generates the project: every path absolute with
 * no query, hash or trailing slash, `redirect` covered by `publicPaths`, and
 * on a native renderer `redirect` must be a native screen.
 *
 * @example
 * nativeGate: { token: 'auth.token', redirect: '/m/login', publicPaths: ['/m/login'] }
 */
export interface MobileNativeGateConfig {
  /** Paths a signed-out launch may start on, each admitting what sits under it. */
  publicPaths?: string[]
  /** Where a signed-out launch starts instead. Must itself be public. */
  redirect: string
  /** The secure-storage key holding the sign-in. Craft defaults it to `sessionTokenKey`. */
  token?: string
}

export interface MobileCrashReportingConfig {
  /** The bughq project's public ingest key. It ships in the app, which is safe. Unset turns reporting off. */
  key?: string
  /** The bughq host. Default https://bughq.org. */
  host?: string
  /** Default `production`. */
  environment?: string
  /** Every event and session names it. Default `<version>+<build>`, e.g. `1.0.0+41`. */
  release?: string
  /** One session per launch, for crash-free sessions per release. Default true. */
  sessions?: boolean
  /**
   * Upload release builds' symbols so stacks are readable: dSYMs from Xcode
   * Cloud (`ci_scripts/ci_post_xcodebuild.sh`) and the R8 mapping after
   * `buddy build:android --bundle`. Needs the secret `BUGHQ_UPLOAD_TOKEN` in
   * that build's environment, never in the app. Default true.
   */
  uploadSymbols?: boolean
}

/**
 * What a mobile release tells its testers (`buddy release:ios`): TestFlight's
 * What to Test, the GitHub release, and `buddy release:notes --play`. By
 * default the notes are written from the conventional commits since the
 * previous `v*-build.*` tag. `--notes` / `--notes-file` win over everything,
 * then RELEASE_NOTES / RELEASE_NOTES_FILE, then `notes` / `notesFile` here.
 */
export interface MobileReleaseConfig {
  /** The notes, word for word, instead of generated ones. */
  notes?: string
  /** A file (relative to the project) holding the notes. */
  notesFile?: string
  /** Commit types the generated notes list. Default `['feat', 'fix', 'perf', 'revert']`. */
  noteTypes?: string[]
  /** Scopes the generated notes leave out. Default `release`, `ci`, `deps`, `test`, `docs`, `lint`. */
  excludeScopes?: string[]
  /**
   * App Store locales the What to Test is written in, e.g. `['en-US', 'de-DE']`.
   * Default `en-US` plus the languages of `ios.nativeMessages`.
   */
  locales?: string[]
}

export interface TvosMobileConfig {
  appName: string
  bundleId: string
  teamId?: string
  version?: string
  buildNumber?: string
  deploymentTarget?: string
  url?: string
  appearance?: 'light' | 'dark' | 'system'
  backgroundColor?: string
  backgroundColorDark?: string
  tintColor?: string
  keepAwake?: boolean
  appGroup?: string
  bonjour?: {
    serviceType?: string
    localNetworkUsageDescription?: string
  }
  topShelf?: {
    enabled: boolean
    style?: 'inset' | 'sectioned'
  }
  nativeScreens: Record<string, string>
  nativeScreensDir?: string
  initialScreen?: string
  nativeApp?: string
  nativeFonts?: Record<string, { src: string; license?: string }>
  icon?: string
  topShelfImage?: string
  output?: string
}

export interface MobileConfig {
  /** Shared display name inherited by `ios`, `android`, and `tvos` when omitted. Inferred from `APP_NAME` or `package.json`. */
  appName?: string
  /** Shared reverse-DNS identifier inherited by `ios.bundleId`, `android.packageName`, and `tvos.bundleId`. */
  bundleId?: string
  /** Shared marketing version inherited by `ios.version` and `android.version` (falls back to `package.json`). */
  version?: string
  /** Shared build number inherited by `ios.buildNumber` (string) and `android.versionCode` (integer). */
  buildNumber?: string | number
  /** Shared Apple Developer team ID inherited by `ios.teamId` and `tvos.teamId` (falls back to `APPLE_TEAM_ID`). */
  teamId?: string
  /** Shared hosted site / API URL inherited by `ios.url` and `android.url` (falls back to `MOBILE_URL` or `APP_URL`). */
  url?: string
  /** Shared renderer mode (`'web'` or `'native'`) inherited by `ios.renderer` and `android.renderer`. */
  renderer?: 'web' | 'native'
  /** Shared route-to-screen map inherited by `ios.nativeScreens` and `android.nativeScreens`. */
  nativeScreens?: Record<string, string>
  /** Shared native screens directory inherited by `ios` and `android` (auto-probes `resources/native/mobile`, then `resources/native`). */
  nativeScreensDir?: string
  /** Shared route parameter constraints inherited by `ios` and `android`. */
  nativeScreenConstraints?: NativeRouteConstraints
  /** Shared app-lifecycle native script path inherited by `ios` and `android`. */
  nativeApp?: string
  /** Shared localized native messages config inherited by `ios` and `android`. */
  nativeMessages?: NativeMessagesConfig
  /** Shared custom native font declarations inherited by `ios` and `android`. */
  nativeFonts?: NativeFontsConfig
  /** Shared native tab bar items inherited by `ios.tabs` and `android.tabs`. */
  tabs?: Array<{ id: string, title: string, symbol?: string }>
  /** Shared appearance mode (`'light'`, `'dark'`, `'system'`) inherited by `ios` and `android`. */
  appearance?: 'light' | 'dark' | 'system'
  /** Shared dark mode flag inherited by `ios` and `android`. */
  darkMode?: boolean
  /** Shared light background hex color inherited by `ios` and `android`. */
  backgroundColor?: string
  /** Shared dark background hex color inherited by `ios` and `android`. */
  backgroundColorDark?: string
  /** Shared native chrome accent tint (`#RRGGBB`) inherited by `ios` and `android`. */
  tintColor?: string
  /** Shared native chrome font family stack inherited by `ios` and `android`. */
  fontFamily?: string
  /** Shared native navigation heading font family stack inherited by `ios` and `android`. */
  headingFontFamily?: string
  /** Shared app icon path inherited by `ios.appIcon` and `android.appIcon` (probed from conventional paths when omitted). */
  appIcon?: string
  /** Shared launch splash config inherited by `ios.splash` and `android.splash`. */
  splash?: MobileSplashConfig | false
  /** Shared custom URI schemes inherited by `ios.urlSchemes` and `android.urlSchemes`. */
  urlSchemes?: string[]
  /** Shared trusted origins inherited by `ios.trustedOrigins` and `android.trustedOrigins`. */
  trustedOrigins?: string[]
  /** Shared capabilities merged underneath platform-specific `capabilities`. */
  capabilities?: MobileCapabilities
  /** Shared background refresh schedule inherited by `ios.backgroundRefresh` and `android.backgroundRefresh`. */
  backgroundRefresh?: IosBackgroundRefreshConfig
  /** Shared Apple privacy manifest inherited by `ios.privacy`. */
  privacy?: MobilePrivacyManifest
  /** Shared supported orientations inherited by `ios.orientations`. */
  orientations?: MobileOrientation[]
  ios?: IosMobileConfig
  android?: AndroidMobileConfig
  tvos?: TvosMobileConfig
  /** Crash reporting for both platforms (see MobileCrashReportingConfig). */
  crashReporting?: MobileCrashReportingConfig
  /** The signed-out launch gate for both platforms (see MobileNativeGateConfig). */
  nativeGate?: MobileNativeGateConfig
  /**
   * Static asset files or directories bundled onto every native mobile target
   * (iOS `dist/<name>`, Android `app/src/main/assets/<name>`). Platform-level
   * `nativeAssets` entries override or clear (empty string) individual keys.
   */
  nativeAssets?: Record<string, string>
  /** Release notes for testers (see MobileReleaseConfig). */
  release?: MobileReleaseConfig
  /**
   * Content a device may index for search: iOS Spotlight and Siri today,
   * through the activity types the iOS build declares from this.
   */
  spotlight?: SpotlightConfig
}
