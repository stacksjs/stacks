import type { MobilePrivacyManifest } from './mobile'

/**
 * `config/desktop.ts`: the desktop apps a Stacks project builds, the way
 * `config/mobile.ts` declares its phone apps. Two kinds: `macos`, a native
 * macOS app whose stx screens are drawn by Craft's AppKit host (no web view),
 * signed and packaged by `buddy build:desktop` and
 * `buddy desktop:apple:package`; and `webview`, a web view window on a local
 * agent that runs on macOS, Windows and Linux.
 *
 * ```ts
 * export default {
 *   macos: {
 *     appName: 'Library',
 *     bundleId: 'com.example.library',
 *     teamId: 'ABCDE12345',
 *     url: env.DESKTOP_API_URL ?? 'http://127.0.0.1:3000',
 *     nativeScreens: ['Main', 'Settings'],
 *     shareStorage: { auth_token: 'auth.token' },
 *   },
 * } satisfies DesktopConfig
 * ```
 *
 * A local-first app (a browser, an inbox) runs its API inside the app instead
 * of talking to a hosted one: `agent: true` starts the project's routes on
 * 127.0.0.1 and points the host at them (`buddy new <name> --desktop`
 * scaffolds that).
 */
export interface DesktopConfig {
  /** Shared display name inherited by `macos` and `webview` when omitted. Inferred from `APP_NAME` or `package.json`. */
  appName?: string
  /** Shared reverse-DNS identifier (for example `org.example.app`) inherited by `macos.bundleId` and `webview.appId`. */
  bundleId?: string
  /** Shared Apple Developer team ID inherited by `macos.teamId` and `webview.appStore.teamId` (falls back to `APPLE_TEAM_ID`). */
  teamId?: string
  /** Shared macOS LSApplicationCategoryType inherited by `macos.category` and `webview.macos.category`. */
  category?: string
  /** Shared marketing version inherited by `macos.version` and `webview.version` (falls back to `package.json`). */
  version?: string
  /** Shared hosted site URL or homepage inherited by `macos.url`, `webview.homepage`, and inferred `updates.feedUrl`. */
  url?: string
  /** Shared 1024px app icon path inherited by `macos.icon` and `webview.icon` (probed from conventional paths when omitted). */
  icon?: string
  /** Shared custom URL schemes inherited by `macos.urlSchemes` and `webview.urlSchemes`. */
  urlSchemes?: string[]
  /** Shared Ed25519 in-app updater settings inherited by `macos.updates` and `webview.updates`. */
  updates?: DesktopUpdatesConfig
  /** Shared Apple privacy manifest inherited by `macos.privacy`. */
  privacy?: MobilePrivacyManifest
  macos?: MacosDesktopConfig
  /** Package a local app with the conventional app/Desktop/launcher.ts entry. */
  launcher?: DesktopLauncherConfig
  /**
   * A web view window on a local agent, the same on macOS, Windows and Linux:
   * the app's executable is a compiled Bun agent on 127.0.0.1 that serves the
   * project's stx views and its own request handling, and opens a Craft web
   * view window on itself. Everything process-shaped (child processes, files,
   * secrets) lives in the agent; the page only talks to it over loopback.
   *
   * ```ts
   * export default {
   *   webview: {
   *     appName: 'Fettler',
   *     appId: 'org.fettler.app',
   *     window: { width: 1280, height: 800 },
   *     agent: { entry: 'app/Desktop/Agent.ts', views: 'resources/desktop' },
   *     updates: { feedUrl: 'https://fettler.org/api/updates', publicKeys: { main: 'ed25519-public:...' } },
   *   },
   * } satisfies DesktopConfig
   * ```
   *
   * When both `webview` and `macos` are declared, `buddy dev:desktop`,
   * `buddy build:desktop` and `buddy release:desktop` run the web view app;
   * `--native` picks the AppKit one.
   */
  webview?: WebviewDesktopConfig
}

