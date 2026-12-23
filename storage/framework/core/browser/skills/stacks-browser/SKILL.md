---
name: stacks-browser
description: Use for frontend auth/billing/API helpers - useAuth, Stripe elements, browser API client. Covers @stacksjs/browser.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Browser

Use `@stacksjs/browser` for client authentication, API transport, browser models,
request error messages and imported billing/utilities. Imported availability is
different from an STX runtime global.

## Imports and runtime boundary

Import useAuth/authGuard, initApi/Fetch and needed helpers explicitly. The package
initializes browser API config as an import side effect, using public injected
config or same-origin /api; initApi is an optional override. autoInit itself is
internal, not a public entry export. window.StacksBrowser is a bag of utilities
and registered models, not proof that each name is attached as a bare global.
Read stacks-auto-imports for the actual STX runtime names.

The public query builder comes from bun-query-builder/browser, so client bundles
avoid server SQLite/child_process dependencies. configureBrowser/getBrowserConfig,
browserQuery/BrowserQueryBuilder/BrowserQueryError, browserAuth and
createBrowserDb/createBrowserModel are native browser exports. API access remains
subject to server routes, permissions and row scoping; a client model is not a
direct SQL connection or authorization layer.

## Authentication and session recovery

~~~ts
import { useAuth } from '@stacksjs/browser'

const session = useAuth()
const result = await session.login({ email: 'user@example.com', password: 'secret' })
~~~

useAuth returns shared client refs and login/register/logout/session methods.
Login returns a union including validation/refusal and a two-factor challenge;
inspect the result, rather than assuming a resolved call means signed-in state.
Browser state uses imported storage helpers, not direct document/window mutation
inside STX scripts.

First-party sign-in relies on the server's HttpOnly cookie. `authFetch()` sends
it, including the CSRF header on writes, and `fetchAuthUser()` confirms identity.
Migrate code that reads `localStorage.token` to those methods. `getToken()` is
empty for a cookie session. Explicit bearer packs, configured cross-origin
bearers, and refresh tokens live in this page's memory only. `AUTH_BEARER: true`
opts a custom same-origin API into the same memory-only bearer transport. On
reload the cookie remains usable until it expires. A storage event with no
credential clears the in-memory state in other tabs after successful sign-out.

refreshSession coalesces concurrent refresh attempts. A server refusal clears the
session and returns false; a network failure, 5xx, 408 or 429 keeps the existing
credential and returns false. authFetch retries the eligible request after
refresh using the native credential/CSRF flow. Cookie/session behavior and
refresh-token availability depend on server browser-session policy. A
fixed-lifetime login cannot be made renewable by keeping an old client refresh
token.

Only a 401 ends a session. fetchAuthUser shares one in-flight /api/me request
between concurrent callers. A network failure, 5xx, 403 or other non-401 answer
keeps token, user and isAuthenticated and resolves the last known user. 403 is
an authorization decision about a recognised identity, so the app should show
a forbidden state, not send the user to log in again. An unchanged /me answer
keeps the same user object, so effects do not re-run. A same-origin authFetch
401 that refresh cannot cure re-checks /api/me instead of signing out (signed
URLs and step-up checks also answer 401). Only that check's 401 clears the
session. A burst of such 401s makes one /me request, one clear and one
onSessionExpired(listener) call. Answers to requests sent before a new sign-in
are ignored. logout() does not fire onSessionExpired.

