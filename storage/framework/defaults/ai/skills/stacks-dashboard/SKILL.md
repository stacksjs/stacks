---
name: stacks-dashboard
description: Use for the Stacks admin dashboard - route views, model CRUD, analytics/commerce/CMS/jobs panels, and 484 built-in dashboard components. Covers storage/framework/defaults/.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Admin Panel

The Stacks admin dashboard provides a full-featured admin panel with 140+ route views, 484 components, and a multi-section layout.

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
- `/errors` - error tracking and analysis (do not re-introduce a duplicate `/monitoring/errors` view)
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
- `/content/files` (**MediaHQ**), `/content/blog`, `/content/seo` - MediaHQ digital asset manager (folders, uploads, malware scanning, favorites, tags, AI vision auto-tagging, `/api/dashboard/files/inspect` dimensions/dominant color/variants, and `/api/dashboard/files/transform` non-destructive image transform studio via `ts-images`), blog operations, and SEO
- Reusable `Content/MediaPickerModal.stx` connects MediaHQ directly into `/library/page-builder` (`hero` and `content-split` image fields) with in-modal upload and live canvas previews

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
- `/library/page-builder` - visual STX page builder, AI page generation (`POST /api/dashboard/page-builder/generate`), and direct `./resources/views` + `./resources/components` synchronization (`GET|DELETE /api/dashboard/page-builder`, `POST /api/dashboard/page-builder/save`). Managed visual pages carry a leading `{{-- @stacks-page-builder {...} --}}` comment for lossless round-tripping; hand-authored `.stx` views open in read-only source inspection mode and cannot be overwritten without explicit confirmation or deleted through the builder
- `/library/media` (**MediaHQ**, also aliased at `/content/files` when CMS is enabled) - digital asset manager built on `/api/dashboard/files*` with folders, multi-file uploads, malware scanning, favorites, tags, AI vision auto-tagging, `/api/dashboard/files/inspect` (dimensions, aspect ratio, dominant color, derivatives), `/api/dashboard/files/transform` (non-destructive `ts-images` studio), and `Content/MediaPickerModal.stx` integrated into `/library/page-builder`
- `/library/components` - component browser
- `/functions` - function registry and scaffold
- `/releases` - release management
- `/packages`, `/dependencies` - package and dependency inspection

### Onboarding and saved appearance

`/onboarding` is the tour for first-time viewers. Open it again with **Show
onboarding** in Settings or Spotlight. The steps live in the dashboard's
`dashboard-onboarding.ts` composable and render through `DashboardOnboarding.stx`.
Use a stable step ID and the existing heading, navigation, and completion flow
when adding a page. Operators use `buddy admin:setup` (alias: `buddy dashboard:setup`) to create or promote the
first administrator of a deployment.

Settings → Appearance uses the same independent light and dark theme choices
as onboarding. `DashboardThemeManager.stx` manages imports, exports, and editing.
Keep the theme-format table in sync with `parseDashboardTheme()` and the editor
labels. Appearance, themes, and onboarding use `/api/dashboard/preferences` and
the first-paint preference cache. A deployed dashboard saves these groups by
account. A local dashboard saves them by project.