/** Bundled inputs for the project-owned launcher. */
export interface DesktopLauncherConfig {
  appName: string
  bundleId: string
  /**
   * What runs the launcher. `bun` compiles it into a copy of Bun. `home` ships
   * the smaller Home runtime unmodified, with the launcher as a compressed
   * script in the app's resources. `DESKTOP_RUNTIME` overrides it. Default: `bun`.
   */
  runtime?: 'bun' | 'home'
  views?: {
    /** URL prefixes to ship, such as ['/app']. Their referenced assets are included. */
    routes: string[]
    /** Project-relative directory of browser TypeScript entry points. */
    clientScripts?: string
    /** Build-time values used by the desktop templates. */
    env?: Record<string, string>
  }
  /** Generate SQLite migrations from the app models and ship them under Resources/migrations. */
  sqliteMigrations?: boolean
  /** Additional named files in the app's Resources directory. */
  resources?: Record<string, string>
  /** Native installer artwork and positions, in Finder points. */
  dmg?: {
    background: string
    width: number
    height: number
    iconSize: number
    appPosition: [x: number, y: number]
    applicationsPosition: [x: number, y: number]
    format?: 'UDZO' | 'ULMO'
  }
  /** Generate the Craft updater's update.json for the direct GitHub release. */
  githubUpdates?: string
  /** Run the project's launcher as the backend of Craft's sandboxed Store host. */
  appStore?: {
    teamId?: string
    version?: string
    minimumSystemVersion?: string
    category?: string
    icon?: string
    /** A custom Store runtime. Default: craft-app-store alongside the project's Craft runtime. */
    runtime?: string
    /** The bundled backend listens on 127.0.0.1 for the app's web view. */
    networkServer?: boolean
    /** Let the user choose files or folders for reading and writing. */
    userSelectedFiles?: boolean
  }
}

/** A build target: a Node platform id and architecture, as `process.platform`-`process.arch`. */
export type DesktopTargetName = 'darwin-arm64' | 'darwin-x64' | 'linux-x64' | 'linux-arm64' | 'win32-x64' | 'win32-arm64'

export interface WebviewWindowConfig {
  /** The window's title. Default: the app's name. */
  title?: string
  /** The window's first size, in points. Default 1280 by 800. */
  width?: number
  height?: number
  /** Start in dark (`true`) or light (`false`) appearance; unset follows the system. */
  darkMode?: boolean
  /** Allow the web inspector in a built app. Default `false`; `buddy dev:desktop` always allows it. */
  devtools?: boolean
  /** Hide the title bar and let the page draw under it. */
  titlebarHidden?: boolean
  /** Persist window frame geometry across launches on supported platforms (e.g. macOS `--frame-autosave`). */
  frameAutosave?: string
  /** On macOS, keep the app and its agent running after the last window closes. Unset uses Craft's default. */
  keepRunning?: boolean
  /** Extra flags for the Craft binary, passed through as written (`['--frame-autosave', 'main']`). */
  arguments?: string[]
}

