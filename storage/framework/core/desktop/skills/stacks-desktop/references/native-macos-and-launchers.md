# Local Launchers, Helper Processes, and Native macOS Config

Disclosed reference for `stacks-desktop`. Return to [SKILL.md](../SKILL.md) for the core workflow and rules.

## Contents

- Local-first apps: owning the launcher
- Helper processes: one binary, not three
- Native macOS apps (`config/desktop.ts`)

## Local-first apps: owning the launcher

### Model-backed offline native apps

An app created with `buddy new <name> --native` can use `craft.config.ts`'s
`backend: { entry: 'app/Desktop/api.ts' }` to bundle a Bun backend. The native
host owns an authenticated ephemeral loopback session and the backend's lifetime.
The binary does not need an installed Bun, external server or source files.

Define models under `app/Models` with `defineModel` from `@stacksjs/orm/define-model`.
In the backend, import those models explicitly and use `openNativeDatabase` and
`createNativeModelApi` from `@stacksjs/orm/native`. Pass an absolute SQLite path
inside Application Support and an explicit model registry. The same query-builder
migration planner derives the schema and atomically records its snapshot in the
database. Additive upgrades preserve rows; destructive changes are refused.

CRUD follows `traits.useApi.uri` and its explicit `routes` list. Native models
declare `middleware: []` because the transport owns session authorization.
`createNativeModelApi` requires an `authorize(request, model, ability)` callback
on every request. Only return true unconditionally when the handler runs solely
behind stx's authenticated native backend. Never expose that handler through an
unprotected HTTP server. Web middleware declarations are refused by this native
adapter instead of silently skipped. Writes use the model's validation, fillable
allowlist and hidden-field serialization; index requests have bounded pagination.

### Migrating a compiled app's own database

When adopting the webview build for an existing workspace, set
`desktop.webview.agent.database` to `{ filename: 'workspace.sqlite' }` to keep
the database already in the app data directory. `database: true` uses
`database.sqlite`.

Set `desktop.webview.agent.prepare` to a module whose default export is a
`WebviewAgentPreparation` function if app-owned credentials or environment
settings must be ready before config and routes load. It receives the locked
data directory, the database path when configured, and the agent's loopback
origin. Throwing during preparation stops launch and opens the startup error
window.

A build that ships the framework's generated `.sql` migrations (rather than the
native model planner above) applies them at launch with
`migrateCompiledDatabase({ databasePath, migrations, backupDir?, keepBackups? })`
from `@stacksjs/database/compiled-migrations`, before any framework module loads.
It runs table rebuilds (`PRAGMA foreign_keys=OFF; BEGIN; ... COMMIT;`) as written,
backs up with `VACUUM INTO` so writes still in the WAL are kept, refuses a
database a newer build changed (`NewerSchemaError`, nothing touched), restores the
backup when a file fails (`MigrationRestoredError`), keeps three backups, and
records the framework's `migrations` ledger plus `PRAGMA user_version`. Show the
user the error's message: it says the data was put back and where the copy is.

The launcher Stacks compiles opens a Craft window on the URL in `desktop.json`,
which is what a hosted Stacks application wants. An app whose subject is the
machine it runs on - a disk cleaner, a log viewer, a device tool - has no such
URL: it starts something locally and opens a window on that, on a port it does
not know until launch.

Write `app/Desktop/launcher.ts` and `build:desktop` compiles that instead, the
same way anything under `app/` overrides its framework default. `DESKTOP_URL`
and `APP_URL` then become optional, because the launcher decides what to open.

Buddy builds a compact executable through `desktopLauncherCompileArgs()`
with minified JavaScript and one Bun runtime. The helper accepts
`bytecode: true` for a caller explicitly trading installed size for startup
time. Compile helpers with the same build options, or use subcommands to keep
one Bun executable in the app.

```ts
// app/Desktop/launcher.ts - compiled to Contents/MacOS/<AppName>
import { dirname, join } from 'node:path'

const macos = dirname(process.execPath)          // siblings live here
const server = Bun.spawn([join(macos, 'my-agent')], { stdout: 'pipe' })
const port = await readPortFrom(server.stdout)   // the agent picks a free one

const craft = Bun.spawn([
  join(macos, 'craft-runtime'),
  `http://127.0.0.1:${port}`,
  '--title', 'My App',
], { stdout: 'inherit' })

