---
name: stacks-desktop
description: Use for desktop apps - Craft native windows, menu-bar apps, WKWebView, MapKit, launchers, notarization, auto-updates, App Store. Covers @stacksjs/desktop-build.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Desktop

## Key Paths
- Core package: `storage/framework/core/desktop/src/`
- Web view apps: `webview-agent.ts`, `webview-launcher.ts`, `webview-app.ts`; updates: `updater.ts`, `update-signing.ts`, `update-feed.ts`, `update-install.ts`
- Build and release actions: `storage/framework/core/actions/src/build/desktop-webview.ts`, `desktop-release.ts`
- Native macOS apps: `macos-app.ts`, `macos-bundle.ts`, `macos-release.ts`; actions `build/desktop-macos.ts`, `build/dmg-macos.ts`, `build/desktop-release-macos.ts` (publishing shared with web view apps in `build/desktop-release-shared.ts`)
- Update feed: `storage/framework/defaults/app/Actions/Desktop/UpdateFeedAction.ts`, `defaults/routes/desktop-updates.ts`
- Source: `storage/framework/core/desktop/src/index.ts`
- System tray views: `storage/framework/defaults/views/system-tray/`
- System tray layouts: `storage/framework/defaults/resources/layouts/`
- Build/host package: `@stacksjs/desktop-build`
- Browser bridge package: `@stacksjs/desktop/browser` (from the STX ecosystem)

## Runtime

For offline native projects (`stacks.type: native`), Buddy compiles the app and
Pantry owns runtime provisioning and distribution. Declare immutable runtime
pins, entitlements, native checks and publishing targets in `pantry.json.native`.
Buddy uses `ts-pantry/native` to provision Craft with its locked compiler and
first-party pins and to prepare signing inputs. Keep `craft.config.ts` for app
metadata and UI. Do not scaffold app-specific runtime scripts, entitlement XML,
keychain scripts, notarization commands or store-upload workflows. Use Pantry's
versioned `.github/workflows/native-app.yml` reusable workflow for checks and
releases. New/adopted native apps also use Buddy-encrypted `.env.production`,
with `.env.keys` ignored and only `DOTENV_PRIVATE_KEY_PRODUCTION` passed to
release Actions. Native `buddy release --bump patch|minor|major` delegates
qualification and versioning to Pantry; the tag invokes its delivery workflow.
`CRAFT_BIN` remains a local development override; release pipelines
require the declared immutable runtime.

Stacks desktop applications use the native [Craft](https://github.com/home-lang/craft)
runtime. `buddy dev:desktop` hosts the dashboard/application and opens it in a
Craft window. `buddy build:desktop` compiles a small Stacks launcher and places
the launcher, pinned Craft runtime, manifest, provenance, and checksums in
`storage/framework/desktop-dist`.

Craft is normally installed through pantry and resolved from PATH. Set
`CRAFT_BIN` to an explicit compiled native binary in CI or local Craft
development. When testing local SDK source as well, set `CRAFT_SDK_SRC` to its
`src/index.ts` entry. Set `STACKS_NO_NATIVE=1` only when a deliberately web-only
dashboard process is required, such as headless browser QA. A missing
`CRAFT_BIN` is an error and is never treated as a headless flag.

Native development windows load the dashboard through its loopback HTTP
origin. Keep pretty HTTPS domains for browser access. WKWebView does not assume
that a developer's local certificate authority is trusted, and a failed TLS
navigation otherwise appears as a blank native window.

## API

Two packages carry "desktop" in their name. `@stacksjs/desktop-build` (this
repo, `storage/framework/core/desktop`) holds the build and launch helpers
below. `@stacksjs/desktop` (the stx repo) wraps the Craft bridge for code
running inside the window; import it from `@stacksjs/desktop/browser` there,
since its root entry also carries host-side modules that pull in Node builtins
and fail a browser bundle. Attic (`~/Code/Apps/attic`) uses it for native
menus, context menus and alerts.

```typescript
import { openDevWindow } from '@stacksjs/desktop-build'
import type { Desktop, OpenDevWindowOptions } from '@stacksjs/desktop-build'

interface OpenDevWindowOptions {
  title?: string
  width?: number
  height?: number
  darkMode?: boolean
  hotReload?: boolean
  nativeSidebar?: boolean
  sidebarWidth?: number
  sidebarConfig?: unknown
}

async function openDevWindow(port: number, options?: OpenDevWindowOptions): Promise<boolean>
```

### Desktop Interface

```typescript
interface Desktop {
  app: unknown
  core: unknown
  dpi: unknown
  event: unknown
  image: unknown
  menu: unknown
  mocks: unknown
  path: unknown
  tray: unknown
  webview: unknown
  webviewWindow: unknown
  window: unknown
}
```

## Disclosed References

Load these reference files only when the task touches their scope:

- [Desktop WebView Agents, CLI, and Mac App Store Distribution](references/webview-and-distribution.md) - Local webview agent architecture, desktop CLI commands, Mac App Store delivery, and Apple signing config (Web view apps on a local agent (`desktop.webview`), CLI Commands, Mac App Store, Required Apple configuration).
- [Local Launchers, Helper Processes, and Native macOS Config](references/native-macos-and-launchers.md) - Owning the local launcher, single-binary helper processes, and config/desktop.ts native macOS options (Local-first apps: owning the launcher, Helper processes: one binary, not three, Native macOS apps (`config/desktop.ts`)).

## Gotchas
- Configure build identity and browser UI separately; the host build package is
  not a browser-safe native API import. Verify bridge readiness inside the
  actual Craft window before enabling native-only flows.
- Probe results describe the recorded host/runtime version. A successful
  packaging command is not evidence of input/audio/graphics capability parity.
- App Store packaging runs on macOS with Xcode command-line tools.
- The embedded Craft runtime must inherit the parent App Sandbox.
- A Mac App Distribution identity and Mac Installer Distribution identity serve different signing steps.
- `buddy desktop:apple` unifies App Store Connect env fallbacks and auto-discovers `AuthKey_*.p8` files.
- Fixed-port macOS webview agents write a loopback `apiUrl` in `craft-app.json` so native windows always reach the local server cleanly; Dock/menu bar presence and open-at-login are configurable in dashboard/desktop settings.
- The provisioning profile must match the team ID, bundle ID, and requested entitlements.
- App Store upload is not notarization. Outside-Store distribution uses Developer ID signing and notarization instead.
- A Store build number is immutable. Retry upload with the same signed artifact; rebuild with a new number only when the binary changes.
