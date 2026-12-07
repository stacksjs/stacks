# Dashboard audit

Last refreshed: 2026-12-07

This is the current verification record for `./buddy dev --dashboard`. It
tracks the verified componentized dashboard inventory, runtime boundaries,
and automated contract suites.

## Current inventory

| Surface | Count |
|---|---:|
| Dashboard STX view files | 141 |
| Dashboard STX components | 380 |
| Dashboard Actions | 612 |
| Registered `/api/dashboard/*` routes | 385 |
| Registered GET `/api/dashboard/*` routes | 169 |
| Direct `fetch()` calls in dashboard views, components, and stores (outside allowlisted public multipart upload) | 0 |

The eleven models without `useApi` are internal, relationship-owned, or
provider-owned records: courier pings, order idempotency keys, order items,
errors, jobs, failed jobs, payment methods, payment products, payment
transactions, social accounts, and subscriptions. They are not missing generic
CRUD surfaces.

## Verified contracts

### Rendering and navigation

- `./buddy dev --dashboard` (and `buddy dev:dashboard` / `buddy dashboard`)
  starts on port 3002 by default (`DASHBOARD_PORT` / `PORT_ADMIN`).
- Full-page and STX fragment requests render for every static and dynamic route.
- STX uses `renderCache: true`, `renderCacheVary: 'source'`, and
  `prewarmRenderCache: false` (no prewarm workers on the serving thread), with
  `renderCachePersist: !relay && !dashboardLocale` keeping rendered shells across
  restarts when serving the default locale directly.
- Editing a watched route invalidates its rendered cache immediately; editing
  a dashboard composable invalidates the associated client bundle.
- The componentized catch-all renders the native not-found page with HTTP 404
  for both full-page and STX fragment requests.
- Rendered pages contain no unresolved PascalCase component tags, no leaked
  STX directives, and no duplicate emitted IDs.
- The live audit (`scripts/audit.ts`) covers all static destinations, all
  discovered model destinations, all 14 parameterized route families, catch-all
  404 responses, and CSRF enforcement on mutating endpoints with bounded
  concurrency.
- Headless desktop and narrow-viewport visual checks cover the componentized
  Terms of Service and Privacy Policy routes linked from registration.
- The fixed desktop sidebar keeps its existing style and content-width
  contract. Dialogs and drawers use `dashboard-modal-layer`.

### STX and componentization

- All non-layout route views are thin component mounts. Stateful
  implementations live under `resources/components/Dashboard/`, including
  guest authentication, webhooks, security quarantine, legal documents, and
  not-found pages.
- Project components under `resources/components/` resolve alongside the
  explicit framework dashboard component directory.
- Dashboard templates do not use `window.*`, `document.*`, or page-local DOM
  event wiring.
- Dashboard views, components, composables, and stores use `dashboardApi()`
  instead of direct `fetch()`.
- Shared STX runtime, router, generated Crosswind CSS, pooled component
  factories, scoped styles, and fragment scripts are deduplicated.
- STX dev-server preflight supports GET, HEAD, POST, PUT, PATCH, DELETE, and
  the Authorization and CSRF headers used by the dashboard and Craft.

### Actions, models, and security

- Every registered dashboard route resolves to an Action source file.
- Every dashboard Action declares method metadata matching its route.
- More than 150 direct client calls are checked against route method and path.
- Generic model writes follow the model's declared `useApi` capabilities.
- Aggregate and operational endpoints use dashboard-scoped Actions.
- Unsafe router Actions receive default-on CSRF validation.
- The direct development config editor calls the same canonical CSRF
  validator before a write.
- Password reset uses the registered `POST /password/forgot` route through
  `dashboardApi()` with `auth: false`, while retaining CSRF protection.
- Sensitive dashboard reads and writes use the dashboard guard boundary.

### Action controls

- `Dashboard/UI/Button.stx` is the only generic dashboard action component.
- Its primary variant is the Deployment `Deploy` gradient:
  `bg-gradient-to-b from-blue-500 to-blue-600`.
- The Deployment gradient appears nowhere else in dashboard source.
- Primary, secondary, outline, ghost, danger, success, and warning actions
  share sizing, focus, loading, disabled, link, and toggle behavior.
- Remaining native buttons are semantic state controls, table or card
  selectors, window controls, menu triggers, sort headers, or modal backdrops.

### Data integrity

- The 169 live GET dashboard API routes return JSON or their documented text
  payload with no hidden HTTP-200 error body. Static non-parameterized GET
  routes fail the audit if they return 404, 405, or 5xx.
- Generic model routes reject malformed slugs with HTTP 400 before deriving
  an ORM model or SQLite table name.
- Seeded image factories use stable Picsum sources instead of retired
  placeholder hosts. The repair migration preserves non-placeholder URLs.
- `buddy make:migration` generates executable, dialect-aware SQL migrations,
  matching the migration runner's discovery contract.
- Dashboard pages do not substitute mock, sample, random, or placeholder rows
  when an endpoint fails.
- Commerce, content, delivery, marketing, CI, deployments, models, mail,
  infrastructure, and settings surfaces use persisted or inspected source
  data.
- Deployment mutations reject missing confirmation and invalid environments
  before starting a process.

## Reproducible checks

```bash
./buddy dev --dashboard
bun storage/framework/defaults/ai/skills/stacks-dashboard/scripts/audit.ts
# Or target a non-default origin:
bun storage/framework/defaults/ai/skills/stacks-dashboard/scripts/audit.ts --base-url http://127.0.0.1:3002
bun storage/framework/defaults/ai/skills/stacks-browse/scripts/browse.ts crawl http://localhost:3002/ --max 500 --settle 350 --summary
bun test tests/unit/dashboard-*.test.ts
bun test storage/framework/core/actions/tests/dev-csrf.test.ts
bun run typecheck
bun run typecheck:app
bunx --bun pickier .
```

The focused contracts cover buttons, native STX bindings, route and Action
method alignment, model reads and writes, commerce mutations, deployment
guards, navigation source, sidebar behavior, toasts, and skill documentation.
The 2026-08-11 focused run completed 226 tests with 5,424 assertions and no
failures, followed by both TypeScript checks and a clean repository lint.

## Remaining verification boundaries

These are environment boundaries, not known source defects:

- Destructive success-path testing for every mutation needs a disposable
  database and storage fixture. The current project database is not modified
  merely to prove delete and update controls.
- Provider success paths for AWS, GitHub Actions, Stripe, mail delivery, DNS,
  and cloud resources require configured external credentials and isolated
  test resources. Disabled and error states are rendered and tested locally.
- Craft desktop window behavior requires the native desktop runtime. The web
  dashboard uses the same STX views, component library, API client, and
  sidebar-aware content contract.
- Production deployment behavior belongs to the build and deploy verification
  workflow. This audit covers the dashboard development server requested by
  `./buddy dev --dashboard`.

When one of these environments is available, add an automated fixture-backed
test or provider sandbox contract. Do not add a fake success response or
page-local workaround.
