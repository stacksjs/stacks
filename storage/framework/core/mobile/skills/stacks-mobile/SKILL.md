---
name: stacks-mobile
description: Use for native iOS/Android apps with Craft + stx - mobile config, device search, health, route recording, safe areas, haptics. Covers @stacksjs/mobile.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript, Xcode for iOS project generation
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Mobile

Stacks mobile applications reuse the same STX views, components, routes, and
API as the web application. Craft owns the platform project and native bridge;
Stacks owns application configuration and build orchestration.

## Key paths

Applications own zero Swift: author STX and TypeScript, configure the shell in
`config/mobile.ts`, and extend reusable native capabilities in Craft. Swift
templates ship in `craft-native`; generated sources under `storage/framework/mobile`
are build output, never application overrides. `buddy build:ios` writes a source
ignore rule and an Xcode Cloud post-clone hook that restores sources from frozen
dependencies. Retain Xcode metadata, generated config, assets and compiled bundles
for cloud discovery. Remove previously tracked Swift with `git rm --cached` when
migrating an existing app; keep the generated files locally for Xcode.

Use the Bun-only `@stacksjs/mobile/testing` entrypoint for
`prepareIosSimulatorDriver(config.ios)`, `serializeSimulatorSteps(steps)`,
`createNativeMutationValidator()` (macOS + swiftc), and `restoreIosShell(output)`.
Configure the reusable simulator host with `ios.simulator` and Bun bootstrap with
`ios.shell.bunVersion`. See the mobile package README for the control-server wire
protocol and Xcode tooling requirements. Browser code must not import `/testing`.

- App configuration: `config/mobile.ts`
- Mobile runtime: `storage/framework/core/mobile/src/`
- Platform build actions: `storage/framework/core/actions/src/build/ios.ts` and `build/android.ts`
- Reusable STX components: `storage/framework/defaults/resources/components/Native*.stx`
- Generated iOS project: `storage/framework/mobile/ios/` (ignored build output)

## Build

```bash
buddy build:mobile
buddy build:ios
buddy build:android
```

`buddy build:mobile` builds both native projects in sequence. Use the
platform-specific commands when iterating on only one native target. The same
targets are available through `buddy build mobile`, `buddy build ios`, and
`buddy build android`.

The build validates `config/mobile.ts`, compiles configured STX native screens,
initializes the Craft platform project and records source, capability and builder
revision provenance in `stacks-mobile.json`. With `renderer: 'native'`, Craft
draws platform controls from the compiled bundle without a WebView. The same STX
components and TypeScript behavior can also serve browser routes; keep browser
route adapters thin and share the component implementation. Native capabilities
still depend on the host, OS, hardware and permission.

With `renderer: 'web'`, Craft loads a remote page or bundled web assets. This is
a separate renderer configuration. A native renderer's `url` supplies its API
and fallback browser origin; it does not fetch the native UI from that URL at
launch. Changes to bundled screens, native code or capabilities require a new
app build. API data refreshes independently.

xcodegen comes from Pantry, never from `PATH`: the version is
`iosDependencies` in `config/deps.ts` (beside `androidDependencies`; the
framework default is `github.com/yonaskolb/XcodeGen@^2.46.0`), and
`buddy setup:ios` installs it with `pantry install --user`. A machine without
it fails before the build starts, with that command in the error. Xcode is not
a Pantry package; install it from the App Store or developer.apple.com.

For local Craft development, point Stacks at Craft's builder source:

```bash
CRAFT_IOS_SRC=/absolute/path/to/craft/packages/ios/src/index.ts buddy build:ios
CRAFT_ANDROID_SRC=/absolute/path/to/craft/packages/android/src/index.ts buddy build:android
```

`STACKS_IOS_SKIP_XCODEGEN=1` and `STACKS_ANDROID_SKIP_GRADLE=1` are only for
source-level CI and tests. Shippable projects must be generated and compiled
with Xcode or Gradle respectively.

## Configuration