completeSocialLogin applies the native handoff through the same browser state and
strips its URL fragment. The default callback sends a one-use stx_handoff code.
Called with no argument, completeSocialLogin redeems it with a credentialed POST
to /auth/handoff (AUTH_HANDOFF_PATH); a refused or unreachable redemption
resolves null and leaves the existing session alone. An account with 2FA on
resolves `{ requires_two_factor, challenge_token }` instead, with nothing
stored: finish it with verifyTwoFactorLogin(challenge_token, code), as after
login() (stacksjs/stacks#3596). A stx_auth pack from a
custom callback still works. Use socialHandoffRedirect on the server; a
hand-built inline script writing token/user keys duplicates the
encoding/security contract.

authGuard controls client navigation. Guard server pages/actions independently.
It checks /api/me for a valid cookie, so a network blip on page load keeps the
user on the page. A 401 then, or any later session expiry on that page, redirects
to /login once.

## API transports and errors

initApi configures the browser query builder. The older Fetch facade has its own
baseURL/token/request path; do not assume initApi changes Fetch's baseURL.
Fetch.get uses query parameters, post/patch/put JSON bodies, and destroy sends
DELETE with query parameters. Non-2xx throws an error with status/data after
body parsing. Its methods return parsed response data, not query-builder Results.

For cookie writes prefer the native auth/composable request flow and
readCsrfToken/withCsrfHeader. The low-level Fetch facade is not that complete
session/CSRF abstraction. describeResponseError(status, body?) and
describeThrownError(error) normalize useful client messages and field errors.
Read request-error.ts before displaying raw server/provider data to a user.

## Models, billing and utilities

registerModelModules or loadBrowserModels(modules?) registers bundled model
definitions; loadBrowserModels is synchronous and does not dynamically scan
server app/Models over HTTP. Only definitions with traits.useApi.uri become
browser models, with server-only factories/validators stripped. getBrowserModel
returns a model or null; getBrowserModelNames lists the registered model entries.

Stripe helpers (loadCardElement/loadPaymentElement/confirmCardSetup/
confirmCardPayment/createPaymentMethod/confirmPayment) are imported exports;
Stripe.js and the public key are prerequisites. Server payment actions retain
authority over amounts, ownership and payment completion. Utility/composable
re-exports have their own signatures in utils/ and composables/; read the native
composable skill instead of copying another fixed inventory of globals.

## On-demand 3D model inspection

Import `createModelViewer`, `modelTransform` and the `ModelScene` type from
`@stacksjs/browser/model-viewer`. This narrow module has no boot side effect or
external renderer. It renders binary STL, boxes, square tubes and hollow/solid
cylinders through native WebGL. Node transforms use millimeters (or one consistent
caller unit), column-major matrices and Euler degrees. STL URLs must be same-origin.
The renderer owns pointer orbit, pinch/wheel zoom, keyboard controls, responsive
canvas sizing, one GPU buffer and abortable STL loads. Call `dispose()` on teardown.
Source/format/context failures report through `onStatus`; provide a fallback.

`<ModelViewer :scene="scene()" label="Frame inspection" poster="/drawing.png" />`
is the corresponding native STX component. Its scene prop is reactive. It includes
camera presets, loading/error states and accessible keyboard instructions. Theme
through inherited `--model-surface`, `--model-ink`, `--model-line`, `--model-height`
and `--model-mobile-height`. It does not perform CAD booleans, generate print files,
validate structural strength or prescribe mechanical settings. Keep manufacturing
geometry, export provenance and domain checks in the application.

Evidence: `core/browser/src/model-viewer.ts`, its retained geometry/parser tests,
and `tests/unit/model-viewer-component.test.ts` for live STX prop delivery.

## Source and evidence

`storage/framework/core/browser/src/index.ts`, auto-init.ts, model-loader.ts,
composables/useAuth.ts/useApi.ts/csrf.ts/request-error.ts and utils/fetch.ts.
Tests: client-bundle-safety.test.ts, use-auth-refresh.test.ts (refresh, session
resilience, burst expiry, authGuard, handoff code), auth.test.ts, csrf.test.ts,
request-error.test.ts and api-url.test.ts under core/browser/tests.


## Retry timing

`retry` and `calculateDelay` are available through the utilities entry. Retry
budgets must be finite non-negative safe integers; delays and backoff factors
must be finite non-negative numbers. Invalid options reject before invoking
work. Retry runs once plus the allowed retries, preserving the final error.
Backoff/jitter delays saturate at the platform timer maximum (2147483647 ms),
including numeric overflow. Large delays never fall through to one-ms timers.

## Gotchas

- **`getToken()` is empty for HttpOnly cookie sessions:** use `authFetch()` (sends credentials + `X-CSRF-Token` on writes) and `fetchAuthUser()` instead of reading `localStorage.token`.
- **403 never signs a user out:** only a verified 401 on `/api/me` clears the session and fires `onSessionExpired`; show a forbidden state on 403.
- **`initApi()` does not configure the legacy `Fetch` facade:** prefer `authFetch()` or STX `useFetch`/`useMutation` for cookie + CSRF flows.
- **`loadBrowserModels()` is synchronous over bundled definitions:** it does not scan `app/Models/` over HTTP, and only models declaring `traits.useApi.uri` register.
- **Always call `dispose()` on `createModelViewer()`** during component teardown to release GPU buffers, and keep STL URLs same-origin.
