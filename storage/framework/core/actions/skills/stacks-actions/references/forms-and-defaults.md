# HTML Form Responses, Precognition, Resource Contract, and Default Actions

Deep reference for `stacks-actions`. Load when building HTML-form actions (`refuse()`, `notice`, `next`, `requestContext.error`/`old`), Precognition validation probes, resource CRUD actions, or looking up built-in default framework action families.

## Table of Contents

- [HTML form refusal (`refuse()`) and flash validation](#html-form-refusal-refuse-and-flash-validation)
- [HTML form success (`notice` and `next`)](#html-form-success-notice-and-next)
- [Precognition probes, dependencies, and event actions](#precognition-probes-dependencies-and-event-actions)
- [Resource action contract (show, update, destroy)](#resource-action-contract-show-update-destroy)
- [Default framework action families](#default-framework-action-families)

## HTML form refusal (`refuse()`) and flash validation

Refusal format automatically follows the caller (`Accept: text/html` document/frame vs `fetch()`/API):

- **API / `fetch()`:** `422` `{ success: false, message: 'Validation failed', errors }`.
- **Browser HTML form (non-GET, same-origin):** `303` redirect back to the form page with a signed, 2-minute, one-use `stacks_form_flash` cookie (requires `APP_KEY`; drops secrets matching password/token/secret/key/card and files). An action or group with `apiResponse: true` always returns JSON.
- Read flash state in `<script server>`: `requestContext.error('email')`, `requestContext.errors()`, `requestContext.formError()`, `requestContext.hasErrors()`, `requestContext.old('email', fallback)`, `requestContext.oldValues('tags')`.
- For domain refusals inside `handle()`, `authorize`, or `before`, return `refuse()` from `@stacksjs/router` rather than hand-rolling `response.json({ error }, 400)`:

```ts
import { refuse } from '@stacksjs/router'

if (!cart) return refuse('Your cart is empty.', { status: 400 })
if (!deliversTo(zip)) return refuse('Postcode not supported.', { field: 'shipping_zip' })
```

- Repeated form field names coerce to `schema.array()`; ticked checkboxes (`on`) coerce to `schema.boolean()`. CSRF failures on same-origin HTML forms also flash back to the page; custom middleware can opt in by tagging thrown errors with `FORM_REFUSAL`.
- Run `buddy doctor` to statically check plain POST forms against their target Action's `validations`.

## HTML form success (`notice` and `next`)

When a browser HTML form succeeds and `handle()` returns data (object/array/string/null/JSON Response), Stacks redirects `303` back to the form page (while `fetch()` receives the raw JSON body). Declare `notice` and/or `next` rather than branching on `Accept` headers inside `handle()`:

```ts
export default new Action({
  name: 'CheckoutShippingAction',
  method: 'POST',
  async handle(request) {
    return { order_id: 42 }
  },
  notice: result => `Saved shipping for order #${result.order_id}`,
  next: result => `/orders/${result.order_id}`, // local app paths only; off-origin targets fall back
})
```

- Read the notice in `<script server>` with `const notice = requestContext.notice()`.
- Declare `handle` before `notice`/`next` when `handle` relies on inferred request types so TypeScript infers `result` (with `refuse()` stripped from `result`'s type).
- Actions returning an HTML `Response`, redirect, download, stream, or one-time secret page are passed through unchanged.

## Precognition probes, dependencies, and event actions

- **Precognition:** `Precognition: true` or `?_validate=1` runs declared `validations` only (narrowed by `Precognition-Validate-Only`) and stops before `authorize`/`before`/`handle`.
- **Per-action dependencies:** declare `dependencies` (exposed on `this.deps`) and swap external boundaries in tests with `overrideDependencies` / `resetDependencies` instead of global `mock.module()`.
- **OpenAPI metadata:** `responses`, `responseHeaders`, `requestHeaders` enrich OpenAPI output (they do not validate runtime responses).
- **Event actions:** set `invocation: 'event'`; event discovery invokes `handle(payload, event)` rather than passing an HTTP Request.

## Resource action contract (show, update, destroy)

1. Read resource IDs from `request.getParam('id')`, never the body.
2. Validate ID shape explicitly (safe positive integer -> 422 on malformed numeric IDs; UUID/string validation for string keys).
3. Validate update input with `model` / `validations` and normalize column keys via `toSnakeCaseKeys(request.all())` when calling DB services.
4. Core update services return `undefined` and destroy services return `false` when the row is absent; return `404` (never `200 null`, unconditional `204`, or `500`). Preserve `409` for uniqueness conflicts and `422` for domain/state validation.

## Default framework action families

- **Auth:** `LoginAction`, `RegisterAction`, `LogoutAction`, `RefreshTokenAction`, `CreateTokenAction`, `ListTokensAction`, `RevokeTokenAction`, `GetMeAction`, `CsrfTokenAction` (`GET /csrf-token`, `Cache-Control: no-store`), `PasskeyRegistrationAction`, `Password/{SendPasswordResetEmail,VerifyResetToken,PasswordReset}Action`.
- **Dashboard Settings (40+):** `Get{Category}SettingsAction` / `Update{Category}SettingsAction` for AI, Analytics, App, Cache, Cloud, Database, DNS, Email, Environment, FileSystems, Hashing, Library, Logging, Notifications, Payment, Ports, Queue, SearchEngine, Security, Services, Storage, Team, UI.
- **Commerce & Content:** CRUD actions for Products, Orders, Customers, Payments, Coupons, GiftCards, Reviews, Shipping, DeliveryRoutes, TaxRates, LicenseKeys, Posts, Pages, Authors, Categories, Tags, Comments.
- **System:** `HealthAction` (`GET /health` -> 503 if a required probe fails), count/deployment/job/notification/request-analytics actions.