Declare iOS Siri/Spotlight App Intents and home-screen quick actions with
`ios.appShortcuts` (Craft >= 0.0.237). Each entry has `id`, `title`, optional
`subtitle`, `symbol`, an app-scheme `url`, and `phrases` containing exactly one
`{app}` token. Register that scheme in `ios.urlSchemes`. Craft generates and
restores the Swift; never write an application Swift generator. Intents open
their URLs through native routing. Home-screen actions deliver `craftShortcut`
to the app script, which resolves the configured action id to its destination.
For example:

```ts
appShortcuts: [{ id: 'saved', title: 'Saved trails', symbol: 'heart.fill',
  url: 'outdoors://profile?tab=saved', phrases: ['Show my saved trails in {app}'] }],
```

```ts
import type { MobileConfig } from '@stacksjs/types'

export default {
  ios: {
    renderer: 'native',
    nativeScreens: { '/m/': 'Home' },
    nativeScreensDir: 'resources/components',
    appName: 'My App',
    bundleId: 'com.example.app',
    url: 'https://example.com',
    deploymentTarget: '16.0',
    orientations: ['portrait'],
    urlSchemes: ['myapp'],
    capabilities: {
      haptics: true,
      share: true,
      geolocation: true,
      secureStorage: true,
    },
  },
  android: {
    renderer: 'native',
    nativeScreens: { '/m/': 'Home' },
    nativeScreensDir: 'resources/components',
    appName: 'My App',
    packageName: 'com.example.app',
    url: 'https://example.com',
    capabilities: {
      haptics: true,
      share: true,
      geolocation: true,
      secureStorage: true,
    },
  },
} satisfies MobileConfig
```

### Launch screen

Every app gets a launch splash without configuring one. `buddy build:ios` and
`build:android` render the app icon with ts-images' splash preset
(`generateMobileSplash` in `@stacksjs/image`) on `backgroundColor`, plus a
Dark Mode set on `backgroundColorDark` when the app gives one. iOS gets
`LaunchLogo.png` at @1x/@2x/@3x; Android gets Android 12's splash icon and
the logo older versions centre on the window, per density. The mark is drawn
at its size in points, never as a full-screen picture, so no screen shape
crops it, and Craft holds it until the first frame on the same colour. Files
land in `storage/framework/mobile/splash/<platform>`, rebuilt each build.

`ios.splash` and `android.splash` take the same options:

```ts
splash: {
  logo: 'public/logo.svg', // default appIcon, masked to rounded corners
  logoDark: 'public/logo-dark.svg',
  text: 'My App', font: 'resources/fonts/Barlow-Regular.ttf', uppercase: true,
  accent: '#dd0f15', // the glow; default ios.tintColor, false for none
  size: 96, // optical size in points
  shape: 'none', // 'rounded' | 'circle' to mask a full-bleed square
},
```

`ios.splash.image` / `imageDark` is a hand-made launch image, used as it is
(PNG, PDF or SVG at its own size in points; a PNG may have `@2x`/`@3x`
beside it). It is iOS-only. `splash: false` leaves only the colour. The
generated splash needs craft-native 0.0.443 or later; with an older Craft the
build warns and the launch screen shows only the colour (a hand-made image
still works). A white logo on a white background is repainted dark so it
stays visible; give `backgroundColor` to set the colour instead.

For the native renderer, every app-owned route must map to an STX screen in
`nativeScreens` on both platforms. The example maps `/m/` to
`resources/components/Home.stx`; browser routes should render that same shared
component rather than duplicate it. Compile and test the actual screen bundle
for both targets. External authorization or checkout routes may use the system
browser with an explicit return path.

A named route parameter may need to exclude website paths. Configure
`nativeScreenConstraints` on both platforms using the exact route key, for
example `{ '/:username': { username: { pattern: '[a-z]+', exclude: ['terms'], normalize: 'lowercase' } } }`.
Normalization lowercases decoded parameters and excluded values independently
of device locale; the match returns the normalized parameter. Patterns then
match the complete value case-sensitively; use syntax shared by JavaScript,
Foundation and Kotlin. Constraints apply before query items and preserve static
route priority. The build requires Craft's `nativeRouteConstraints` capability
and stops if an installed host would ignore the configuration. For application
resolution, use the published browser-safe `craft-native/mobile`
`matchNativePath(screens, path, constraints)` rather than copying the matcher.

For the web renderer, choose a primary content source:

