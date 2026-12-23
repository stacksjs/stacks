# Mobile Config, Splash, Route Recording, and ReviewOS Native Workflows

Deep reference for `stacks-mobile`. Load when configuring launch splash screens, `ios.appShortcuts`, `nativeScreenConstraints`, `remoteSiteSelection`, capability flags (`notificationAttachments`, `shakeGesture`, `wallet`, `healthServices`), `createRouteRecorder` ownership/checkpointing, or ReviewOS native CI/TestFlight pipelines.

## Table of Contents

- [Launch screens (`ios.splash` / `android.splash`)](#launch-screens-iossplash--androidsplash)
- [App shortcuts, route constraints, and web renderer modes](#app-shortcuts-route-constraints-and-web-renderer-modes)
- [Capabilities and shell options](#capabilities-and-shell-options)
- [Route recording ownership and session clocks](#route-recording-ownership-and-session-clocks)
- [Owned ReviewOS application workflows](#owned-reviewos-application-workflows)

## Launch screens (`ios.splash` / `android.splash`)

`buddy build:ios` and `build:android` generate launch splashes automatically via `generateMobileSplash` (`@stacksjs/image`) into `storage/framework/mobile/splash/<platform>`:

```ts
splash: {
  logo: 'public/logo.svg', // default appIcon
  logoDark: 'public/logo-dark.svg',
  text: 'My App', font: 'resources/fonts/Barlow-Regular.ttf', uppercase: true,
  accent: '#dd0f15',       // default ios.tintColor; false for none
  size: 96,                // optical size in points (never full-bleed cropped)
  shape: 'none',           // 'rounded' | 'circle'
}
```

- `ios.splash.image` / `imageDark` (iOS-only) uses a hand-made PNG/PDF/SVG as-is; `splash: false` shows only `backgroundColor` / `backgroundColorDark`. Requires `craft-native >= 0.0.443`.

## App shortcuts, route constraints, and web renderer modes

- **`ios.appShortcuts` (Craft >= 0.0.237):** Siri/Spotlight App Intents + quick actions (`{ id, title, subtitle?, symbol, url, phrases: ['... {app}'] }`; register the scheme in `ios.urlSchemes`). Never write an app-local Swift generator.
- **`nativeScreenConstraints`:** exclude website paths from parameterized routes on both platforms (`{ '/:username': { username: { pattern: '[a-z]+', exclude: ['terms'], normalize: 'lowercase' } } }`). Use `matchNativePath` from `craft-native/mobile` in app code rather than copying the matcher.
- **Web renderer sources (`renderer: 'web'`):** `url` (remote SSR app), `webAssets` (bundled static dir with `index.html`), `fallbackWebAssets` (cold-start offline fallback paired with `url`), or `ios.remoteSiteSelection` (iOS 17+ user-chosen workspace URL verified via `verificationPath` + `expectedJSON`, isolated WebKit profile, no native bridge).

## Capabilities and shell options

Enable only capabilities the app uses (Craft emits entitlements and iOS privacy strings):

- **Permission prompts in the app's words:** `ios.usageDescriptions: { NSCameraUsageDescription: '...' }` replaces Craft's generic sentence (App Review rejects vague ones). Translate with `ios.localizedUsageDescriptions: { de: { NSCameraUsageDescription: '...' } }`, which becomes `de.lproj/InfoPlist.strings`.
- `ios.capabilities.notificationAttachments` (Craft >= 0.0.464, requires `pushNotifications: true`): generates `<AppName>NotificationService.appex` (`<bundleId>.notificationservice`, needs its own profile or automatic signing).
- `capabilities.shakeGesture` (Craft >= 0.0.435): emits Craft `shake` event with `force` in g.
- `capabilities.wallet`: `craft.wallet.add({ data | url })` (`.pkpass` on iOS, Google Wallet URL on Android; `has()` not yet supported on iOS).
- `android.capabilities.healthServices`: workout lifecycle via Health Services (sets `android.minSdk >= 30`).
- **Shell defaults:** `swipeBack: 'router'` (leave `swipeNavigation` unset so WebKit swipe does not fight the stx router), `keyboardAccessory`, `allowsLinkPreview`, `disableZoom`, `splashMaxSeconds: 3`, `requestTimeoutSeconds: 10`, `backgroundRefresh`, `associatedDomains`, `ios.appearance: 'system' | 'light' | 'dark'`.

## Route recording ownership and session clocks

- `createRouteRecorder({ location, onUpdate })`: manages native GPS recording that outlives the page. Persist `recordingId` (and `heartRateRecordingId`) on the user's draft and re-attach with `attach({ expectedId })` (never blindly adopt the active native slot).
- Call `dispose()` on page teardown to stop polling without stopping native recording. Call `location.acknowledgeRecording({ expectedId })` ONLY after durably saving or discarding the result (unsupported hosts reject with `RECORDING_OWNERSHIP_UNSUPPORTED`).
- Incremental stats: `routeStats(fixes)` / `createRouteStats().add(fixes)` filter GPS drift and paused intervals.
- Timers & distance: `startSessionClock` / `pauseSessionClock` / `resumeSessionClock` / `sessionClockElapsed`, `indoorVerdict(fixes, elapsedS)`, `typedDistanceKm(text, { defaultUnit: 'km' })`.

## Owned ReviewOS application workflows

- Configure `config/workflows.ts` (`WorkflowConfig`) and run `buddy workflow:setup [--check]` to generate/verify `.reviewos/workflows/ci.yml`. Use `{artifact}` as a complete argv item for the simulator archive; acceptance runs before signing.
- Set `release.versionFile` for native release tracking; `buddy release:ios --bump build --wait` verifies exact-source CI before bumping, commits, and pushes main + tag atomically (native apps ship as `1.0.0` + incrementing build number, never semver patch bumps for TestFlight).
- Inspect runs via `buddy workflow:runs`, `workflow:show <n>`, `workflow:artifacts <n>` (`REVIEWOS_TOKEN` in CI or ReviewOS CLI login locally). Never import a forge's private DB/keychain code.
