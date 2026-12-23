---
name: stacks-mobile
description: Use for native iOS/Android apps with Craft + stx - mobile config, health, safe areas, haptics. Covers @stacksjs/mobile.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript, Xcode for iOS project generation
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Mobile

Stacks mobile apps share STX views, components, routes, and APIs with the web app. Craft owns the platform project and native bridge; Stacks owns `config/mobile.ts` and build orchestration. Applications own **zero Swift** (generated files under `storage/framework/mobile/` are build output, never app overrides).

## Disclosed References

Load only when your task touches that area:

- [Mobile Config, Splash, Route Recording, and ReviewOS Workflows](references/config-and-workflows.md) - `splash`, `ios.appShortcuts`, `nativeScreenConstraints`, `remoteSiteSelection`, `notificationAttachments`/`shakeGesture`/`wallet`/`healthServices`, `createRouteRecorder` ownership/checkpointing, and ReviewOS CI/TestFlight release commands.
- [Mobile Native Capabilities and Platform Surfaces](references/native-capabilities.md) - native screen bindings, device search, Bluetooth HR, Apple Watch, Apple Music, BugHQ crash reporting, Android screens, fonts, and passkeys.

## Key Paths

- App config & runtime: `config/mobile.ts`, `storage/framework/core/mobile/src/`
- Build actions & reusable components: `storage/framework/core/actions/src/build/{ios,android}.ts`, `storage/framework/defaults/resources/components/Native*.stx`
- Generated project output (gitignored): `storage/framework/mobile/{ios,android}/`
- Simulator test harness (Bun-only, never import in browser): `@stacksjs/mobile/testing` (`prepareIosSimulatorDriver`, `serializeSimulatorSteps`, `createNativeMutationValidator`, `restoreIosShell`)

## Build Commands

```bash
buddy setup:ios                     # install Pantry-pinned XcodeGen (never PATH xcodegen)
buddy build:mobile                  # build iOS + Android
buddy build:ios                     # generate/compile iOS project
buddy build:android                 # generate/compile Android project
```

- For local Craft development: `CRAFT_IOS_SRC=/abs/path/to/craft/packages/ios/src/index.ts buddy build:ios` (or `CRAFT_ANDROID_SRC=...`).
- `STACKS_IOS_SKIP_XCODEGEN=1` and `STACKS_ANDROID_SKIP_GRADLE=1` are for source-level CI/tests only.

## Configuration (`config/mobile.ts`)

```ts
import type { MobileConfig } from '@stacksjs/types'

export default {
  ios: {
    renderer: 'native',              // 'native' (Craft controls, no WebView) | 'web'
    nativeScreens: { '/m/': 'Home' },
    nativeScreensDir: 'resources/components',
    appName: 'My App',
    bundleId: 'com.example.app',
    url: 'https://example.com',      // API & fallback origin for native renderer
    deploymentTarget: '16.0',
    orientations: ['portrait'],
    urlSchemes: ['myapp'],
    capabilities: { haptics: true, share: true, geolocation: true, secureStorage: true },
  },
  android: {
    renderer: 'native',
    nativeScreens: { '/m/': 'Home' },
    nativeScreensDir: 'resources/components',
    appName: 'My App',
    packageName: 'com.example.app',
    url: 'https://example.com',
    capabilities: { haptics: true, share: true, geolocation: true, secureStorage: true },
  },
} satisfies MobileConfig
```

## Runtime API (`@stacksjs/mobile`)

Named imports are browser-safe and fall back gracefully outside Craft (waiting briefly if the native bridge is still attaching):

```ts
import { confirmAction, dialog, haptics, keepAwake, location, pushNotifications, share, whenNativeMobile, withNativeFeedback } from '@stacksjs/mobile'

const isNative = await whenNativeMobile() // use this, NOT synchronous isNativeMobile() at setup
await haptics.selection()
const pos = await location.getCurrentPosition({ enableHighAccuracy: true })
await keepAwake.enable()
await withNativeFeedback(() => saveActivity())
```

Additional services: `browser` (`ASWebAuthenticationSession`), `clipboard`, `contextMenu`, `db`, `files`, `orientation`, `shortcuts`, `storeKit`, `symbols` (SF Symbols), `useActionSheet`, `widgets`, `statusBar`, `chrome`, `refresh`, `auth.signInWithApple`, plus lifecycle listeners (`onAppearance`, `onResume`, `onMemoryWarning`, `onSilentPush`, `onBackgroundRefresh`).

## Verification Checklist

```bash
buddy lint && bun run typecheck:app && buddy test && buddy build:ios && buddy build:android
```

## Gotchas

- **Check STX compiled IR before blaming Craft's Swift flex engine:** wrong native layout frequently comes from STX's class/style compiler output rather than Craft's native layout engine.
- **Use `await whenNativeMobile()` for native-only chrome:** Craft injects its bridge after initial page setup, so synchronous `isNativeMobile()` at module/setup time can return `false`.
- **Keep mobile secrets isolated:** never fall back from web `.env` files to native Apple/Google signing secrets.
- **Browser width emulation does not verify native behavior:** test Bluetooth, HealthKit, Watch, Passkeys, Spotlight/device search, and safe-area insets on a real simulator or device.
- **Attach to existing recordings before starting a new one:** native GPS recordings outlive page teardowns (see [references/config-and-workflows.md](references/config-and-workflows.md)).
- **Safari simulator bfcache:** `simctl openurl` on an already-open URL can restore a cached page; verify fresh navigation when checking fixes.