- `url`: load the deployed Stacks application and keep server-rendered routes.
- `webAssets`: bundle a static distribution containing `index.html` and every
  referenced asset.
- `ios.remoteSiteSelection`: let the person choose their own HTTPS workspace
  from a native form. Set `ios.deploymentTarget` to `'17.0'` or later. Provide
  `verificationPath`, an `expectedJSON` object of strings, booleans or numbers,
  and the `startPath` to open before sign-in. The verification endpoint responds
  to an unauthenticated GET with JSON; each configured value must match and the
  response must come directly from the chosen origin. Craft keeps a separate
  persistent WebKit profile per origin and exposes no native bridge on these
  pages. Use a web-only iOS configuration and omit fixed URLs and bundled assets.
- `fallbackWebAssets`: optionally pair with `url` to load bundled web assets
  when the remote page is unreachable on cold start. This does not supply an
  offline native UI; native screens are already in their compiled bundle.

Only enable capabilities the product uses. Craft turns enabled capabilities
into native bridge availability and required iOS privacy descriptions.

`ios.capabilities.notificationAttachments` explicitly opts into Craft's rich
push notification service extension (craft-native >= 0.0.464). It requires
`pushNotifications: true`; enabling push alone never adds this extension. The
generated `<AppName>NotificationService.appex` uses bundle id
`<bundleId>.notificationservice`, inherits the app's version/build and team,
and needs its own distribution profile or automatic signing. It needs no App
Group. Leave it unset when the app does not use notification attachments.

`capabilities.shakeGesture` arms the accelerometer while the app is in front,
on iOS and Android, and sends the page Craft's `shake` event (with its `force`
in g) once per deliberate shake. It needs craft-native 0.0.435 or later, and
the build refuses an older one rather than shipping a gesture that does
nothing.

`capabilities.wallet` lets a native screen add a pass through stx's
`craft.wallet`: `add({ data })` with a base64 `.pkpass` or `add({ url })` with
an https URL on iOS, an https Google Wallet save URL on Android. On iOS
`craft.wallet.has(serialNumber)` cannot find a pass yet: Craft adds no
pass-type entitlement, and iOS shows an app only the passes its entitlement
covers. `android.capabilities.healthServices` runs a native screen's
`craft.health.startWorkout()`, `pauseWorkout()`, `resumeWorkout()` and
`endWorkout()` through Health Services; it needs `android.minSdk` 30, which
Craft sets when the app leaves it unset. Native passkeys are not offered yet:
Craft's iOS host has them, and a native screen has nothing to call them with
until stx's native runtime does (stacksjs/stx#2151).