export interface WebviewAgentConfig {
  /**
   * The module that handles the agent's own requests, relative to the project
   * root. Its default export is `(request, context) => Response | undefined`
   * (undefined falls through to the views), or an object with `fetch` and
   * optional `start`, `secondInstance` and `stop` hooks. It is compiled into
   * the built app. Default `app/Desktop/Agent.ts`, when it exists.
   */
  entry?: string
  /** The port to try first; the last port used, then any free port, after it. */
  port?: number
  /**
   * The stx views the window opens, relative to the project root. `buddy
   * dev:desktop` serves them live through stx; `buddy build:desktop` builds
   * them to static pages the compiled agent serves. Default `resources/desktop`.
   */
  views?: string
  /** stx component directories for those views, searched in order. */
  components?: string[]
  /** The page the window opens. Default `/`. */
  startPath?: string
  /** Paths (prefixes ending in `/`, or exact) served without the session cookie: a bearer-token API for another tool. Default none. */
  publicPaths?: string[]
  /**
   * Serve the project's own routes from the agent: the route files
   * `app/Routes.ts` registers, the actions they name by string, and every
   * middleware, compiled into the app so they work wherever it is installed.
   * They answer after `entry`; a path no route matches goes on to the views.
   * Default `false` (stacksjs/stacks#3368).
   */
  appRoutes?: boolean
  /**
   * Give the app its own SQLite database, in its data directory
   * (`database.sqlite` by default), and bring it up to date at every launch before the
   * agent module loads: the migrations `buddy migrate` applies are compiled
   * in, a backup is taken first, a database a newer version changed is
   * refused, and a failure is undone. `DB_CONNECTION` and `DB_DATABASE_PATH`
   * point the app at it. Default `false` (stacksjs/stacks#3368).
   */
  database?: boolean | {
    filename?: string
    /**
     * Initialize Stacks' managed auth tables after numbered migrations and
     * config load, before importing the agent. Default `false`.
     */
    auth?: boolean
    /**
     * The folder of migrations this database is built from, relative to the
     * project root, for a project whose site and desktop app keep different
     * tables. Its schema dump, if any, is `schema/sqlite-schema.sql` inside
     * it. Fill it with `DB_MIGRATIONS_PATH` and `DB_SCHEMA_PATH` set to the
     * same places. Default `database/migrations`, the site's own.
     */
    migrations?: string
  }
  /** A module whose default function prepares the workspace before migrations and config load. */
  prepare?: string
  /**
   * Modules the agent can run in a process of their own, by name, relative to
   * the project root: `{ engine: 'app/Desktop/Engine.ts' }`. Each is compiled
   * into the app and its default export is a function. Start one with
   * `spawnAgentProcess('engine')` from `@stacksjs/desktop-build/agent-process`;
   * the app's own executable runs it, so nothing else has to be installed. For
   * work that must be stoppable or may run out of memory without taking the
   * window with it. Default none.
   */
  processes?: Record<string, string>
  /**
   * Compile the project's `config/*.ts` into the app, so it runs on its own
   * config wherever it is installed rather than the framework defaults. The
   * app logs which config it booted with, and a file that throws stops the
   * start. Default `false` (stacksjs/stacks#3368).
   */
  config?: boolean
  /**
   * Runtime for the packaged webview agent.
   * - `'bun'` (default): compiles the agent and views with Bun.
   * - `'home'`: packages standalone macOS agents on the unified Home runtime +
   *   zstd level-19 launcher bundle + precompressed static views.
   * - `'native'`: compiles a ~65 KB native macOS Mach-O loopback static-views
   *   launcher (Foundation + libz, zero JIT entitlements), cutting installed
   *   `.app` size dramatically for static-view desktop apps.
   * Can also be overridden per build with `DESKTOP_RUNTIME=native|home|bun`.
   */
  runtime?: 'bun' | 'home' | 'native'
  /**
   * Optional declarative loopback routes served by the `'native'` static-views
   * launcher (health check, safe URL reachability probe, static JSON routes,
   * static file aliases with fallback JSON, and redirects).
   */
  native?: WebviewNativeAgentConfig
}

export interface WebviewNativeAgentConfig {
  /** Built-in `GET /api/desktop/health` endpoint. Default `true`. */
  health?: boolean
  /** Built-in `GET /api/desktop/probe?url=...` safe HTTP reachability probe. Default `false`. */
  probe?: boolean
  /** Static JSON responses served on exact loopback `GET` paths. */
  jsonRoutes?: Record<string, unknown>
  /** Static file aliases under `views/` (transparently supporting `.gz`) with optional fallback JSON. */
  fileAliases?: Record<string, { path: string, fallbackJson?: unknown }>
  /** Loopback `302` redirects for exact `GET` paths. */
  redirects?: Record<string, string>
}

/**
 * In-app updates of a desktop app, the same for a web view app
 * (`webview.updates`) and a native macOS one (`macos.updates`): where the app
 * asks, which keys it trusts, and where `buddy release:desktop` publishes.
 */
export interface DesktopUpdatesConfig {
  /**
   * Where the app asks for updates. `/{platform}/{arch}` is appended, so
   * `https://example.com/api/updates` is asked as `.../api/updates/darwin/arm64`.
   * When omitted on a config that declares `url` or `homepage`, inferred as
   * `<origin>/api/updates`.
   */
  feedUrl?: string
  /**
   * The Ed25519 public keys the app trusts, by key id (`buddy
   * desktop:update:keypair` prints one). Compiled into the app; the private
   * half signs manifests in `buddy release:desktop` and never ships.
   */
  publicKeys: Record<string, string>
  /** Release channel. Default `stable`. */
  channel?: string
  /** The `@stacksjs/storage` disk `buddy release:desktop` publishes to and the feed action reads from. Default: the default disk. */
  disk?: string
  /** The folder on that disk. Default `desktop-updates`. */
  prefix?: string
  /**
   * The public base URL of a bucket or CDN that serves the disk: artifacts are
   * downloaded from `<artifactBaseUrl>/<prefix>/<channel>/<platform>-<arch>/<version>/<file>`.
   * Unset, they are downloaded through the app's own server, from the route
   * beside the feed (`<feedUrl>/files/<channel>/<platform>-<arch>/<version>/<file>`),
   * which streams from any disk, the private local one included.
   */
  artifactBaseUrl?: string
  /** Check on launch and then this often, in hours. Default 24; 0 turns the automatic check off. */
  checkEveryHours?: number
}

