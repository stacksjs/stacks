---
name: stacks-dashboard
description: Use for the Stacks admin dashboard - route views, model CRUD, analytics/commerce/CMS/jobs panels, and 466 built-in dashboard components. Covers storage/framework/defaults/.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Dashboard

The Stacks admin dashboard provides a full-featured admin panel with 100+ route views, 466 components, and a multi-section layout.

## Key Paths
- Dashboard components: `storage/framework/defaults/resources/components/Dashboard/`
- Dashboard route views: `storage/framework/defaults/views/dashboard/`
- Dashboard layouts: `storage/framework/defaults/views/dashboard/layouts/`
- Dashboard actions: `storage/framework/defaults/app/Actions/Dashboard/`
- Dashboard page endpoints: `storage/framework/defaults/routes/dashboard-api.ts`
- Dashboard navigation registry: `storage/framework/defaults/resources/functions/dashboard/sidebar.ts`
- Configuration: `config/ui.ts`

## Dashboard Sections

Enable/install the dashboard feature before expecting its default route bundle
and owned application scaffolds. Keep custom page/component overrides under
`resources/` and custom Actions under `app/` at their matching relative paths.
The sidebar registry determines navigation; a page existing on disk does not
add a sidebar entry or authorize its data Action. Feature sections can be
disabled independently in configuration. Pair new model views with
`stacks-models`, `stacks-actions`, and the route registry actually mounted.

Dashboard route views are mounted at the dashboard server root. Do not prefix
page links with `/dashboard`. The `/api/dashboard/*` prefix is reserved for
dashboard data Actions.

### Analytics and Monitoring
- `/` - main dashboard overview
- `/analytics` - analytics hub and chart navigation
- `/analytics/web`, `/analytics/pages`, `/analytics/referrers` - HTTP analytics
- `/analytics/countries`, `/analytics/devices`, `/analytics/browsers` - audience breakdowns
- `/analytics/events`, `/analytics/blog`, `/analytics/marketing` - domain analytics
- `/requests` - captured HTTP request metrics
- `/errors`, `/monitoring/errors` - error tracking and analysis
- `/jobs`, `/jobs/history` - background job monitoring
- `/queue` - queue management and metrics
- `/queries`, `/queries/slow`, `/queries/history` - query analysis

### Commerce
- `/commerce/dashboard` - commerce overview
- `/commerce/pos` - point of sale
- `/commerce/products` - product management
- `/commerce/orders` - order management and processing
- `/commerce/customers` - customer profiles and history
- `/commerce/payments` - payment tracking
- `/commerce/coupons` - coupon and promotion management
- `/commerce/gift-cards` - gift card management
- `/commerce/categories`, `/commerce/manufacturers`, `/commerce/units` - catalog metadata
- `/commerce/variants`, `/commerce/reviews`, `/commerce/taxes` - catalog operations
- `/commerce/waitlist/products`, `/commerce/waitlist/restaurant` - waitlists
- `/commerce/delivery` and `/commerce/delivery/*` - delivery, shipping, driver, and license management

### Content Management
- `/content/dashboard` - content overview
- `/content/posts` - blog post CRUD
- `/content/pages` - page management
- `/content/authors` - author profiles
- `/content/categories` - content categorization
- `/content/tags` - tag management
- `/content/comments` - comment moderation
- `/content/files`, `/content/blog`, `/content/seo` - files, blog operations, and SEO

### The file manager's two layers (stacksjs/stacks#2577)

Worth knowing before adding anything to it, because the split is not obvious
from the endpoints:

- **Storage operations** map to a `StorageAdapter` method and go straight to the
  disk: list, upload, create folder, rename, visibility, duplicate, delete.
- **Metadata** - favourites and tags - has nowhere to live on a disk (extended
  attributes do not survive a copy; S3 object metadata is set at write time, so
  starring a 2 GB video would rewrite 2 GB). It lives in `storage_items`, keyed
  by `(disk, path)`, written by `PUT /files/favorite` and `PUT /files/tags`.

**The disk is authoritative and the table is advisory.** The listing comes from
the disk and rows are joined onto it, so a path with no row is a file with
nothing recorded - which is most files. Renames and deletes made THROUGH the
dashboard reconcile eagerly (a folder is a prefix update, because moving a
folder moves everything under it); a completed listing sweeps rows for paths it
did not see, which is free because the walk already enumerated them. A TRUNCATED
listing sweeps nothing - it has not proved a path is absent.

A file renamed outside the dashboard loses its metadata, and that is by design:
a rename and a copy-then-delete are the same two events to a bucket listing, so
reconciling would be guessing.

### The media pipeline (stacksjs/stacks#2578)

None of the three things an upload might need can happen inside the request: a
transcode is minutes, a vision call is a round trip to a third party. So an
upload dispatches and the dashboard shows state.