The shell's behaviour around the page defaults to a native app's; set only
what should differ: `swipeBack` (`'router'`, the stx router's interactive
swipe, or `'webview'` for WebKit's history swipe), `keyboardAccessory` (off),
`allowsLinkPreview` (off), `disableZoom` (on), `splashMaxSeconds` (3),
`requestTimeoutSeconds` (10), `backgroundRefresh: { enabled, identifier?,
minimumIntervalMinutes? }`and`associatedDomains` (universal links). Leave
`swipeNavigation` unset: WebKit's swipe alongside the router's fights it, and
`buddy build:ios` warns. The Liquid Glass chrome needs iOS 26 at run time;
the default `deploymentTarget` stays, older systems drawing classic bars.

## Runtime API

```ts
import { haptics, keepAwake, location, pushNotifications, share, withNativeFeedback } from '@stacksjs/mobile'

await haptics.selection()
const position = await location.getCurrentPosition({ enableHighAccuracy: true })
await location.startRecording({ enableHighAccuracy: true })
await keepAwake.enable()
const pushToken = await pushNotifications.register()
await share.share({ title: 'Route', url: 'https://example.com/routes/1' })
await withNativeFeedback(() => saveActivity())
```

The runtime is browser-safe. Craft-backed operations use the native bridge;
supported web APIs provide fallback behavior outside a native host. Inside a
native host whose bridge is still loading (an older shell installs it after
the page loads), a call waits for it briefly instead of taking the web path.
Unsupported behavior belongs to each service's contract: some availability
queries return `false`, while permission requests, writes and operations that
must enforce identity may reject. Check the documented capability predicate
and handle typed errors; never treat a missing native method as success or
silently replace a guarded operation with an unguarded fallback.

Other services include the following; browser behavior and native support vary
by operation:

```ts
import { browser, clipboard, confirmAction, contextMenu, db, dialog, files, haptics, orientation, shortcuts, storeKit, symbols, useActionSheet, widgets } from '@stacksjs/mobile'

await dialog.alert({ title: 'Saved' }) // UIAlertController, or an HTML alert
if (await confirmAction({ title: 'Delete this workout?', confirmLabel: 'Delete', destructive: true })) remove()
const id = await useActionSheet()({ actions: [{ id: 'skip', title: 'Skip' }] }) // null when cancelled
await contextMenu.show({ items, anchor }) // UIMenu, or an HTML menu over the blurred page
await browser.open(url, { mode: 'auth', callbackScheme: 'myapp' }) // ASWebAuthenticationSession
await symbols.image('heart.fill') // an SF Symbol as a PNG data URL, cached
await haptics.prepare('impact') // wake the Taptic Engine before a likely tap
```

Also `statusBar`, `chrome` (under-page colour, keyboard accessory),
`refresh` (the native UIRefreshControl), `background.complete`, `clipboard`,
`db` (the app's SQLite), `files` (PDF, screenshot, QR scan, pick, save,
download), `shortcuts` (home screen quick actions), `widgets`,
`orientation`, `auth.signInWithApple` and `storeKit`. The phone's events:
`onAppearance`, `onResume`, `onMemoryWarning`, and `onSilentPush` /
`onBackgroundRefresh`, which tell iOS the work is done when the handler
settles.

For a run or ride, `createRouteRecorder({ location, onUpdate })` starts, pauses,
resumes and stops the native recording, re-attaches to one that outlived the
app (`attach({ expectedId })` with the ID saved in the account's draft), and reports live distance and pace from `routeStats(fixes)`,
which ignores GPS drift, inaccurate fixes and the ground crossed during a pause.
It keeps those numbers incrementally (`createRouteStats().add(fixes)` counts
only fixes newer than the last) and reads with `since`, so a long recording is
not re-summed on every read; a host that ignores `since` is read less often past
an hour of fixes (`routeReadInterval`).
Recorder operations serialize; repeated `stop()` returns the same recording.
Call `dispose()` when the owning page is destroyed to stop polling without
stopping the native recording. Refreshes coalesce and cannot overwrite a final
recording with a stale read. Persist `recordingId` (and `heartRateRecordingId`
when bundled) under the account and workout that started it. Never adopt the
current native slot without its saved ID. Guarded metadata, reads and stop
recover that ID's completed archive even if another recording is now active.
Only after durably checkpointing its result, or committing its discard, call
`location.acknowledgeRecording({ expectedId })` and the matching heart-rate
acknowledgement. A storage failure must retain the native copy. Ownership
operations require support from both the SDK adapter and the native host;
unsupported hosts reject with `RECORDING_OWNERSHIP_UNSUPPORTED`.

For timestamp-based timers use `startSessionClock(now)`,
`pauseSessionClock(clock, now)`, `resumeSessionClock(clock, now)` and
`sessionClockElapsed(clock, now)`; elapsed seconds exclude pauses across sleep.
`typedDistanceKm(text, { defaultUnit: 'km' })` honors labelled kilometre fields,
including zero, decimal commas and explicit `m`/`mi` suffixes. Without the
option the original metres heuristic remains for unlabelled inputs.

## Appearance and navigation

`ios.appearance: 'system'` follows the phone's Light/Dark setting (and the
page's `prefers-color-scheme` with it), with a status bar that reads on either;
`'light'` and `'dark'` pin one. `ios.backgroundColorDark` colours the launch
screen and webview in Dark Mode. An edge swipe goes back through the stx
router's own interactive swipe; WebKit's (`ios.swipeBack: 'webview'`) is only
for an app whose pages are not on the router.

Decide native-only chrome with `await whenNativeMobile()`, not
`isNativeMobile()` at setup: Craft installs its bridge after the page starts.

## Validation

### Capability and lifecycle boundaries

Named imports from `@stacksjs/mobile` are browser-safe and tree-shake the
selected Craft services. Prefer them to reading a module namespace or reaching
through global bridge internals. A native host can exist before its bridge is
ready; service wrappers wait where appropriate, while haptics are deliberately
best-effort so a late response never delays a tap. Check `whenNativeMobile`
when selecting native-only chrome and preserve cleanup from subscriptions.

Capability configuration generates platform entitlements/privacy descriptions;
it does not grant the user permission or prove a capability works on every OS.
Permission denial, revocation, unavailable hardware and web fallback behavior
are ordinary states. Build evidence and a successful native API call on a real
device are different validations. Health/watch, StoreKit, Spotlight, background
refresh and live activity work need their specific device/environment checks.

Route recordings can outlive the web page, so attach to an existing recording
before starting a second. `indoorVerdict(fixes, elapsedS)` and
`typedDistanceKm(input)` are small exported helpers for indoor-workout decisions
and typed distance; they are not an indoor-positioning service.

Before finishing mobile work:

```bash
buddy lint
bun run typecheck:app
buddy test
buddy build:ios
buddy build:android
```

On a Mac with full Xcode selected, compile the generated project for an iOS
Simulator (including embedded extensions and watchOS dependencies) and a
physical-device archive. Compile the Android project with Gradle when Android is
configured. Verify permission prompts, safe-area
layout, deep links, offline/error states, background transitions, and native
feedback on device.

A device search index needs its own device check, because nothing about it is
observable from the generated project: search a record's name from the home
screen, confirm the entry appears and opens that record rather than the last
screen, then make it stop being the person's (leave, unsave, withdraw, sign
out) and confirm it stops being findable.

## Owned ReviewOS application workflows

Use typed `config/workflows.ts` (`WorkflowConfig` from `@stacksjs/types`) and
`buddy workflow:setup` for checks, deployment and native acceptance on owned
ReviewOS runners. Commit the generated `.reviewos/workflows/ci.yml`; verify
its bytes with `buddy workflow:setup --check`. Commands in the config are argv
arrays, including domain-specific build or acceptance hooks. Use `{artifact}`
as a complete argument for the single downloaded simulator archive. Acceptance
runs after upload and download, before signing. Main pipelines finish in order
so a newer backend cannot replace the one undergoing native acceptance.

Configure `release.versionFile` for the tracked JSON version/build manifest and
all native release commands. `buddy release:ios --bump build --wait` then checks
full exact-source workflow execution before changing a version, commits the
metadata and notes, and atomically pushes main with its immutable release tag.
The release pipeline checks the real Git tag before uploading and verifies
tester availability afterward. A failed or pending preflight consumes no build.
Xcode Cloud remains the default when a ReviewOS release is not configured.

Inspect `buddy workflow:runs`, `workflow:show <number>` and
`workflow:artifacts <number>`. These use the public metadata API, with
`REVIEWOS_TOKEN` in CI or the installed ReviewOS CLI's normal login locally.
Never import a forge's private database or keychain implementation into an app.

## Gotchas

- Keep mobile runtime secrets (`DOTENV_PRIVATE_KEY_PRODUCTION`, Apple signing keys) isolated in protected CI environments; never fall back from web env files to native signing env files.
- Phone-width browser captures do not substitute for real Craft iOS/Android device or simulator testing (especially Bluetooth, HealthKit, Apple Watch, Passkeys, and safe-area insets).
- Never import a forge's private database or keychain implementation into an app; use `buddy workflow:runs` / `workflow:show` / `workflow:artifacts` via the public API.

## Disclosed References

Load these reference files only when the task touches their scope:

- [Mobile Native Capabilities and Platform Surfaces](references/native-capabilities.md) - Native screen bindings, device search, Bluetooth heart-rate, Apple Watch, Apple Music, crash reporting, STX components, Android screens, health/watch, fonts, passkeys (Native screen bindings, Device search index, Heart-rate strap (Bluetooth), Apple Watch scheduled workouts, Apple Music (now playing), Signed-out launch gate, Crash reporting (bughq), STX components, Android native screens, Health and watch surfaces, Bundled native fonts, Native passkeys).