/** `webview.updates`. The same shape as `macos.updates`; kept under its first name. */
export type WebviewUpdatesConfig = DesktopUpdatesConfig

export interface WebviewDesktopConfig {
  /** The name people see: the window, the bundle, the installer. Inherited from `DesktopConfig.appName` or inferred from `APP_NAME` / `package.json`. */
  appName?: string
  /**
   * Reverse-DNS identity (`org.example.app`): the bundle identifier on macOS,
   * the desktop file and package id on Linux, and what makes a second launch
   * find the first on every platform. Inherited from `DesktopConfig.bundleId`
   * or inferred from `homepage` / `url` / `package.json`.
   */
  appId?: string
  /** Defaults to the project's package.json version. */
  version?: string
  /**
   * Build number: `CFBundleVersion` on macOS, one to three dot-separated
   * integers. Defaults to `DESKTOP_BUILD_NUMBER`, then the version, so two
   * builds of one version can be told apart when a release sets it.
   */
  buildNumber?: string
  /** One sentence, for installers and package metadata. */
  description?: string
  /** The person or company named as publisher (MSI manufacturer, package maintainer). */
  publisher?: string
  homepage?: string
  /** A 1024 pixel square PNG; the build makes each platform's icon from it. */
  icon?: string
  window?: WebviewWindowConfig
  agent?: WebviewAgentConfig
  /** Schemes that open the app (`['fettler']` for `fettler://...`). A link is forwarded to the running instance. */
  urlSchemes?: string[]
  updates?: WebviewUpdatesConfig
  /**
   * The Craft web view binary for each target, relative to the project root.
   * The build machine's own target falls back to `CRAFT_BIN`, then `craft` on
   * PATH. For any other target a path here or in
   * `CRAFT_BIN_<PLATFORM>_<ARCH>` (`CRAFT_BIN_LINUX_X64`) wins; without one
   * the build fetches the runtime Craft published for the installed
   * `craft-native` version, verified against that release's checksum
   * manifest, into `storage/framework/desktop/runtimes/<target>/`.
   */
  runtime?: Partial<Record<DesktopTargetName, string>>
  macos?: {
    /** Defaults to `appId`. */
    bundleId?: string
    /** `LSMinimumSystemVersion`. Default `13.0`. */
    minimumSystemVersion?: string
    /** `LSApplicationCategoryType`. Default `public.app-category.developer-tools`. */
    category?: string
    /** Entitlements added to the hardened-runtime defaults, by their full key. */
    entitlements?: Record<string, boolean | string | string[]>
    usageDescriptions?: Record<string, string>
    /** Extra `Info.plist` keys. The keys the build owns are ignored. */
    infoPlist?: Record<string, unknown>
  }
  /**
   * The Mac App Store build of this app (`buddy desktop:apple publish`): the
   * same bundle, sandboxed, without the in-app updater (the Store updates
   * it), signed for distribution and uploaded to App Store Connect.
   *
   * ```ts
   * appStore: { teamId: 'ABCDE12345', testflightGroups: ['Internal Testers'], testers: ['me@example.com'] }
   * ```
   */
  appStore?: WebviewAppStoreConfig
  windows?: {
    /** Build an MSI installer (requires WiX v3 or v4). Default `true`. */
    msi?: boolean
    /** Build a portable ZIP archive. Default `true`. */
    zip?: boolean
    /**
     * Extra files installed beside the executable, relative to the project root.
     * `WebView2Loader.dll` needs no entry: it is taken from beside the Craft runtime.
     */
    additionalFiles?: string[]
    /** A `.pfx` code-signing certificate; its password comes from `DESKTOP_WINDOWS_CERTIFICATE_PASSWORD`. Unsigned without it. */
    certificatePath?: string
  }
  linux?: {
    /** Explicit lowercase package/binary slug (defaults to the app's slug). */
    packageName?: string
    /** Build a Linux AppImage bundle. Default `true`. */
    appImage?: boolean
    /** Build a Debian/Ubuntu `.deb` package. Default `true`. */
    deb?: boolean
    /** Build a Fedora/RHEL `.rpm` package. Default `true`. */
    rpm?: boolean
    /** Freedesktop categories. Default `['Development']`. */
    categories?: string[]
    debDependencies?: string[]
    rpmDependencies?: string[]
  }
  /** Where builds go, relative to the project root. Default `storage/framework/desktop/webview`. */
  output?: string
}

