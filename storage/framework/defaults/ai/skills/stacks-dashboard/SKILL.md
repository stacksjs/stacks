---
name: stacks-dashboard
description: Use for Stacks admin dashboard - views, model CRUD, analytics/CMS/jobs panels, 496 built-in dashboard components. Covers defaults/.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Admin Panel

The Stacks admin dashboard provides a full-featured admin panel with 140+ route views, 496 components, and a multi-section layout on port 3002 (`config/ports.ts` `admin`).

## Disclosed References

Load only when your task touches that area:

- [Dashboard Sections, Shell, Themes, Render Cache, and Live Audit](references/sections-and-development.md) - full route map (Analytics, Commerce, Content/MediaHQ, Mail, Page Builder, Settings, Deployments, Operations control plane), `renderCache`/`watchDirs`, themes, Craft settings, mobile drawer contract, and `scripts/audit.ts`.
- [Dashboard Model Write Contract](references/model-write-contract.md) - per-model write allowlists, generic exposure rules, and observability hooks.
- [Dashboard Components, Actions, and Model Integration](references/components-and-actions.md) - built-in component inventory, dashboard actions, and model dashboard integration.
- [Dashboard Subsystems and UI Control Patterns](references/dashboard-features-and-ui.md) - file manager, media pipeline, remote commands/terminals, reactive page components, dialogs, list filters, and sidebar-aware overlays.

## Key Paths

- Components: `storage/framework/defaults/resources/components/Dashboard/` (app overrides in `resources/components/Dashboard/`)
- Active dashboard views & layout: `storage/framework/defaults/views/dashboard/` (`layouts/default.stx`)
- Dashboard actions & API routes: `storage/framework/defaults/app/Actions/Dashboard/`, `storage/framework/defaults/routes/dashboard-api.ts`
- Sidebar navigation registry: `storage/framework/defaults/resources/functions/dashboard/sidebar.ts`
- Access config: `config/dashboard.ts`

## Starting and Auditing the Dashboard (Agents)

Never start bare `buddy dev:admin` from an agent session (it opens a native Craft window an agent cannot drive):

```bash
buddy admin --no-open            # background daemon server; prints URL and auto-stops when idle
buddy dev:admin --no-native      # foreground dev server without native window (for editing dashboard code)
buddy build components           # build component libraries
buddy admin:setup --url https://admin.example.com  # one-time first-admin bootstrap on a deployed dashboard
```

After dashboard changes, run the live HTTP audit + browser crawl documented in [references/sections-and-development.md](references/sections-and-development.md).

## Access Control

- **Route groups (`config/dashboard.ts`):** keyed by exact path prefix; each entry appends `role:...` after `auth` (gating `/api/commerce` does not gate `/dashboard/commerce` - name both).
- **Model APIs (`app/Models/`):** use `dashboard: { roles: ['admin'] }` (hides sidebar row AND gates generated routes; `enforce: false` hides row only) or `useApi.middleware`.
- **Sidebar filtering is presentation only** (never an auth gate).
- **SSR pages:** `definePageMeta({ middleware: ['auth', 'role:admin'] })`.
- **First admin on deploy:** `buddy admin:setup --url <origin>` (one-time 1h hashed token link) or `--email <addr>` (refuses once any admin exists).

## A Reduced Panel for a Client

`config/dashboard.ts` alone turns the dashboard into a business's own admin panel (`docs/dashboard/client-panel.md`); do not write views for it:

- `pages: ['/models/inquiry', { href, label, icon, roles }]` is the whole panel. Unlisted pages 404 and the model API refuses unlisted models. Logic: `defaults/resources/functions/dashboard/pages.ts`. A link to a built-in page (`/onboarding`, `/settings/*`) must first ask `dashboardPageVisibility()`.
- A client's panel keeps the standard layout, sidebar headings and colors. Change those only when asked.
- `brand: { name, logo, logoDark, theme }`. Name and `app-icon.png` head the sidebar, the logo the sign-in pages. `theme` is optional: the JSON Settings exports. Logic: `brand.ts` beside it.
- `deploy: { domain, port, apiPort }` makes `buddy deploy` run sites `admin` and `admin-api` from the main site's env (`core/buddy/src/deploy-dashboard.ts`). Then `buddy admin:setup` on the server.
- The client's words go on the model: `dashboard: { label, singular, columns, fields, writes: [], actions }`.
- Posts written in the panel need `STACKS_BLOG_CONTENT_DIR` outside the release, on every site.

## Dashboard API Client

Always use `dashboardApi()` for every dashboard network call (views, components, composables, stores) - never raw `fetch()`. It attaches the bearer token, same-origin credentials, JSON serialization, double-submit `X-CSRF-Token` header on mutations, and normalized errors. Pass `auth: false` only for intentionally public routes (such as `POST /password/forgot`); CSRF stays enabled. A dev handler outside the router must call `validateDevCsrfRequest()` before reading or mutating state.

## Gotchas

- **Dashboard views require the dashboard server:** pages under `resources/views/dashboard/**` render ONLY under `buddy dev:admin` (port 3002) or a dedicated deployed dashboard process. Served by the main views server (port 3000), they answer **HTTP 200 with an empty body** because their layout does not resolve.
- **Two dashboard layout paths exist:** the active dev/prod dashboard shell is `storage/framework/defaults/views/dashboard/layouts/default.stx` (Sidebar, Navbar, Toast, role gating). `defaults/resources/layouts/dashboard/default.stx` is a 3-line `<slot/>` stub - editing it does not affect port 3002, and creating `resources/views/layouts/default.stx` can shadow the dashboard layout.
- **Mount at root, not `/dashboard`:** dashboard page links use `/analytics`, `/models/User`, etc.; `/api/dashboard/*` is for data Actions.
- **Check both entry routes in QA:** direct page loads and sidebar SPA clicks can receive the utility sheet and layout `<style>` in different orders.
- **Split stateful regions into `.stx` components** under `resources/components/Dashboard/` using `useReactiveProp()`, `defineEmits()`, and `dashboard-modal-layer` for fixed dialogs/drawers.
- **Render captured/inbound email HTML only inside `Email/EmailBodyPreview.stx`** (sandboxed `srcdoc` iframe).