process.exit(await craft.exited)
```

Two things follow from declaring your own launcher:

- **Every file `build:desktop` leaves in `storage/framework/desktop-dist` is
  copied into `Contents/MacOS`.** Compile the sibling binaries your launcher
  spawns into that directory and they ship with it.
- **`app/Desktop/Resources/` is copied into `Contents/Resources`.** A
  prerendered UI, a schema, seed data - a local-first app has a payload, and
  this is where it goes.

`build:dmg` also narrows App Transport Security for these bundles: an exception
for `127.0.0.1` rather than `NSAllowsArbitraryLoads`, which would additionally
permit every unencrypted host on the internet.

### Building a local launcher

Declare the installed identity and packaged inputs for an
`app/Desktop/launcher.ts` project in `config/desktop.ts`:

```ts
import type { DesktopConfig } from '@stacksjs/types'

export default {
  launcher: {
    appName: 'Library',
    bundleId: 'org.example.library',
    views: { routes: ['/app'], clientScripts: 'resources/scripts' },
    sqliteMigrations: true,
    appStore: { networkServer: true, userSelectedFiles: true },
  },
} satisfies DesktopConfig
```

`buddy build` compiles the executable, prerenders the declared routes, bundles
local assets, and stages fresh migrations inside the payload. On macOS it
also makes the `.app` and `.dmg`. Store packaging uses
`buddy desktop:apple package` with Craft's App Store host and the launcher as
its inherited helper. The network server entitlement is for a launcher that
actually listens for the window's local requests.

`runtime: 'home'` ships the launcher on the Home runtime instead of a compiled
copy of Bun: the published `home` executable, unmodified, and the launcher as
`launcher.bundle.js.zst` in the app's resources. The app gets smaller. To run
the app's other scripts, a helper starts the same executable with
`HOME_BE_TOOL=1`, as it would with `BUN_BE_BUN=1` for Bun. `DESKTOP_RUNTIME=bun`
or `DESKTOP_RUNTIME=home` overrides the config for one build, and
`HOME_APP_RUNTIME` names a Home executable to use instead of the published one.

`DESKTOP_BUN_EXECUTABLE` selects the runtime embedded by Bun's compiler.
For App Store distribution, preflight rejects executables dynamically linked
to Apple's system ICU library. Use a runtime linked to upstream ICU. The
regular development build can continue to use the installed Bun.

### Info.plist entries

`app/Desktop/Info.plist.json` is merged into the generated `Info.plist`. The
entries that matter most are the `NS*UsageDescription` strings - they are the
sentences a person reads when macOS asks whether your app may look in their
Downloads folder or drive Finder, and without them the prompt is generic or the
request is refused outright.

```json
{
  "LSApplicationCategoryType": "public.app-category.utilities",
  "NSDownloadsFolderUsageDescription": "MyApp scans your Downloads for large files.",
  "NSAppleEventsUsageDescription": "MyApp asks Finder to move items to the Trash so deletions stay recoverable."
}
```

JSON, not XML: a malformed plist produces a bundle macOS silently refuses to
launch, which surfaces long after the build reported success. Strings, numbers,
booleans, arrays, and nested objects all render.

Keys the bundle must own - `CFBundleIdentifier`, `CFBundleExecutable`,
`CFBundleVersion`, and the rest of the identity - are ignored with a note.
Rewriting those produces a bundle that does not match what was signed.

Inside the bundle the launcher is named after the app, not `stacks-desktop`.
macOS names the *process* in every permission prompt, so a launcher keeping the
framework's build name asks "stacks-desktop would like to access files in your
Downloads folder" - which reads like something to refuse.

Application data belongs in `~/Library/Application Support/<AppName>`, never
inside the bundle - `/Applications` is not writable by the user, and the bundle
is replaced wholesale on update.

## Helper processes: one binary, not three

An app that owns its launcher usually needs more than the launcher - an agent
serving on loopback, a worker doing something slow out of process. Compile each
as its own binary and the bundle gets very large very quietly.

`bun build --compile` embeds the entire Bun runtime in **every** executable it
writes. `console.log("hi")` measures **60.5 MB**. So three binaries means three
copies of the same runtime, and nothing says so - the bundle is simply big, and
a big desktop app looks unremarkable. One real app shipped 230 MB this way, of
which about 180 MB was the runtime repeated; its own code plus the native Craft
runtime came to under 40 MB.

Compile **one** binary and dispatch on a subcommand. The helpers stay separate
*processes* - which is what actually matters for isolation and for killing one
that wedges - they just stop being separate *files*.

```ts
// app/Desktop/launcher.ts - before anything else at module scope
const subcommand = process.argv[2]