/** `webview.appStore`: what the Mac App Store build adds to the web view app. */
export interface WebviewAppStoreConfig {
  /** The Apple Developer team (10 characters); not a secret, it is in every signed bundle. */
  teamId?: string
  /**
   * The Store build's bundle identifier, when it differs from the direct
   * build's (`macos.bundleId`, then `appId`): the App Store Connect record's.
   */
  bundleId?: string
  /** Marketing version for the Store. Default: the app's version. */
  version?: string
  /**
   * Entitlements added to the sandbox defaults (`app-sandbox`, `network.client`,
   * `network.server` for the loopback agent, and the JIT a compiled Bun agent needs).
   */
  entitlements?: Record<string, boolean | string | string[]>
  /** The TestFlight groups every uploaded build goes to. A missing group is created as an internal one. */
  testflightGroups?: string[]
  /**
   * People invited to test every build, by the email of their Apple account,
   * added to the first of `testflightGroups`. An internal group takes only
   * App Store Connect users of the team.
   */
  testers?: string[]
}

export interface MacosSplashConfig {
  /**
   * Hold the launch splash until the initial screen calls `craft.splash.hide()`,
   * capped at `maxSeconds` from launch so the window never stays stuck.
   */
  waitsForReady?: boolean
  /** Maximum seconds the launch splash may remain visible. Must be a positive number. */
  maxSeconds?: number
  /** Brand mark or lockup asset path shown on the launch splash. */
  image?: string
  /** Dark-mode variant of `image`. */
  imageDark?: string
  /** Launch splash background colour (`#RRGGBB`), when distinct from the main window. */
  background?: string
  /** Dark-mode launch splash background colour (`#RRGGBB`). */
  backgroundDark?: string
  /** Native screen names from `macos.nativeScreens` to preload during the launch splash. */
  preloadScreens?: string[]
}

export interface MacosPrewarmWindowConfig {
  /**
   * Secondary window identifier used by `craft.desktop.openWindow({ name, ... })`
   * (for example `'settings'`). Defaults to the lowercased `screen` name.
   * Must not be `'main'`, which the host prepares automatically.
   */
  name?: string
  /** Native screen name from `macos.nativeScreens` to warm up ahead of time. */
  screen: string
  /** Optional route path or screen name passed to the prewarmed window. Defaults to `screen`. */
  route?: string
  /** Optional window title for the prewarmed window. */
  title?: string
  /** Optional initial width in points. */
  width?: number
  /** Optional initial height in points. */
  height?: number
  /** Optional minimum width in points. */
  minWidth?: number
  /** Optional minimum height in points. */
  minHeight?: number
  /** Optional window titlebar style (`'standard'` or `'transparent'`). */
  titlebarStyle?: 'standard' | 'transparent'
  /** Optional traffic-light offset `[x, y]` in points from the window's top-left. */
  trafficLights?: [number, number]
  /** Optional parameters passed to the screen on boot. */
  params?: Record<string, unknown>
  /**
   * Keep the secondary window's runtime alive when closed (hiding it with
   * `orderOut` instead of disposing), so repeat opens are instantaneous.
   * Default `true` unless `closeBehavior` is `'dispose'`.
   */
  keepAlive?: boolean
  /**
   * What happens when the user closes the secondary window: `'hide'` keeps the
   * prewarmed runtime reusable, while `'dispose'` tears it down on close.
   * Defaults to `'hide'` when `keepAlive !== false`.
   */
  closeBehavior?: 'hide' | 'dispose'
  /**
   * When to start the hidden secondary window runtime:
   * - `'splash'` (default): alongside `prepareMainScreen()` while the launch splash plays.
   * - `'idle'`: after the main window has drawn its first frame.
   */
  when?: 'splash' | 'idle'
}

