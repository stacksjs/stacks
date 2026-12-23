# Dashboard Sections, Shell Architecture, Themes, and Live Audit

Deep reference for `stacks-dashboard`. Load when working on specific dashboard sections (Analytics, Commerce, Content/MediaHQ, Mail, Library/Page Builder, Settings, Deployments, Operations control plane, Security/Compliance), dashboard themes/render cache, Craft desktop settings, or running the live dashboard audit.

## Table of Contents

- [Dashboard route sections](#dashboard-route-sections)
- [Deployments and Operations control plane](#deployments-and-operations-control-plane)
- [Render cache and `watchDirs`](#render-cache-and-watchdirs)
- [Runtime shell, themes, Craft settings, and responsive breakpoints](#runtime-shell-themes-craft-settings-and-responsive-breakpoints)
- [Live dashboard audit](#live-dashboard-audit)

## Dashboard route sections

Dashboard views mount at the dashboard server root (never prefix links with `/dashboard`; `/api/dashboard/*` is reserved for dashboard data Actions). Sidebar visibility is controlled by `storage/framework/defaults/resources/functions/dashboard/sidebar.ts`.

- **Analytics & Monitoring:** `/`, `/analytics` (`web`, `pages`, `referrers`, `countries`, `devices`, `browsers`, `events`, `blog`, `marketing`), `/requests`, `/errors` (do not add a duplicate `/monitoring/errors`), `/jobs`, `/jobs/history`, `/queue`, `/queries`, `/queries/slow`, `/queries/history`.
- **Commerce:** `/commerce/{dashboard,pos,products,orders,customers,payments,coupons,gift-cards,categories,manufacturers,units,variants,reviews,taxes}`, `/commerce/waitlist/{products,restaurant}`, `/commerce/delivery/*`.
- **Content & MediaHQ:** `/content/{dashboard,posts,pages,authors,categories,tags,comments,files,blog,seo}` and `/library/media` (MediaHQ asset manager: `/api/dashboard/files*`, `/inspect`, `/transform` via `ts-images`, malware scan, AI auto-tagging, reusable `Content/MediaPickerModal.stx`).
- **Data:** `/data/{dashboard,users,subscribers,teams,activity}`, `/models`, `/models/{model}`, `/notifications/{dashboard,history}`.
- **Mail:** `/inbox`, `/inbox/{activity,captured,settings}`. Read captured mail via `GET /api/dashboard/email/captured` + `Actions/Dashboard/Email/captured-mail.ts`, and ALWAYS render email HTML inside `Email/EmailBodyPreview.stx` (sandboxed `srcdoc` iframe; never inject message HTML into the dashboard DOM).
- **Marketing:** `/marketing/{campaigns,lists,social-posts,reviews}`.
- **Library:** `/library/page-builder` (visual STX builder + AI generation; managed pages carry `{{-- @stacks-page-builder {...} --}}`, hand-authored `.stx` views open read-only), `/library/components`, `/functions`, `/releases`, `/packages`, `/dependencies`.
- **Onboarding & Appearance:** `/onboarding` (`dashboard-onboarding.ts`, `DashboardOnboarding.stx`), `/settings/appearance` (`DashboardThemeManager.stx`, `/api/dashboard/preferences`, saved per-account when deployed or per-project locally).
- **Settings & Infra:** `/settings` (`Cmd+,` opens General in Craft Settings window), `/settings/config/:section`, `/settings/{appearance,billing,mail,environment}`, `/settings/config/dns`, `/access-tokens`, `/cloud`, `/dns`, `/mailboxes`.
- **Utilities & Security:** `/health`, `/insights`, `/logs`, `/servers`, `/serverless`, `/realtime`, `/webhooks`, `/security/compliance` (SOC 2/HIPAA/GDPR readiness, Policy Library, evidence bundle), `/security/quarantine`, `/management/permissions`, `/kanban`, `/ci`, `/buddy`.

## Deployments and Operations control plane

- **Deployments (`/deployments`, `/deployments/{id}`):** composes `DeploymentList`, `DeploymentTable`, `DeploymentPreviewDialog`, `DeployScript`, `LiveTerminalOutput` (do not add separate `/deployments/scripts` or `/deployments/live-terminal` pages). Preview calls `POST /api/dashboard/deployments/preview` (`buddy deploy --dry-run --json`); scripts use `GET|PUT /api/dashboard/deployments/script`; terminal polls `GET /api/dashboard/deployments/terminal` and pauses when hidden. Rollback uses `POST /api/dashboard/deployments/rollback/preview` (`buddy deploy:rollback --dry-run`) then `POST /api/dashboard/deployments/rollback` with typed env confirmation; never hand-edit release links.
- **Operations (`/operations/{changes,scheduler,recovery,migrations,incidents,audit}`):** one sidebar entry (`Dashboard/Operations/OperationsNavigation.stx`). Durable operational state belongs in `Operations/control-plane.ts` (ts-cloud control plane), never in parallel dashboard JSON files or fake seeded data. Every mutating operator action resolves the authenticated actor and records a control-plane event (`trackOperatorOperation()` for bounded sync work, durable queue for backup/restore/provider work). Migrations start from `previewPendingMigrations()`, hash the plan, and use `reconcileMigrationLedger()` only for provable ledger drift.

## Render cache and `watchDirs`

`buddy dev:admin` enables STX dependency-aware HTML caching (`renderCache: true`, `renderCacheVary: 'source'`, prewarming off so serving threads never stall) and `renderCachePersist: true` in `storage/framework/stx/render-cache/` (auto-disabled in relay mode or non-default locale).

- Keep project/framework `resources/functions`, `config/`, and `storage/framework/runtime/dashboard/` in `watchDirs` so composable/config/sidebar edits invalidate cached renders.
- Never put request-specific data (cookies, user identity, query params) in a source-cached static dashboard view unless you set `const __stx_skip_cache = true` in `<script server>`. Dynamic file routes are never cached.

## Runtime shell, themes, Craft settings, and responsive breakpoints

- Active shell layout: `storage/framework/defaults/views/dashboard/layouts/default.stx` (NOT `defaults/resources/layouts/dashboard/default.stx`, which is a legacy 3-line stub).
- Persisted appearance boots via `@appearanceBootstrap({...})` synced with `composables/useAppearance.ts` (`DashboardColorModeSwitch.stx` calls `appearance.toggleColorMode()`; read `appearance.isDark()`).
- Light and dark themes are independent (`views/dashboard/composables/dashboard-themes.ts`, `dashboard-theme-library.ts`, `styles/dashboard-theme.css`, `--dashboard-motion-*`).
- Desktop Craft preferences: `desktopPresence` (`dock` | `menubar` | `both`), `openAtLogin`, and app icon picker (`resources/assets/images/app-icon.png` fallback).
- Below 1024px: desktop sidebar hides, `[data-stx-content]` resets `margin-left: 0`, and `Dashboard/MobileSidebar.stx` renders the same sidebar inside a focus-trapped drawer with `useScrollLock()`. Verify `scrollWidth <= innerWidth`. Above 1024px: 250px fixed sidebar (`--stx-sidebar-width`).
- Settings views stay inside the Settings layout outlet using `SettingsPicker` and `SettingsCodeEditor`.

## Live dashboard audit

Start `./buddy dev:admin --no-native`, then run both the HTTP contract audit and real-browser crawl:

```bash
bun storage/framework/defaults/ai/skills/stacks-dashboard/scripts/audit.ts --base-url http://127.0.0.1:3002
bun storage/framework/defaults/ai/skills/stacks-browse/scripts/browse.ts crawl http://localhost:3002/ --max 500 --settle 350 --summary
```

The HTTP audit checks every page as full HTML and as an `X-STX-Router` fragment, and every GET dashboard API, including an error payload behind a 200. The browser crawl verifies hydration, console errors, failed subrequests, and horizontal overflow. Neither covers the other, so run both. Pages nothing links to (optional or parameterized) need repeated `--path` flags on the crawl.