if (subcommand === 'agent' || subcommand === 'scan') {
  if (subcommand === 'agent') {
    const { runAgent } = await import('./server')
    await runAgent()
  }
  else {
    const { runScannerCli } = await import('../Workers/scan')
    await runScannerCli(process.argv[3] ?? '')
  }

  // Park. Everything below is the launcher, and a subcommand reaching it would
  // spawn a second agent and open a second window.
  await new Promise(() => {})
}
```

Then spawn `process.execPath` instead of a sibling path:

```ts
const agent = Bun.spawn([process.execPath, 'agent'], { stdout: 'pipe' })
```

Two things that bite, both silently:

- **The dispatch must come first.** A launcher's body is top-level code that
  starts a server and opens a window as a side effect of loading.
- **Do not `process.exit()` after starting a server.** A `runAgent()` that
  returns once `Bun.serve` is listening has not finished - `Bun.serve` is what
  holds the process open. Exiting after it kills the agent one line after it
  printed the port the launcher is still waiting for, and the launcher reports
  a timeout that says nothing about the cause.

`buddy build:dmg` warns when a finished bundle contains more than one
Bun-compiled executable, naming them and what the repetition costs.

## Native macOS apps (`config/desktop.ts`)

A project whose app is a client of an HTTP API (a hosted service, not a local server) declares it in
`config/desktop.ts`, the way `config/mobile.ts` declares a phone app, and `buddy build:desktop` builds a
native AppKit app from its stx screens: no web view, no launcher.

```ts
import type { DesktopConfig } from '@stacksjs/types'