User guides cover [onboarding](https://stacksjs.com/docs/dashboard/onboarding),
[themes](https://stacksjs.com/docs/dashboard/themes), and
[preferences](https://stacksjs.com/docs/dashboard/preferences).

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

### Utilities and Security
- `/health`, `/insights`, `/logs` - operational health and logs
- `/servers`, `/serverless`, `/realtime` - runtime infrastructure
- `/webhooks` - outbound webhook endpoints, secret rotation, test events, and delivery redelivery
- `/security/compliance` - live SOC 2, HIPAA, and GDPR readiness checks, AWS CloudFormation (`--cloud`) controls, written Policy Library (10 downloadable `.md` templates), cross-framework Criteria Catalog, auto-detected Subprocessor & Vendor Risk Catalog, live Dynamic Risk Assessment Register, Personnel Readiness checklist, JSON exports, and owner-only (`0700`) auditor evidence bundle collection
- `/security/quarantine` - quarantined upload inspection, release, and permanent deletion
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

### First administrator on a deployed dashboard

After `buddy migrate`, run `buddy admin:setup --url https://admin.example.com`
on the server. It writes the one-time link to the terminal, keeps only the
token hash in the database, and expires the link in one hour. Use
`buddy admin:setup --email operator@example.com` to grant the configured
administrator role to an existing account. Both operations refuse once an
administrator exists. The production page gate permits `/setup` while signed
out. The API validates and consumes the token, issues the browser session,
and leaves required MFA enrollment in force.

## Dashboard Development

```bash
buddy dev --admin            # start admin panel dev server (alias: --dashboard, -d)
buddy dev:admin              # direct command (alias: dev:dashboard)
buddy admin                  # shortcut to open in background (alias: dashboard)
buddy build components       # build component libraries
```

An agent asked to start the admin panel has two right answers. Neither is a bare
`buddy dev:admin`, which opens a native window an agent cannot see or
drive:

- `buddy admin --no-open` when someone only needs it up: it starts in the
  background, prints its address, and stops itself once nobody uses it.
- `buddy dev:admin --no-native` when the work is on the admin panel itself:
  the foreground server, without the window.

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

`renderCachePersist: true` keeps those renders in `storage/framework/stx/render-cache/`
(automatically disabled when running in relay mode or under a non-default
dashboard locale), so a restart serves pages already rendered instead of
rendering them again (stacksjs/stacks#3035). A kept page is used only while nothing it was rendered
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

`buddy dev --admin` renders its shared shell from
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
Auto, Light and Dark preview cards. `Dashboard/DashboardColorModeSwitch.stx` sits in the
desktop top bar and the phone header on every dashboard, project mode or not,
and flips between light and dark in one press with `appearance.toggleColorMode()`.
From Auto it goes to the opposite of what the device shows. Read the rendered
appearance from `appearance.isDark()`. The stored value for Auto is `system`.

Settings → Appearance also controls animation. Natural is the default, Snappy
shortens transitions, and Off applies zero-duration timing. The browser's Reduce
Motion setting takes precedence. Dashboard views and overlays use the
`--dashboard-motion-*` duration and easing properties from `styles/dashboard-theme.css`.

The App icon picker saves a choice for the current viewer. It updates the browser
favicon immediately and forwards to Craft's dock/tray icon hooks when running in
a native window. A local Craft dashboard reads the same saved choice the
next time its window opens. Your app’s icon uses
`resources/assets/images/app-icon.png` when present and the default Stacks icon
otherwise. The Glacier and Midnight variants ship with the framework.

Desktop app settings under Settings → Appearance also persist `desktopPresence`
(`dock`, `menubar`, or `both`, defaulting to `dock`) and `openAtLogin` (`false`
by default) per viewer. On macOS, `menubar` launches Craft with `--system-tray`
and `--hide-dock-icon` and toggles Dock visibility via `window.craft.app`;
`both` launches with `--system-tray`; `openAtLogin` calls
`window.craft.autoLaunch`. Windows and Linux ignore macOS Dock-only options and
login-item calls gracefully.

Light theme and Dark theme are independent. The active side controls the
dashboard's layout, navigation, overview and corner radius. The Original
retains both existing sidebar styles. System Cleaner and imported version 1
JSON themes apply validated palettes to the shared shell and components.
The picker shows bundled themes before account themes and searches their names
and descriptions. To add a bundled theme, edit `dashboard-theme-library.ts`
beside `dashboard-themes.ts`. The contrast test checks both palettes for
normal text, muted text, accent labels, and overview headings.
Tint with theme is on by default. Turning it off keeps the sidebar and window
frame neutral while the content keeps its theme. Keep theme definitions in `views/dashboard/composables/dashboard-themes.ts`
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

### Live dashboard audit

Start `./buddy dev --admin`, then run the dependency-free live audit from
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

- [Dashboard Subsystems and UI Control Patterns](references/dashboard-features-and-ui.md) - File manager, media pipeline, remote commands/terminals, reactive page components, action buttons, switches, dialogs, list filters, project switcher, and sidebar-aware overlays.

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
