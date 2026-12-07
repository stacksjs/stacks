# Dashboard Components, Actions, and Model Integration

Disclosed reference for `stacks-dashboard`. Return to [SKILL.md](../SKILL.md) for the core workflow and rules.

## Contents

- Dashboard Components (250+)
- Dashboard Actions
- Model Dashboard Integration

## Dashboard Components (250+)

### Layout Components
- `Navbar` - top navigation bar
- `Sidebar` - fixed desktop side navigation provided by the STX runtime
- `MobileSidebar` - responsive drawer around the same sidebar content
- `DashboardLayout` - reusable layout wrapper

### UI Components
- `UI/Button.stx`, `UI/Badge.stx`, `UI/Card.stx`, `UI/StatsCard.stx`, `UI/ChartCard.stx`
- `UI/Modal.stx`, `UI/Drawer.stx`, `UI/ConfirmDialog.stx`, `UI/Dropdown.stx`, `UI/DropdownItem.stx`
- `UI/Table.stx` (with `sortKey`, column filtering, pagination, and lazy formula-safe CSV export)
- `UI/Pagination.stx`, `UI/Tabs.stx`, `UI/Input.stx`, `UI/Select.stx`, `UI/Textarea.stx`, `UI/Checkbox.stx`, `UI/Toggle.stx`
- `UI/PageHeader.stx`, `UI/PageLayout.stx`, `UI/EmptyState.stx`, `UI/ErrorBanner.stx`, `UI/CopyButton.stx`, `UI/SearchFilter.stx`
- `Skeleton/` primitives (`SkeletonTable.stx`, `SkeletonCards.stx`, `SkeletonChart.stx`, `SkeletonDetail.stx`, `SkeletonForm.stx`, `SkeletonList.stx`)

### Action controls

- Use `Dashboard/UI/Button.stx` for every dashboard action. Do not add page-local
  primary, secondary, success, warning, or danger button styles.
- The `primary` variant is the canonical Deployment `Deploy` treatment:
  `bg-gradient-to-b from-blue-500 to-blue-600`.
- Keep native buttons only for controls whose visual state is their meaning,
  such as tabs, sort headers, color choices, and full-surface modal backdrops.
- Use `variant="secondary"` for supporting actions and `variant="danger"` for
  destructive confirmation actions.
- Use `tag="a"` whenever `href` is reactive, for example
  `<Button tag="a" :href="detailsPath()">Open details</Button>`. Server rendering
  cannot infer an anchor from a client-only reactive URL.
- When a submit action lives in a shared Modal footer, give the form a stable
  `id` and associate the action with `<Button type="submit" form="form-id">`.
  Do not duplicate the footer inside the form or use script-driven submission.
- Prefer component events and named slots over string callback props or
  `data-action` markers. A `data-action` attribute is only valid when an active
  host integration consumes that exact action.

### Feature Components
- Commerce: `CommerceProductsDashboard`, `CommerceOrdersDashboard`, `CommerceCustomersDashboard`, `CommerceCouponsDashboard`, `CommerceGiftCardsDashboard`, `CommercePaymentsDashboard`, `CommercePosDashboard`, `CommerceCategoriesDashboard`
- Content: `BlogPostsDashboard`, `ContentPagesDashboard`, `ContentTaxonomyDashboard`, `CommentsDashboard`, `SeoDashboard`, `FileManagerDashboard`
- Data and Models: `ModelRecordsDashboard`, `ModelRecordDetail`, `ModelRecordForm`, `ActivityLog`
- Mail: `InboxDashboard`, `EmailActivityDashboard`, `CapturedMailDashboard`, `InboxSettingsDashboard`, `EmailBodyPreview`
- Deployments: `DeploymentList`, `DeploymentTable`, `DeploymentPreviewDialog`, `DeployScript`, `LiveTerminalOutput`
- Operations, Queue, and Security: `JobHistory`, `QueueDashboard`, `WebhooksDashboard`, `QuarantineDashboard`, `QueryDashboard`, `ErrorDashboard`, `LogsDashboard`, `RemoteConsole`, `BuddyAssistant`
- Settings: `SettingsDashboard`, `SettingsCodeEditor`, `SettingsPicker`, `EnvironmentDashboard`, `PermissionsDashboard`

## Dashboard Actions

Located in `storage/framework/defaults/app/Actions/Dashboard/`:
- Settings actions - get and update typed settings
- Commerce actions - CRUD operations for commerce models
- Content actions - CRUD operations for content models
- Data actions - persisted model records and metrics
- Deployment actions - deploy, script, terminal, and history operations
- Job actions - job records and metrics
- Notification actions - notification records and delivery metrics
- Request actions - captured request analytics

## Model Dashboard Integration

Models with `dashboard: { highlight: true }` appear prominently:
```typescript
defineModel({
  name: 'Product',
  dashboard: { highlight: true },  // highlighted in dashboard
  traits: {
    useApi: { uri: 'products', routes: ['index', 'store', 'show', 'update', 'destroy'] }
  }
})
```

The `useApi` trait auto-generates REST actions and routes for the model. The
generic model explorer discovers the model separately. It does not generate a
custom dashboard page.

Use a dashboard-scoped Action when a page needs an aggregate response or a
purpose-built transport shape. Register it under `/api/dashboard/*` in
`storage/framework/defaults/routes/dashboard-api.ts`. Sensitive reads and all
writes must use the route file's `guard()` boundary so local development stays
usable while non-local environments require authentication and an admin role.

The dashboard dev server delegates `/api/*` requests to the Stacks router. It
does not delegate root-level application API groups such as `/payments/*`.
Dashboard pages must call a registered `/api/dashboard/*` Action instead of
hard-coding the separate API server port. User-scoped payment data is the
exception to the local no-auth guard: register it with `authenticatedGuard()`
so the bearer token is required even on localhost.

For stateful settings, persist through a model with `useApi` and explicit
middleware, then expose a narrow dashboard Action for the page. Keep account
identity fields read-only when their source of truth is `config/*.ts`.