export interface MacosWindowConfig {
  /** Points; the main window's first size. */
  width?: number
  height?: number
  minWidth?: number
  minHeight?: number
  /** `transparent` hides the title and lets content run under the title bar. */
  titlebarStyle?: 'standard' | 'transparent'
  /**
   * Where the close button's top-left corner sits, in points from the window's
   * top-left (`[18, 15]`): a browser lines the buttons up with its own toolbar
   * row. Unset keeps AppKit's place. Pairs with `titlebarStyle: 'transparent'`.
   */
  trafficLights?: [number, number]
}

export interface MacosDesktopConfig {
  /** The name people see: the bundle, the menu bar, the window title. Inherited from `DesktopConfig.appName` or inferred from `APP_NAME` / `package.json`. */
  appName?: string
  /** Reverse-DNS bundle identifier, e.g. `com.example.library`. Inherited from `DesktopConfig.bundleId` or inferred from `url` / `package.json`. */
  bundleId?: string
  /** The Apple Developer team (10 characters); not a secret. Needed to sign for the Mac App Store. */
  teamId?: string
  /** Marketing version. Defaults to the project's package.json version. */
  version?: string
  /** Build number. Defaults to the version's digits; the App Store wants it to grow with each upload. */
  buildNumber?: string
  /** `LSMinimumSystemVersion`. Default `13.0`. */
  minimumSystemVersion?: string
  /** `LSApplicationCategoryType`. Default `public.app-category.productivity`. */
  category?: string
  /**
   * The server the app talks to: where relative `fetch` calls go
   * (`craft.app.url`). A hosted-API app has no local agent, so the host starts
   * with no session handshake. Required unless `agent` or `standalone` is on.
   */
  url?: string
  /**
   * Build as an offline / local-first native app with no remote API server and
   * no local Bun HTTP agent (for example, a native game or local tool). Craft's
   * AppKit host launches directly from the compiled STX/TS bundle and bundled
   * `assets` with `session: false` and no WebView. Default `false`.
   */
  standalone?: boolean
  /**
   * Static files and directories bundled into `Contents/Resources/<name>`
   * (readable from native screens via `bundle://<name>/...`), available in both
   * standalone and agent native macOS apps. Keys must be single path segments
   * that do not collide with framework-reserved bundle files.
   */
  assets?: Record<string, string>
  /**
   * The native screens:
   * - an array of screen names (`['Main', 'Settings']`, resolved as `<nativeScreensDir>/<name>.stx`)
   * - a screen-to-file map (`{ Main: 'resources/native/Main.stx' }`)
   * - or a route-to-screen map (`{ '/': 'Main', '/places/:slug': 'Place' }`), which
   *   populates both the compiled screens and `routes` automatically.
   * When omitted in a project directory, `.stx` files in `nativeScreensDir` are discovered automatically.
   */
  nativeScreens?: string[] | Record<string, string>
  /** Optional URL path-to-screen map for in-window macOS navigation (e.g. `{ '/places/:slug': 'Place' }`). */
  routes?: Record<string, string>
  /** Where named screens live. Default `resources/native`. */
  nativeScreensDir?: string
  /** The screen the main window opens. Default `Main`, else the first. */
  initialScreen?: string
  /** An app script run once beside the screens (as `ios.nativeApp`). */
  nativeApp?: string
  /**
   * Web-storage keys kept as Keychain items: `{ auth_token: 'auth.token' }`.
   * The sign-in token (`auth.token`) is the app's `craft.session`.
   */
  shareStorage?: Record<string, string>
  window?: MacosWindowConfig
  /**
   * Launch splash configuration for native macOS builds, including readiness
   * holding (`waitsForReady`) and splash-time screen preloading (`preloadScreens`).
   */
  splash?: MacosSplashConfig
  /**
   * Secondary windows (such as `'Settings'`) to prewarm ahead of time and keep
   * reusable across close/reopen so `Cmd+,` and auxiliary windows open without
   * cold-booting a fresh JS runtime. Accepts screen name shorthands (`['Settings']`)
   * or full `MacosPrewarmWindowConfig` objects.
   */
  prewarmWindows?: Array<string | MacosPrewarmWindowConfig>
  /** `CFBundleURLSchemes`, for links that open the app. */
  urlSchemes?: string[]
  /** A 1024 pixel square PNG (or an `.icns`); the build makes the icon set. */
  icon?: string
  /**
   * Run in the App Sandbox. Default `true`, which the Mac App Store requires;
   * the app then gets `network.client` and its own Keychain access group.
   * A Developer ID build (`buddy release:desktop`, `build:dmg` with an
   * identity) is never sandboxed: see `updates`.
   */
  sandbox?: boolean
  /**
   * Entitlements added to (and overriding) the defaults, by their full key:
   * `{ 'com.apple.security.files.user-selected.read-write': true }`.
   */
  entitlements?: Record<string, boolean | string | string[]>
  /** `NS*UsageDescription` strings: the sentences people read in a permission prompt. */
  usageDescriptions?: Record<string, string>
  /** Extra `Info.plist` keys. The keys the build owns (identity, version, executable) are ignored. */
  infoPlist?: Record<string, unknown>
  /** Written as `PrivacyInfo.xcprivacy`. */
  privacy?: MobilePrivacyManifest
  /** Where the built `.app` goes. Default `storage/framework/desktop/macos`. */
  output?: string
  /**
   * Run the app's own API inside the app: a loopback server (127.0.0.1) that
   * serves the project's routes and actions in process, with the AppKit host
   * as its window. `url` is then ignored: the host is pointed at the agent's
   * port, which is remembered between launches. Only the host the agent
   * started can call it - it hands that host an HttpOnly, SameSite=Strict
   * session cookie at `/native/session`, minted fresh on every launch, and
   * refuses any request without it or with a Host header that is not the
   * agent's own (so a DNS-rebinding page cannot pose as it). Default `false`.
   */
  agent?: boolean | MacosAgentConfig
  /**
   * Build the AppKit host with WebKit linked, so screens can embed a
   * `<WebView>` (a browser's tabs). Default `false`: the host has no web
   * view at all, which keeps it small and keeps the Mac App Store review of
   * a plain native app simple.
   */
  webkit?: boolean
  /**
   * Build the AppKit host with MapKit linked, so screens can draw `<Map>` with
   * `MapMarker`, `MapPolyline` and `MapPolygon` children and move its camera
   * from a ref (`flyTo`, `fitBounds`, `animateCamera`). Default `false`: the
   * host links no MapKit and a `<Map>` says it is unsupported.
   */
  maps?: boolean
  /**
   * Link AVFoundation into the AppKit host for `craft.audio` (bundled game
   * audio, sound effects, and music via `bundle://` assets). Default `false`.
   */
  audio?: boolean
  /**
   * Link AVKit into the AppKit host for `<Video>` controls and media playback.
   * Default `false`.
   */
  media?: boolean
  /**
   * Link UserNotifications into the AppKit host for `craft.notifications`.
   * Default `false`.
   */
  notifications?: boolean
  /**
   * Offer the app as a web browser: `CFBundleURLTypes` for http and https and
   * `CFBundleDocumentTypes` for HTML, XHTML, web archives and PDF, so it is
   * listed under System Settings > Default web browser. Default `false`.
   */
  defaultBrowser?: boolean
  /**
   * What the app may reach. Each adds its entitlement and, where macOS asks
   * the user first, the usage string they read in the prompt (a string sets
   * the sentence; `true` uses a plain default).
   */
  permissions?: MacosPermissions
  /** Items above the app's windows in its Dock menu (right-click the Dock icon). */
  dockMenu?: MacosDockMenuItem[]
  /**
   * Run as a menu-bar app: no Dock icon (`LSUIElement`) and no window at
   * launch. The app lives in its `statusItems`, and opens its main screen when
   * something asks for it. Needs at least one status item. Default `false`.
   */
  menuBarOnly?: boolean
  /**
   * Items in the menu bar, made at launch. Screens add, change and remove
   * them at run time through `craft.desktop.statusItem`.
   *
   * ```ts
   * statusItems: [{ id: 'geocode', icon: 'mappin.and.ellipse', tooltip: 'Quick geocode', popover: { screen: 'QuickGeocode', width: 320, height: 420 } }]
   * ```
   */
  statusItems?: MacosStatusItem[]
  /**
   * System-wide shortcuts registered at launch, heard through
   * `craft.desktop.onGlobalShortcut` whichever app is frontmost. One another
   * app or macOS holds is not registered, and `craft.desktop.shortcuts.list()`
   * says why.
   */
  globalShortcuts?: MacosGlobalShortcut[]
  /**
   * In-app updates for the copy people download from you (`buddy
   * release:desktop`, a Developer ID build): the feed the app asks and the
   * keys it trusts, the same shape as `webview.updates`. The app's screens
   * drive it through `craft.updater`.
   *
   * It is written into a development build and a Developer ID build, and
   * never into a Mac App Store build (`buddy desktop:apple:package`): the
   * Store updates its own apps, and one that replaced itself would be
   * rejected. A Developer ID build is not sandboxed, whatever `sandbox`
   * says, because a sandboxed app cannot replace its own bundle.
   *
   * ```ts
   * updates: { feedUrl: 'https://example.com/api/updates', publicKeys: { main: 'ed25519-public:...' } }
   * ```
   */
  updates?: DesktopUpdatesConfig
}