- `storage_item_tasks`, one row per `(disk, path, kind)`, kind being
  `optimize` (images, via `ts-images`), `transcode` (video, via `ts-videos`),
  `tag` (a vision model) or `preview` (the file manager thumbnail, #308). They succeed and fail independently, which is why this
  is not a column on `storage_items` - a video whose transcode finished and
  whose tagging failed is a normal state.
- `dispatchDashboardFileTasks` decides from the CONTENT TYPE what a file needs.
  Most uploads are documents and get nothing. A transcode waits for a video
  profile, because the ladder is derived from the source dimensions.
- A dispatch failure is RECORDED, not thrown: a queue that is down leaves a
  visible failure rather than an upload that fails or a file that is silently
  never processed.
- `runTask` owns the queued -> running -> done/failed transitions so the three
  jobs cannot disagree about them. It rethrows after recording, because the row
  and the queue answer different questions - the queue decides whether to retry,
  the row is what somebody looking at the file sees.
- `POST /files/reprocess` re-runs everything, or the kinds you name.
- `preview` is decided by `file-preview.ts`, from the type the file CLAIMS
  (the disk's answer, or the extension when that is `octet-stream`), and the
  job checks the bytes agree before drawing. Images, WAV waveforms and TrueType
  specimens become `.variants/<path>/preview.png`; text becomes a
  `preview.txt` snippet. SVG, video, compressed audio, PDF, CFF/WOFF fonts,
  HEIC and TIFF are recorded `skipped` with the reason in `error` - no
  homegrown renderer draws them, and SVG is never rasterized. Never add a
  renderer that shells out: that is the rule the skips exist to keep.
- `skipped` is terminal: `runTask` records a thrown `StorageTaskSkipped`
  without rethrowing, so the queue does not retry it, and `aggregateTaskState`
  ignores it unless nothing else applied.

Derivatives are written back to the same disk under `.variants/<path>/`. The
leading dot keeps them out of the listing, which skips hidden components - a
folder of thirty derivatives beside every photo makes the browser useless.
A rename or delete through the dashboard moves or removes that folder with the
file, after the storage operation succeeds and best effort, since the task rows
already followed and a missing derivative is regenerated by reprocessing.

### Remote commands (stacksjs/stacks#960)

Running a configured operation on a configured host over SSH: the request
names a host KEY and a command KEY, both from `config/remote.ts`, so there is
nothing to escape and no shell to reach. The interactive terminal beside it is
covered below.

Four things make it safe to expose, and each is a rule to keep:

- **Host keys are verified.** `StrictHostKeyChecking=yes` against the host's
  declared `knownHosts`. Do NOT reuse `sshExec` from `@stacksjs/ts-cloud` for
  anything long-lived: it disables host key checking on purpose, for boxes a
  minute old whose keys cannot be known.
- **Hosts and commands come from config, never the request.** A `RemoteCommand`
  carries an `argv` ARRAY that is never interpolated.
- **The routes do NOT use `guard()`.** That helper drops auth entirely under
  `APP_ENV=local|development|test`, which here would be an unauthenticated
  command runner on any dev machine on the network. They use
  `authenticatedGuard`, and `remote-routes.test.ts` asserts it.
- **Authorization fails CLOSED.** The `run-remote-command` gate receives the
  host and command keys; with no gate defined, every run is refused. This is the
  opposite of the websocket authenticator in `@stacksjs/realtime`, which
  proceeds when none is installed.

Runs are recorded before AND after - a run recorded only on completion loses the
command that hung and the one whose process died with the box. The audit sink
writes to the application log rather than the dashboard's own database, which is
the thing an operator with dashboard access could edit.

### Running the app's commands (Commands page)

The Commands page lists `app/Commands` and can run one: Run opens a dialog for
the arguments, then shows the exit code, the output and how long it took. It
runs `./buddy <name> ...arguments` in the project through
`POST /api/dashboard/source/commands/run` (`Infrastructure/CommandRunAction`,
with the logic in `Infrastructure/command-run.ts`). The rules, each with a test:

- **Local only, for every role.** The action refuses (403) unless
  `isLocalDeployment()`; the inventory's `run` field says so, and the dialog
  shows the reason instead of offering Run.
- **A signed-in user even locally.** The route uses `authenticatedGuard`, not
  `guard()`, for the reason the remote runner above gives; the action also
  answers 401 without a user. `command-run-action.test.ts` asserts the route.
- **Only listed commands, never a shell.** The name must be one the inventory
  lists. The typed arguments are split into argv (quotes group words, a
  backslash escapes the next character) and passed as separate words, so
  `$(...)`, `;` and `|` are just text.
- **Bounded.** No input (a prompt ends at EOF), a one-minute deadline that
  stops the run's whole process group, 256 KB of output per stream, colour
  codes stripped. Each run is logged before it starts and when it ends.

### Remote terminals (stacksjs/stacks#960)

`/remote` in the dashboard also opens an interactive shell on a host that sets
`terminal: true`. Every command-runner rule above holds, plus:

- **A host opts in, and a gate decides.** `terminal: true` on the host, and the
  `open-remote-terminal` gate (receives the host key). No gate, no session.
- **A session belongs to the user who opened it.** 128-bit id; another user
  naming it gets the same 404 as a missing id.
- **It does not outlive its purpose.** 15 minutes without input, 2 hours in all,
  30 seconds after the last viewer leaves: the remote shell is killed, never
  left running. At most 4 per user.
- **What is typed is audited line by line** in the application log, so hosts
  should take keys and passwordless sudo, not typed passwords.

Transport: a local PTY (`Bun.spawn({ terminal })`, which Bun now has) running
`ssh -tt` with the pinned host key, so a browser resize reaches the remote side.
Output reaches the browser as server-sent events, base64 and sequence-numbered
for replay on reconnect; input and resize are small POSTs that each pass auth,
CSRF and the session-owner check. Sessions live in the server process.

In the browser it is `<stacks-remote-terminal host="...">` (xterm.js), from
`functions/remote-terminal-element.ts`. Two rules that module follows:

- **Nothing browser-only at module top level.** `defaults/functions` is also
  auto-imported on the SERVER; a top-level `class extends HTMLElement` threw
  there and took every function in the barrel down. xterm and the class load
  inside `registerRemoteTerminal()`.
- **Survive being moved.** stx's `:if` detaches and re-inserts the SAME nodes, so
  the element acts on a removal only if it is still detached a tick later, and
  starts a fresh session whenever it is attached again.

`remote-terminal.test.ts` runs a real session through a throwaway user-level
`sshd` on a loopback port when one is installed (macOS and the CI image both
have one), including a host whose key does not match the pinned one.

**There is no ffmpeg.** #2578 asked whether video was in scope given the
external binary, its licensing and its provisioning; `@stacksjs/video` is built
on `ts-videos`, which encodes itself, so that question was already answered.

Tags go through `taggables` + `taggable_models` with `taggable_type =
'storage_items'` - the trait the CMS already uses. Do NOT declare a
`belongsToMany` to the `Tag` model for this: `taggable_models.tag_id` resolves
against `taggables`, which is a different table from `tags`.

### Data Management
- `/data/dashboard` - data overview
- `/data/users`, `/data/subscribers`, `/data/teams` - the model's own list
  under the page's title and stats (see "Users, Teams and Subscribers are the
  model's list")
- `/data/activity` - persisted activity, read-only (`Data/ActivityLog.stx`)
- `/models`, `/models/{model}` - generic model registry and explorer
- `/notifications/dashboard`, `/notifications/history` - notification operations

### Mail
- `/inbox` - inbound messages from the configured mailbox provider
- `/inbox/activity` - inbound and outbound delivery activity
- `/inbox/captured` - outbound messages captured by the local log mail driver
- `/inbox/settings` - mailbox display and behavior preferences

Captured mail uses `GET /api/dashboard/email/captured` and
`GET /api/dashboard/email/captured/{id}`. Read captures through the shared
parser in `Actions/Dashboard/Email/captured-mail.ts`; do not scrape files in an
STX component or duplicate the log-driver format. Render all inbound and
captured HTML through `Email/EmailBodyPreview.stx`. It owns the sandboxed
`srcdoc` iframe, restrictive content policy, and no-referrer boundary. Never
inject message HTML into the dashboard document.

### Marketing
- `/marketing/campaigns` - campaign management
- `/marketing/lists` - email list management
- `/marketing/social-posts` - social post management
- `/marketing/reviews` - marketing review workflows

### Library
- `/library/components` - component browser
- `/functions` - function registry and scaffold
- `/releases` - release management
- `/packages`, `/dependencies` - package and dependency inspection

### Settings
- `/settings` - Command-Comma opens General in the Craft Settings window. Project settings have dedicated panes under `/settings/config/:section` for database, security, networking, and other concerns. The sidebar shows sections with files and searches for individual configs. Unknown project files appear in Custom Configuration. Field forms organize related literal values and use adjacent source comments as help. TypeScript mode edits bindings, named exports, and structure. The dev dashboard loads one selected file at a time and refuses to overwrite newer disk edits.
- `/settings/appearance` - dashboard appearance
- `/settings/billing` - account billing
- `/settings/mail` - mail configuration
- `/settings/environment` - edit the env files this project loads
- `/access-tokens` - access-token management
- `/settings/config/dns` - list and add app DNS declarations for the next deployment
- `/cloud`, `/dns`, `/mailboxes` - infrastructure views

### Deployments
- `/deployments` - deployment history, deployment controls, the custom
  TypeScript deploy-script editor, and visibility-aware live terminal output
- `/deployments/{id}` - one persisted Deployment model record

The deployment page composes `DeploymentList`, `DeploymentTable`,
`DeploymentPreviewDialog`, `DeployScript`, and `LiveTerminalOutput`. The
Preview action first collects the environment and optional domain, then calls
the guarded `POST /api/dashboard/deployments/preview` Action. That Action runs
the native `buddy deploy --dry-run --json` planner and returns its versioned,
non-mutating plan. The dialog renders the ordered operations and resolved sites
before the user may continue to the separate real deployment confirmation.
Script reads and atomic writes use
`GET|PUT /api/dashboard/deployments/script`. The terminal uses
`GET /api/dashboard/deployments/terminal` and pauses polling while the document
is hidden. Do not create separate `/deployments/scripts` or
`/deployments/live-terminal` pages.

Deployment recovery uses `POST /api/dashboard/deployments/rollback/preview`
followed by `POST /api/dashboard/deployments/rollback`. The preview must run
the native `buddy deploy:rollback --dry-run` path successfully, and execution
must re-run that preview, compare its revision, and require the typed target
environment confirmation. Never implement rollback by editing release links,
restarting services directly, or guessing a prior release from Deployment
model rows. Deployment rows are application history. Preserved releases and
activation are owned by ts-cloud.

### Operations control plane

The Operations sidebar entry deliberately remains one item. Section navigation
lives in `Dashboard/Operations/OperationsNavigation.stx`:

- `/operations/changes` - unified change review, active work, release approvals
- `/operations/scheduler` - registered task runs and persisted pause state
- `/operations/recovery` - destinations, policies, recovery points, restore drills
- `/operations/migrations` - model diff, schema effects, ledger reconciliation
- `/operations/incidents` - native alerts, health rules, ownership, silence state
- `/operations/audit` - append-only operator events and correlations

Operational state belongs in the ts-cloud control plane initialized by
`Operations/control-plane.ts`. Use its stores for durable operations, events,
releases, approvals, alerts, backups, actors, and environments. Do not create a
parallel dashboard-only JSON file or duplicate those entities in application
models. Application domain records still follow the normal `app/Models` and
`useApi` convention. Use dashboard Actions for aggregate operational views and
guard every route in `dashboard-api.ts`.

Every mutating operator action must resolve the authenticated actor and append
or correlate a control-plane event. Use `trackOperatorOperation()` for bounded
synchronous work and the native durable queue for long-running backup, restore,
or provider work. Empty states must reflect real absence of configuration or
events. Never seed operational pages with sample incidents, releases, backups,
or health data.

Migration execution must start from `previewPendingMigrations()`, audit the
ledger against live schema effects, hash the reviewed plan, and recheck it
immediately before `buddy migrate`. Only `reconcileMigrationLedger()` may
repair provable ledger drift. Partial and unverifiable migrations require human
review and must not be silently recorded.

### Utilities
- `/health`, `/insights`, `/logs` - operational health and logs
- `/servers`, `/serverless`, `/realtime` - runtime infrastructure
- `/management/permissions` - RBAC management
- `/kanban` - model-backed board management
- `/ci`, `/buddy` - CI and Buddy workflows

## Who may reach a dashboard surface

Two axes, declared in different places.

**Route groups** are gated in `config/dashboard.ts`, keyed by the group's path
prefix:

```ts
access: {
  '/api/commerce': ['admin', 'superadmin'],
  '/dashboard/commerce': ['admin', 'superadmin'],
  '/cms': ['admin', 'editor'],
}
```

Each entry appends `role:<the list>` after that group's `auth`, so any one of
the named roles admits. Every group ships `auth` and nothing more, so an
omitted group stays reachable by any signed-in user; naming it is the only way
to tighten it, since `defaults/routes/dashboard.ts` is framework-owned
(stacksjs/stacks#2883). Keyed by prefix, so gating `/api/commerce` does not
gate `/dashboard/commerce`: name both when you mean both. The prefixes are a
typed union, so a typo is a compile error rather than a gate that is quietly
absent.

**A model's own generated API** is gated on the model, not here: either
`dashboard: { roles: ['admin'] }`, which gates the sidebar row and every
generated route together, or `useApi.middleware` for per-ability control. See
`stacks-models`.

**The sidebar** filters itself. A row carrying roles (from a model's
`dashboard.roles` or a `nav` item's `roles`) is hidden client-side from viewers
holding none of them, permissively for unauthenticated viewers so the local dev
dashboard stays usable (#1843). That is presentation: it hides the link, not
the endpoint, so it is never the gate on its own.

**SSR pages** take the same middleware names as an API route, because the page
servers build their registry from `app/Middleware.ts`:

```stx
definePageMeta({ middleware: ['auth', 'role:admin'] })
```

## Dashboard Development

```bash
buddy dev --dashboard        # start dashboard dev server
buddy dev -d                 # alias
buddy build components       # build component libraries
```

`buddy build:components` remains the direct command alias. Prefer
`buddy build components` in documentation and agent workflows.

Port: 3002 (configured in `config/ports.ts` as `admin`)

### Render performance

The dashboard dev action opts into STX's dependency-aware rendered HTML cache
with `renderCache: true`, `renderCacheVary: 'source'`, and no prewarming.
This is correct because static dashboard routes render source-derived shells
and load live records through `dashboardApi()` after hydration. A page's first
visit costs its own render (about a second); later visits come from the cache.
Prewarming rendered every route on the serving thread, and pages took 3-28s
while it ran (stacksjs/stacks#2964), so it stays off.

`renderCachePersist: true` keeps those renders in `storage/framework/stx/render-cache/`,
so a restart serves pages already rendered instead of rendering them again
(stacksjs/stacks#3035). A kept page is used only while nothing it was rendered
from has changed: its templates, every watched file, the lockfiles, `.env`
files and stx config. Watched roots therefore matter twice. Keep in `watchDirs`:

- the project and framework `resources/functions` roots, so a composable edit
  invalidates its client bundle;
- `config/` and `storage/framework/runtime/dashboard/`, which hold what the
  layout builds the sidebar from (`config/dashboard.ts` and the models
  manifest). Without them a restart after a config edit serves the old sidebar.

Anything else a dashboard server script reads at render time belongs in
`watchDirs` too. The models manifest is written only when its content changes,
so a restart alone does not discard the kept pages.

Do not add request-specific server output to a source-cached static dashboard
route. If a route must render cookies, identity, query-dependent data, or
another per-request value on the server, set `const __stx_skip_cache = true`
in its `<script server>` or change that server to request-varying cache
semantics. Dynamic file routes remain uncached. STX also refuses to cache a
recovered compiler-failure response, so a transient cold render cannot poison
later navigation.

### Runtime shell and responsive navigation

`buddy dev --dashboard` renders its shared shell from
`storage/framework/defaults/views/dashboard/layouts/default.stx`. Do not
mistake `storage/framework/defaults/resources/layouts/dashboard/default.stx`
for the active dev-dashboard layout. The resources layout is a reusable legacy
layout and changes there alone do not affect port 3002.

The runtime shell owns the fixed desktop `Sidebar`, content offset, role
filtering, active-route synchronization, Craft selection bridge, global search,
and toast layer. Keep those behaviors centralized in the layout. The mobile
drawer behavior belongs in `Dashboard/MobileSidebar.stx`, with the layout
passing the same `Sidebar` sections through its slot. This preserves one
navigation source and the existing sidebar theme across form factors.

Persisted shell appearance is applied with STX's
`@appearanceBootstrap({...})` directive before the shell markup. Keep the
storage key and defaults aligned with `composables/useAppearance.ts`. Never
replace it with raw `window`, `document`, or `localStorage` code in the layout.

Color mode has two controls over one preference. Settings → Appearance offers
Light, Dark and System. `Dashboard/DashboardColorModeSwitch.stx` sits in the
desktop top bar and the phone header on every dashboard, project mode or not,
and flips between light and dark in one press with `appearance.toggleColorMode()`.
From System it goes to the opposite of what the device shows. Read what is on
screen from `appearance.isDark()`, not from `colorMode()`, which can be `system`.

Dashboard themes are selected in Settings → Appearance. The Original
retains both existing sidebar styles. System Cleaner and imported version 1
JSON themes apply validated light and dark palettes to the shared shell and
components. Keep theme definitions in `views/dashboard/composables/dashboard-themes.ts`
and reusable styling in `styles/dashboard-theme.css`. Extend shared components
with semantic styling hooks or dashboard theme CSS variables so every theme
can use the same STX navigation, controls and page markup. Use fallbacks that
match The Original when referencing optional theme variables.

For the `sections` navigation style, build the sidebar links and home cards
from the same enabled dashboard sections. Each link opens
`/sections/{section}` with cards for its existing routes, including model
destinations nested in the expandable sidebar. Apply the same viewer role
requirements to the cards and sidebar links. Keep mobile navigation on the
shared sidebar instance.

Both dashboard servers expose the same theme stylesheet and synchronous
bootstrap. The bootstrap and the appearance picker share the same manifest
validator and read browser-local state. Keep both assets in the head when
publishing a custom dashboard layout that supports themes.

At widths below 1024px:

- Hide the fixed desktop sidebar and reset `[data-stx-content]` to
  `margin-left: 0`.
- Show the mobile menu bar and render the same Sidebar inside the drawer.
- Apply role filtering and active-route state to both sidebar panes.
- Trap focus inside the open drawer, close on Escape and STX navigation,
  restore focus to the menu button, and lock background scrolling with the
  native `useScrollLock()` composable.
- Verify `document.documentElement.scrollWidth <= innerWidth` at phone and
  tablet sizes.

At 1024px and wider, the desktop sidebar keeps its 250px width, fixed
placement, persisted collapse state, and `--stx-sidebar-width` content-shell
contract across themes.

The Settings layout keeps the Craft sidebar, search, and toolbar outside the
routed outlet. Settings links, search results, and history replace the detail
pane without a view transition. Keep individual Settings views inside that
outlet so opening a pane preserves the sidebar's focus and scroll position.
Use `SettingsPicker` for choices in Settings. It opens a Craft system menu
with the current choice checked and renders an ordinary select in the
browser. Use the shared Settings group, row, and switch for inline
preferences. When discarding changes needs confirmation, ask Craft for a
system dialog and use the shared confirm dialog on the web.
Use `SettingsCodeEditor` for Settings source. It wraps the shared STX editor
with incremental `ts-syntax-highlighter` tokenization and Settings keyboard
shortcuts.

### Reactive page components

Keep route views thin. Place stateful page implementations under
`storage/framework/defaults/resources/components/Dashboard/` and render them
from the route view as normal STX components. Use signals, `onMount`,
`useReactiveProp()`, and `defineEmits()` rather than direct DOM access or
page-global scripts.

Every async page needs loading, error, empty, and populated states. Dashboard
Actions should return persisted data only. Do not hide failed endpoints behind
sample or randomly generated rows.

### Action buttons

Use `Dashboard/UI/Button` for dashboard actions. Its primary variant is the
blue gradient used by the Deploy action on the Deployments page, and that is
the canonical primary action style across the dashboard.

```html
<Button @click="openCreate">
  <span aria-hidden="true" class="h-4 w-4 i-hugeicons-add-01"></span>
  Create
</Button>

<Button :loading="saving()" type="submit">Save changes</Button>
<Button :loading="saving()" type="submit" form="settings-form">Save from modal footer</Button>
<Button variant="secondary" @click="close">Cancel</Button>
<Button :loading="deleting()" variant="danger" @click="destroy">Delete</Button>
<Button tag="a" :href="exportHref()" :download="exportFilename()">Export</Button>
```

Use its `primary`, `secondary`, `outline`, `ghost`, `danger`, and `success`
variants instead of repeating color, border, radius, shadow, disabled, or
loading classes in feature components. Pass `href` for a statically known
navigation action. For a reactive link or download, set `tag="a"` so the
component renders the correct element during the server pass, then bind
`href` and `download`. Use `iconOnly` with `ariaLabel` for an icon action, and
`fullWidth` when the action must fill its container.

Keep semantic controls such as tabs, switches, pagination state, window
controls, dialog backdrops, and table row menus in their dedicated components.
They are controls, not alternate action-button styles.

### On/off settings are the switch

An on/off setting is `Dashboard/UI/Toggle.stx`, in a model's form and in every
hand-built page and dialog (stacksjs/stacks#3297, #3301). Do not write a
checkbox for one.

```html
<div class="p-3 border border-gray-200 rounded-lg dark:border-neutral-700">
  <Toggle v-model:checked="isActive" label="Enabled for redemption" description="Availability is stored separately from lifecycle status." labelPosition="left" />
</div>
```

- `v-model:checked` takes a signal or a key of a reactive object
  (`v-model:checked="drafts[field.key]"`). Where the state is read through a
  function (`isVisible(section.id)`), bind `:checked` and take
  `@update:checked`, which carries the new boolean.
- `labelPosition="left"` puts the name on the left and the switch on the
  right, the settings-row look. Without it the switch leads, which suits a
  short option in a row of options.
- `error` shows a refused save's message in place of the description, and
  `disabled` dims only the track, so a reason under a switch that cannot be
  turned stays readable.
- **Give it a box of its own inside a `space-y-*` stack.** That utility puts
  its margin on the component's scope wrapper, which makes no box, so a
  switch that is a direct child loses its spacing. Wrap it in a `div`, or use
  `flex flex-col gap-*` on the parent. The dev server says so when it sees it.
- A label that has quotation marks of its own goes in a constant and is bound
  with `:label`.

A native checkbox is still right for what is not an on/off setting: picking
rows, several of many (a post's tags, a token's scopes), an instruction for
this save only ("Clear stored password"), an acknowledgement, and "remember
me" or the terms on the sign-in forms. `tests/unit/dashboard-switch-contract.test.ts`
lists every one by file with its reason and fails on any other.

### A dialog asks with the shared controls

A hand-built dialog asks for a value with `Dashboard/UI/Input.stx`,
`Select.stx` and `Textarea.stx`, as a model's form does, never with a native
`<input>`, `<select>` or `<textarea>` and a copy of their classes
(stacksjs/stacks#3310). Every dashboard dialog is converted;
`tests/unit/dashboard-form-controls.test.ts` fails if one writes its own again,
and names the one native control a converted dialog keeps (the upload
dialog's file picker) with its reason.

```html
<Input v-model:value="name" label="Name" :maxLength="50" :required="true" />
<Input v-model:value="price" :label="'Price (' + currency() + ')'" type="number" min="0" :step="moneyInputStep(currency())" inputmode="decimal" :required="true" :error="price() !== '' ? priceError() : ''" />
<Select v-model:value="parentCategoryId" label="Parent category" placeholder="" :options="[{ value: '', label: 'Root category' }, ...parentOptions().map(option => ({ value: option.id, label: option.name }))]" />
<Textarea v-model:value="notes" label="Notes" :rows="3" :maxLength="500" />
```

- **Input** takes what the browser holds a value to: `min`, `max`, `step`,
  `maxLength`, `minLength`, `inputmode`, `:spellcheck="false"`, `list` (the id
  of a `<datalist>` kept beside it), plus `monospace` for a code, a key or a
  slug and `class` for what is added to the input itself (`uppercase`). A
  number input gets digits of one width without being asked.
- **Select** takes its choices as `:options`, each `{ value, label }`. A choice
  that may be left empty is one of the options and `placeholder=""`; a choice
  that must be made keeps a `placeholder`, which is shown and cannot be
  chosen. It keeps its choice when the options arrive after the value, which a
  search-then-pick field does every time.
- **A hint and an error are props.** `hint` is the sentence under the field;
  `error` takes its place and marks the field. Both can follow what is typed
  (`:hint`, `:error`).
- **The input reports text.** There is no `.number` or `.trim`: make a value a
  number, or trim it, where it is checked and where it is sent. `@input`,
  `@change` and `@blur` hand the handler the value, not the event.
- **Do not name a field as the Modal names its own.** A prop bound inside a
  `Modal`'s slot is first read in the Modal's own script, so a field called
  `description` opened showing the dialog's description text. The Modal's
  names are its props: `title`, `description`, `size`, `position`, `role` and
  the rest. Call the field `descriptionText`, `reviewTitle`. The test reads
  the Modal's props and fails on a collision.
- **Give it a box of its own inside a `space-y-*` stack**, as a switch needs.
- **Several of many is a `Checkbox` per option**, ticked when its id is in the
  list and adding or removing it as it is ticked. Loop on a wrapper, not on
  the component (a loop on a component tag loses its item in slot content):

  ```html
  <span :for="tagOption in tags()" class="contents">
    <Checkbox size="sm" :label="tagOption.name" :checked="tagIds().includes(tagOption.id)" @update:checked="chooseTag(tagOption.id, $event)" />
  </span>
  ```
- `Input` takes `autofocus` for the field a dialog focuses when it opens and
  `pattern` as a native input does, and `Textarea` takes `minLength`.
- **Keys arrive as the event.** `@keydown` on either hands over the
  `KeyboardEvent`, so the dialog says what Enter, Command+Enter or Escape
  does and can call `preventDefault()` or `stopPropagation()`; there are no
  `.enter` or `.meta` modifiers on a component.

### A list page filters with the shared controls

A list page's filter row is `UI/SearchFilter.stx` and `Select`, never a native
search box or dropdown with copied classes (stacksjs/stacks#3310). The same
test fails if one comes back, and names the few native ones left (a settings
form, a console, the search palette) with what they are.

```html
<div class="sm:col-span-2"><SearchFilter v-model:searchValue="search" placeholder="Search codes or products" ariaLabel="Search coupons" /></div>
<Select v-model:value="statusFilter" ariaLabel="Coupon status" placeholder="" :options="[{ value: 'all', label: 'All statuses' }, ...statuses().map(status => ({ value: status, label: status }))]" @change="reloadFilters" />
```

- **SearchFilter is the shared input with a search icon**, so it matches the
  dropdowns beside it. `ariaLabel` names the list it searches; a `class` on
  it sizes the whole field (`class="w-56"`).
- **It reports only what is typed**: `@search` does not fire as the page
  mounts, nor when the page sets the box itself (`search.set('')` to clear
  it), so a page that reloads on `@search` loads once.
- **A dropdown updates its value before `@change`**, so a handler that reloads
  reads the choice just made.
- A hidden label becomes `ariaLabel`. A visible word beside the dropdown
  ("Sort") stays, with the dropdown inside its label at `size="sm"`.

### The project switcher

The top of the sidebar names the project being served and opens a menu of
every Stacks project on the machine (`resources/components/Dashboard/ProjectSwitcher.stx`,
placed in the layout's `#header` slot under the window-controls strip).

A dashboard process serves exactly one project: its config, database
connection, routes and model globals are bound when it starts. Switching
therefore goes to the other project's dashboard, at that project's own
address, and never re-points the running one. Do not try to make a dashboard
page read another project's data.

- The button is rendered on the server with the project's name
  (`dashboardProjectIdentity()` in `resources/functions/dashboard/project-switcher.ts`),
  so the sidebar does not shift on hydration. The list is fetched in the
  browser when the menu opens, because the layout is rendered once and kept.
- The client lives in `functions/projects.ts` and talks to the dev dashboard
  server's `/__buddy/` routes. Picking a project whose dashboard is up goes
  straight there; otherwise the server asks the background daemon to start it
  and answers with the address once it is ready.
- It is drawn only on the developer's machine. The dev dashboard server sets
  `STACKS_DASHBOARD_PROJECTS=1`; a deployed dashboard has one project and no
  switcher.
- Each project has its own origin (a port reserved for it, the same every
  time), so appearance settings, the sign-in token and kept state are per
  project by construction.
- The sidebar's header and its scroll area are stacked at the same level, so
  the layout lifts the header (`:has([data-project-switcher][data-open="true"])`)
  while the menu is open. A new header control with a menu needs the same.

### Sidebar-aware overlays

The desktop sidebar is fixed and publishes its current width through
`--stx-sidebar-width` on the dashboard content shell. Fixed dialogs and
drawers must use the shared `dashboard-modal-layer` class so their interactive
surface starts beside that sidebar and returns to `left: 0` on mobile and in
the Craft native-sidebar shell. The class owns the layer's whole horizontal
box (`left`, `right` and `width`), so a drawer ends at the window's edge. A
dialog (`dashboard-modal-dialog` beside it) takes the whole window instead and
is centred on it: its `::backdrop` dims the whole window, sidebar included, so
centring it on the content alone looked off centre. Dialogs fade their dim in
and lift their panel into place on open, and run the reverse on close through
stx's `data-stx-if-transition` (a still copy of the dialog fades out, so its
text does not change as the state that closed it is cleared). The dim is the
dialog's own background, not its `::backdrop`, because the leaving copy is not
a modal dialog. Under `prefers-reduced-motion` the panel does not move and
closing is a short fade. Do not put a width utility (`w-screen`,
`w-full`) on an element that carries it: beside `left: 250px` that runs the
layer a sidebar's width past the window. The rule's selector is
`html .dashboard-modal-layer`, so it outweighs `inset-0` whichever stylesheet
loads last; a bare class did not, and dialogs moved depending on how the page
was reached.

Use `Dashboard/UI/Modal`, `Dashboard/UI/Drawer`, and
`Dashboard/UI/ConfirmDialog` for page dialogs, inspectors, forms, and
confirmations. They own native `<dialog>` behavior, scroll locking, focus
restoration, Escape and backdrop handling, accessibility labels, and the
sidebar-aware boundary. `Dashboard/Modals/BaseModal` and
`Dashboard/Modals/Popups/Alert` are compatibility wrappers over that same
primitive, not alternate overlay implementations.

Do not add a page-owned `fixed inset-0` overlay. A purpose-built application
surface such as the global command palette or mobile navigation may own a
custom layer only when the shared dialog or drawer semantics do not fit. It
must still use `dashboard-modal-layer` and provide complete keyboard, focus,
and ARIA behavior. Do not solve sidebar overlap by increasing z-index alone.

### Which pages are available

`config/dashboard.ts` controls bundled page sections through `sections`.
Set a section or data row to `{ enabled: false }` to remove its bundled views
and navigation. Content, Commerce, and Marketing require their corresponding
installed features. Pages backed by optional schema models, the serverless
mail inbox, or remote hosts are available when those resources are configured.

The standalone Buddy dashboard can still run when `dashboard.enabled` is
false. That flag controls dashboard integration in the app's own server.
Settings remains reachable for the dashboard itself. Disabling All Models
removes the index and keeps individual model pages. App views in
`resources/views/dashboard` keep precedence, and `nav` adds their links.

### Live dashboard audit

Start `./buddy dev --dashboard`, then run the dependency-free live audit from
the project root:

```bash
bun storage/framework/defaults/ai/skills/stacks-dashboard/scripts/audit.ts
# Or target a non-default origin:
bun storage/framework/defaults/ai/skills/stacks-dashboard/scripts/audit.ts --base-url http://127.0.0.1:3002

# Exercise hydrated navigation, console errors, failed requests, and layout:
bun storage/framework/defaults/ai/skills/stacks-browse/scripts/browse.ts crawl http://localhost:3002/ --max 500 --settle 350 --summary
```

Pass a base URL as the first argument when the dashboard is not on
`http://127.0.0.1:3002`. The audit discovers route views, model destinations,
and representative parameterized pages. It requests every page as both a full
document and an `X-STX-Router` fragment, then crawls every registered GET
dashboard API. It fails on missing page renders, invalid fragment contracts,
empty or non-HTML pages, unresolved component tags, 5xx or method-mismatch
APIs, HTML API fallbacks, invalid JSON, and HTTP-200 error payloads.

The dependency-free browser crawl follows the rendered link graph in a real
browser and fails on non-200 pages, console errors, failed subrequests, or
horizontal overflow. Seed source-only routes with repeated `--path` flags,
including optional or parameterized pages that the current data set does not
link. The HTTP audit and browser crawl cover different boundaries, so run both
for exhaustive dashboard work.

Run this after dashboard route, Action, STX, model, migration, or dev-server
changes. Record provider-backed or destructive success paths as explicit
environment boundaries. Never replace a failed live contract with sample data
or a fake success response.

## Dashboard API client

Use the shared `dashboardApi()` client for every dashboard network request,
including requests in stores and guest pages. Do not call `fetch()` directly
from dashboard views, components, composables, or stores. The shared client
adds the stored bearer token, same-origin credentials, JSON serialization,
the double-submit CSRF header for mutations, and normalized response errors.

Pass `auth: false` only for a deliberately public route such as password-reset
or invitation-link lookup. This disables the bearer header, not CSRF
protection. Keep the route path aligned with the registered Stacks route, for
example `POST /password/forgot`, rather than inventing a page-shaped API path.

Most dashboard APIs must be registered Actions so the router applies guards,
method metadata, rate limits, and default-on CSRF protection. If a development
handler must intentionally remain outside the router, call
`validateDevCsrfRequest()` before reading or mutating state. Never reproduce
the token comparison in a handler.

## Disclosed References

Load these reference files only when the task touches their scope:

- [Dashboard Model Write Contract](references/model-write-contract.md) - Per-model write allowlists, generic exposure rules, and observability hooks (Generic model exposure, What the dashboard may write to a model, Application observability).
- [Dashboard Components, Actions, and Model Integration](references/components-and-actions.md) - Built-in component inventory, dashboard actions, and model dashboard integration (Dashboard Components (250+), Dashboard Actions, Model Dashboard Integration).

## Gotchas
- Dashboard runs on port 3002 by default (separate from frontend on 3000)
- Dashboard components use STX templating with ts-css utilities
- Dashboard routes are registered from `storage/framework/defaults/routes/`, not from a generated type file
- Project Configuration reads and writes project TypeScript source under `config/`. Environment variables are edited in the Environment pane of the same Settings window.
- Models with `useApi` get generated REST actions and routes, not bespoke dashboard views
- `dashboard: { highlight: true }` makes models prominent in the dashboard
- Dashboard layout uses a sidebar + navbar pattern
- All dashboard actions are in `storage/framework/defaults/app/Actions/Dashboard/`
- Split repeated or stateful page regions into `.stx` components under `resources/components/Dashboard/`; pass reactive values with `useReactiveProp()` and communicate upward with `defineEmits()`
- Preserve the existing sidebar information architecture and styling when redesigning page content
- Use `dashboard-modal-layer` for every fixed dashboard dialog or drawer
- The live terminal component polls real deployment output and pauses while the document is hidden