export default {
  macos: {
    appName: 'Library',
    bundleId: 'com.example.library',
    teamId: '3JJRNQW6B7',                 // not a secret
    url: process.env.LIBRARY_API_URL || 'http://127.0.0.1:3408',
    nativeScreens: ['Main', 'Settings'],   // resources/native/<name>.stx
    shareStorage: { auth_token: 'auth.token' },
    window: { width: 1180, height: 760, minWidth: 860, minHeight: 540 },
    icon: 'resources/native/icon/AppIcon-1024.png',
    privacy: { tracking: false, collectedDataTypes: [] },
  },
} satisfies DesktopConfig
```

- `buddy build:desktop` compiles the screens (`compileNativeBundle`), builds Craft's AppKit host
  (`craft-native/macos`, cached per Craft revision), lays out `<App>.app` and signs it with an Apple Development
  identity when the Mac has one, else ad hoc. `buddy dev:desktop`
  does the same and opens it. Output: `storage/framework/desktop/macos/`.
- The toolchain is not the app's business: Craft resolves the pinned Zig through Pantry and fetches and builds the pinned
  zig-js into `~/.cache/craft/toolchain` (`CRAFT_TOOLCHAIN_DIR` moves it, `CRAFT_ZIG` overrides the compiler).
- The host reads `Contents/Resources/craft-app.json` (written by the build) when Finder launches it, so the app has no
  arguments. The API origin is `url`, and `craft.secureStorage` is the Keychain (`craft.session` is the `auth.token` item).
- `buddy desktop:apple package` and `publish` build the same bundle for the Mac App Store (sandbox, network client,
  application identifier, Keychain group, embedded profile). Name, bundle id, team, version, category and icon come
  from `config/desktop.ts`; only the credentials (identities, profile, API key) are Apple variables. `--universal` is not
  supported for native apps yet.
- A `macos` section in `config/desktop.ts` switches `build:desktop` and `dev:desktop` to this path; without one they
  build the Craft web-view app as before.
- One set of views can be both: the web server resolves the native primitives (`View`, `Text`, `ScrollView`, ...) as
  components of last resort (stx config `nativePrimitives`), so `resources/views` pages written with them are also native
  screens. Menus, windows and the Keychain are the screen's `craft.desktop` and `craft.secureStorage`.

### An app that runs its own API (`macos.agent`)

A local-first app (a browser, an inbox, anything whose data is this Mac) runs the project's routes inside the
app instead of talking to a hosted server. `buddy new <name> --desktop` scaffolds one (combinable with
`--minimal`, and happy to scaffold into a directory that holds only `.git`):

```ts
export default {
  macos: {
    appName: 'Browser',
    bundleId: 'com.example.browser',
    agent: true,                     // or { port, entry, appRoutes, staticDir, resources }
    nativeScreens: ['Main'],
    webkit: true,                    // link WebKit into the host, for <WebView>
    maps: true,                      // link MapKit into the host, for <Map> and its ref's flyTo/fitBounds
    defaultBrowser: true,            // http/https URL types, HTML/XHTML/webarchive/PDF document types
    permissions: { camera: true, microphone: 'For calls in web pages.', location: true, downloads: true, printing: true },
    dockMenu: [{ title: 'New Window', action: 'new-window' }],
    // menuBarOnly, statusItems, globalShortcuts: see Menu-bar apps below
  },
} satisfies DesktopConfig
```

- The agent (`@stacksjs/desktop-build` `startDesktopAgent`, `src/agent.ts`) is `Bun.serve` on 127.0.0.1, on the
  port remembered in `~/Library/Application Support/<App>/agent.port` (any free port when it is taken). The host fetches
  `GET /native/session` and gets an HttpOnly, SameSite=Strict cookie holding a token minted for this launch; every other
  request needs that cookie and a Host header of `127.0.0.1:<port>` or `localhost:<port>`, so a DNS-rebinding page
  cannot call it. `url` is not needed.
- It serves the app's routes in process: `routes/` as `app/Routes.ts` mounts them, plus the agent's own module
  (`app/Desktop/Agent.ts` by convention, `agent.entry` otherwise). Routes the agent module adds are not prefixed. A
  default-exported `(request) => Response` there replaces the router entirely.
- `buddy dev:desktop` runs the launcher from source in the project (`bun`, no bundle), which boots the routes as
  `buddy dev:api` does. `buddy build:desktop` compiles the launcher into `<App>.app/Contents/MacOS/<App>`, with the host
  beside it as `craft-runtime` and `desktop-agent.json` in Resources. A compiled binary cannot import route files off
  disk (the router refuses), so the build imports the registry's route files, the agent module and every
  `'Actions/...'` they name statically (`provideActions`); what they import travels inside the app.
- A compiled agent has no `node_modules`, so a package that reads data files beside its own modules (rule lists, a
  word list) finds nothing. Name them in `agent.resources`, `{ lists: 'node_modules/some-lib/data' }`: the build copies
  each into `Contents/Resources/<name>`, and a route finds it with `desktopResource('lists')` from
  `@stacksjs/desktop-build`, which under `buddy dev:desktop` is the path in the project. A route can pass that to the
  package (`{ dir: desktopResource('lists') }`). Names are plain file names, not `web` or the files the build writes.
- The launcher (`src/agent-launcher.ts`) holds a single-instance lock (`agent.pid`), logs to
  `~/Library/Logs/<App>.log` when launched without a terminal, and quits with the window.
- Entitlements: the Bun executable gets `allow-jit`, `allow-unsigned-executable-memory` and
  `disable-library-validation`; in the sandbox the agent adds `network.server`, and the host is signed with only
  `app-sandbox` and `inherit`. `permissions` adds each device entitlement and its `NS*UsageDescription` (an explicit
  `usageDescriptions` entry wins).
- `webkit` needs a craft-native whose `buildMacOSNative` takes `webkit`; the build checks Craft's source and fails by
  name rather than building a host with blank web views. `dockMenu` reaches the host through `craft-app.json`.
- `maps` likewise needs a craft-native whose `buildMacOSNative` takes `maps` (Craft's `CRAFT_MAPS`); the host then
  draws `<Map>` with `MapMarker`, `MapPolyline` and `MapPolygon` children as an MKMapView, and a map ref's `flyTo`,
  `fitBounds` and `animateCamera` move it. A host with MapKit is cached under its own key.

### Menu-bar apps (`macos.menuBarOnly`, `macos.statusItems`, `macos.globalShortcuts`)

A native-screen app can live in the menu bar and answer system-wide shortcuts:

```ts
macos: {
  nativeScreens: ['Main', 'QuickGeocode'],
  menuBarOnly: true, // no Dock icon (LSUIElement) and no window at launch
  statusItems: [{
    id: 'geocode',
    icon: 'mappin.and.ellipse', // SF Symbol, a template image unless template: false
    tooltip: 'Quick geocode',
    popover: { screen: 'QuickGeocode', width: 320, height: 420 }, // closes on Escape / outside click unless pinned
    menu: [{ id: 'open-studio', label: 'Open Studio' }, { separator: true }, { id: 'quit', label: 'Quit' }],
  }],
  globalShortcuts: [{ id: 'summon', accelerator: 'cmd+shift+space' }],
},
```

- All three reach the host through `craft-app.json`; a popover's `screen` is written as the host's `route` and must
  be one of `nativeScreens`. `menuBarOnly` needs at least one status item.
- With a menu and a popover, a left click opens the popover and a right click the menu. Menu choices arrive through
  `craft.desktop.onCommand`.
- Screens change items at run time with `craft.desktop.statusItem` (`create`, `update`, `remove`, `show`, `hide`,
  `setPinned`, `onClick`, `onRightClick`, `onPopoverShow`, `onPopoverHide`). They register shortcuts with
  `craft.desktop.shortcuts` (`register`, `unregister`, `unregisterAll`, `isRegistered`, `list`) and hear presses
  through `craft.desktop.onGlobalShortcut`.
- Accelerators use the menu `shortcut` syntax or `CommandOrControl+Shift+K`, and need cmd, ctrl or alt unless the key
  is F1 to F20. The build checks this with `acceleratorProblem`. The host refuses a combination macOS or another app
  holds (`SHORTCUT_TAKEN`), and `list()` reports a declared one it could not register with the reason.
- Shortcuts use Carbon's `RegisterEventHotKey`: no Accessibility permission, sandbox and Mac App Store safe.

### Updates and direct distribution (`macos.updates`)

The copy people download from you, not from the Mac App Store, updates itself. The config is the web view app's
`updates` shape (`DesktopUpdatesConfig`; `WebviewUpdatesConfig` is the same type), under `macos`:

```ts
macos: {
  // ...
  updates: {
    feedUrl: 'https://example.com/api/updates',         // the app asks <feedUrl>/darwin/<arch>
    publicKeys: { main: 'ed25519-public:...' },         // buddy desktop:keygen
    // channel: 'stable', checkEveryHours: 24, disk, prefix: 'desktop-updates', artifactBaseUrl
  },
}
```

A `macos` app is built for one of three distributions (`MacosDistribution`):

| | `development` | `developer-id` | `app-store` |
|---|---|---|---|
| Built by | `build:desktop`, `dev:desktop` | `release:desktop`, `build:dmg` with an identity | `desktop:apple package` / `publish` |
| Signed with | Apple Development, else ad hoc | Developer ID Application (required), hardened runtime, timestamp | Mac App Distribution + profile |
| Sandbox | Off (`DESKTOP_SANDBOX=1` turns it on) | Always off | On |
| Store entitlements (app id, team, Keychain group) | No | No | Yes |
| `updates` in `craft-app.json`, updater in the host | Yes | Yes | Never |

- **A Developer ID build is never sandboxed**, whatever `macos.sandbox` says: an app that updates itself replaces its
  own bundle, which the App Sandbox forbids. Its sign-in lives in the login Keychain, as a development build's does.
- **A Store build never carries the updater.** `renderHostConfig(config, 'app-store')` writes no `updates`, and the
  host is compiled without it. The Store replaces its own apps; one that downloads and installs code is rejected.
- `craft-app.json` gets `updates: { feedUrl, publicKeys, channel, checkEveryHours }`, the channel and interval written
  out in full. `disk`, `prefix` and `artifactBaseUrl` are the releaser's and stay out of the app.
- The host's updater is a Craft compile option: the build passes `updater: true` to `buildMacOSNative` (Craft's
  `CRAFT_UPDATER` flag, as `webkit: true` is its `CRAFT_WEBKIT`) and caches that host under its own key. A Craft
  without the option fails a Developer ID build by name, and a development build warns and goes on without it.
- Screens drive it through `craft.updater` (`status`, `check`, `install`, `relaunch`, `onChange`); in a Store build
  every call answers `state: 'unavailable'`. An ad hoc signed development build refuses to swap itself.
- Validation (`validateMacosDesktop`): an https feed (loopback http while rehearsing), at least one key, every key a
  readable `ed25519-public:` key, and `macos.version` as `major.minor.patch`, because an update is offered by
  comparing versions.

```bash
buddy desktop:keygen            # public half -> macos.updates.publicKeys; private half -> DESKTOP_UPDATE_PRIVATE_KEY
buddy release:desktop --identity "Developer ID Application: Example (ABCDE12345)" --notary-profile example
buddy release:desktop --api-key-id ABC123DEFG --api-issuer-id <uuid> --api-key-path ./AuthKey_ABC123DEFG.p8
buddy release:desktop --dry-run         # no notarization, no upload; the signed manifest is written locally
buddy release:desktop --skip-build      # release the Developer ID app an earlier run built
buddy release:desktop --package-only    # the signed app and DMG for Pantry; nothing notarized or published
```

`release:desktop` for a `macos` app builds the Developer ID app, then (`build/desktop-release-macos.ts`) checks the
build is that one, at the config's version, from a clean checkout of HEAD, that `DESKTOP_UPDATE_PRIVATE_KEY` is a key
the app trusts, and that the feed does not already serve this version or a newer one. Only then is the `.app`
notarized and stapled, zipped with `ditto` (what an installed app updates from, so the ticket travels inside it),
imaged into a signed, notarized DMG, and published with a signed manifest and `release.json`: the web view layout
exactly (`<prefix>/<channel>/darwin-<arch>/latest.json`, artifacts under `<version>/` as `<App>-<version>-<arch>.zip`
and `.dmg`), so the same feed route, artifact route and download page serve it. `<arch>` is this Mac's (`arm64`,
`x64`); there is no universal build.

- **The identity** is `--identity` / `DESKTOP_SIGNING_IDENTITY`, else `APPLE_SIGNING_IDENTITY`, else the Developer ID
  Application certificate in the keychain. An ad hoc signature is refused, except in `--dry-run` on a Mac without the
  certificate, which says so.
- **Notarizing** uses `--notary-profile` / `DESKTOP_NOTARY_PROFILE`, or an App Store Connect API key:
  `APP_STORE_CONNECT_API_KEY_ID`, `APP_STORE_CONNECT_API_ISSUER_ID`, and `APP_STORE_CONNECT_API_KEY_PATH` or the PEM
  in `APP_STORE_CONNECT_API_KEY` (flags `--api-key-id`, `--api-issuer-id`, `--api-key-path`). A `macos` release uses
  the key whenever no profile is given; a web view release needs `--notarize` (or `DESKTOP_NOTARIZE=1`) to ask for it.
- The feed routes mount when `macos.updates` is set, and the default actions read it.
- **Both `webview` and `macos` declared:** `release:desktop` releases the web view app, and `--native` the AppKit one,
  as `build:desktop` and `dev:desktop` choose. The framework feed serves `webview.updates`. Both apps store a Mac
  release under `<prefix>/<channel>/darwin-<arch>/`, so a release refuses two `updates` on the same disk and prefix:
  give `macos.updates` its own `prefix` and `feedUrl`, and answer that path from an action of your own with
  `answerUpdateFeed({ app: 'macos', ... })` and `answerUpdateArtifact({ app: 'macos', ... })`.

**CI artifact retention.** Run `buddy release:desktop --prepare-only` to
sign and notarize the release, then save `release-index.json` and the target
subdirectories it names from the desktop output's `release/` directory.
Restore them to the same location in a clean checkout of the same commit
and run `buddy release:desktop --publish-prepared` with the same app and
channel. The publication job needs access to the update store and the app's
public keys. It checks the signed index, the original artifact digests, and
any files already in the feed before uploading. A retry can finish an
interrupted release with the retained files. An older release or a conflicting
manifest or byte digest is refused. Serialize publishers for the same feed.

**Pantry.** `--package-only` is the build step of Pantry's native app pipeline (`ts-pantry/native`
`prepareNativeRelease`): it builds the Developer ID app and a signed DMG and writes `.pantry/native/artifact.json`
(the DMG as `path`, the `.app` as `appPath`, the executable name, bundle id, version, build number), then stops.
Pantry notarizes, staples and assesses them itself and publishes the app to its registry.

```json
{
  "native": {
    "build": ["./buddy", "release:desktop", "--package-only"],
    "macos": { "notarize": true },
    "registry": { "domain": "github.com/your-org/your-app" }
  }
}
```

Pantry signs with `APPLE_SIGNING_IDENTITY` (or imports `APPLE_APPLICATION_CERTIFICATE`), which the build reads. It
releases the version in `package.json`, so `--package-only` refuses a `macos.version` that differs. A project whose
`pantry.json` has `native` also gets the record after a full `release:desktop`. After Pantry has stapled the app,
`buddy release:desktop --skip-build` publishes the same bundle to the update feed without sending it to Apple again.
An agent app answers `<App> --version` with its host's version and exits, which is Pantry's launch check.