export interface MacosAgentConfig {
  /** The port to try first; the last port used, then any free port, after it. Default: the remembered port. */
  port?: number
  /**
   * The module that adds the agent's own routes, relative to the project root.
   * It is bundled into the built app, so its routes work wherever the app is
   * installed. Default `app/Desktop/Agent.ts`, when it exists.
   */
  entry?: string
  /**
   * Serve the project's route registry (`app/Routes.ts`, `routes/*.ts`) from
   * the agent as well as `entry`. Default `true`. `buddy dev:desktop` loads it
   * from the project, as `buddy dev:api` does; a built app carries the route
   * files compiled into its executable, so what a route imports goes with it.
   * Routes added by `entry` are not prefixed: write their full path.
   */
  appRoutes?: boolean
  /** A directory of static files the agent serves (a web UI the host can open). Relative to the project root. */
  staticDir?: string
  /**
   * Files and directories the agent's routes read at runtime, by name: `{ lists: 'node_modules/some-lib/data' }`.
   * Paths are relative to the project root. A built app carries each in `Contents/Resources/<name>`, because a
   * compiled agent has no `node_modules` and a package that reads data beside its own modules finds nothing there.
   * Routes find them with `desktopResource(name)`, which in `buddy dev:desktop` is the path in the project.
   */
  resources?: Record<string, string>
}

export interface MacosPermissions {
  /** Outbound connections. Default `true` (the sandbox otherwise has none). */
  network?: boolean
  /** The camera: `com.apple.security.device.camera` and `NSCameraUsageDescription`. */
  camera?: boolean | string
  /** The microphone: `com.apple.security.device.audio-input` and `NSMicrophoneUsageDescription`. */
  microphone?: boolean | string
  /** Location: `com.apple.security.personal-information.location` and the location usage strings. */
  location?: boolean | string
  /** The Downloads folder, read-write (`true`) or read-only. */
  downloads?: boolean | 'read-only'
  /** Printing (`com.apple.security.print`). */
  printing?: boolean
}

export interface MacosStatusItem {
  /** The name screens receive in its events (`craft.desktop.statusItem.onClick`). */
  id: string
  /** Text beside or instead of the icon. */
  title?: string
  /** An SF Symbol, drawn as a template image so it follows light, dark and tinted menu bars. */
  icon?: string
  /** `false` keeps the symbol's own colours. Default `true`. */
  template?: boolean
  tooltip?: string
  accessibilityLabel?: string
  /** Opens on a click, or on a right click when the item also has a popover. Choices arrive through `craft.desktop.onCommand`. */
  menu?: MacosMenuItem[]
  /** A native screen shown under the item on a click; it closes on Escape and on a click outside it unless pinned. */
  popover?: {
    /** One of `nativeScreens`. */
    screen: string
    width?: number
    height?: number
    params?: Record<string, unknown>
    pinned?: boolean
  }
}

export interface MacosMenuItem {
  /** The command screens receive when it is chosen. */
  id?: string
  label?: string
  /** Shown beside the label, as `cmd+shift+k`. */
  shortcut?: string
  separator?: boolean
  disabled?: boolean
  checked?: boolean
  /** An SF Symbol. */
  icon?: string
}

export interface MacosGlobalShortcut {
  /** The name screens receive in `craft.desktop.onGlobalShortcut`. */
  id: string
  /** `cmd+shift+space`, or `CommandOrControl+Shift+Space`: modifiers, then the key. */
  accelerator: string
}

export interface MacosDockMenuItem {
  /** What the menu shows. */
  title: string
  /** The name the app's screens receive in the `dockMenu` event when it is chosen. */
  action: string
}
