---
name: stacks-debugbar
description: Use for dev request inspection - debug messages, timeline measures, custom collectors, Sign-in-as, and visibility rules. Covers @stacksjs/debugbar and config/debugbar.ts.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Debugbar

`@stacksjs/debugbar` is the request inspector drawn at the foot of every page
in development: queries, timeline, logs, exceptions, events, cache, mail, jobs,
the request itself, and a "Sign in as" tab. It is the Stacks counterpart of
Laravel Debugbar. An app does nothing to install it: both servers wire it in.

## When it runs

Production: never. `isProductionEnvironment()` is decided from `APP_ENV`, the
loaded `config.app.env`, and `NODE_ENV` when `APP_ENV` is unset, before any
configuration is read. `bootDebugbar()` returns undefined there, so no hook,
endpoint, middleware, storage directory or script tag exists. `enabled: true`
cannot change that.

Otherwise `config.debugbar.enabled` decides: `false` is off, `true` is on, and
unset means on when the environment is `local` or `development` and the
`APP_DEBUG` environment variable is not false. `config.app.debug` is not
consulted: the app template defaults it to false.

A bar that does not appear is nearly always one of: the environment is not
`local` or `development`; `APP_DEBUG=false`; the request came from another
machine (see Safety); the path is in `except`; the response was compressed or
is not a full HTML document.

## What it collects

Two processes collect: the views server (page renders) and the API server.
Each finished request is written as JSON to `storage/framework/debugbar/`, one
file per request, capped at `storage.maxRequests` (200) and pruned oldest
first. Every response carries `X-Debugbar-Id` and a `Server-Timing` entry
`debugbar;desc="<id>"`; the views server passes both through its proxy, which
is how the bar finds the record of a `fetch` the page made.

Built-in collectors, each switchable with `collectors: { name: false }`:
`messages`, `timeline`, `queries`, `models`, `exceptions`, `logs`, `views`, `route`,
`events`, `cache`, `mail`, `jobs`, `auth`, `request`, `environment`.

Queries from both the query builder (`db.selectFrom(...)`) and the ORM model
layer (`User.find(1)`, eager relations, and statements inside `db.transaction()`
across SQLite, PostgreSQL, and MySQL) are observed through
`registerPersistentQueryHooks` in `@stacksjs/query-builder`. Hydrated model
counts are recorded via `onModelHydrate` in the `models` collector, with zero
hook overhead when the debugbar is disabled.

A statement repeated with identical bindings is a duplicate. A read whose
shape repeats `queries.nPlusOneThreshold` (5) times is flagged as a possible
N+1. `queries.slowThresholdMs` (100) marks slow statements.

## Messages and measures

```ts
import { debugbar } from '@stacksjs/debugbar'

debugbar.info('cart recalculated', { items: cart.items.length })
debugbar.warn('falling back to the default rate')
debugbar.addMessage('resolved tenant', 'tenancy')

const rates = await debugbar.measure('shipping rates', () => carrier.rates(cart))
debugbar.startMeasure('import')
debugbar.stopMeasure('import')
```

Every call is a no-op outside a collected request, so calls can stay in code
that also runs in production, in a worker or in a test.

## Custom collectors

```ts
import { registerCollector } from '@stacksjs/debugbar'

registerCollector({
  name: 'tenant',
  label: 'Tenant',
  collect: collection => ({ id: currentTenant()?.id, path: collection.url.pathname }),
})
```

`install(context)` attaches process-wide hooks once and returns a detach
function; `begin(collection)` runs as each request starts; `collect` returns
the section, which is written to disk as JSON and drawn as a tree in its own
tab. Registering is safe anywhere: nothing attaches unless the debugbar is
enabled. A collector registered under a built-in's name replaces it. What a
custom collector returns is stored as given: redact it yourself with `redact()`.

## Sign in as

The tab lists `config.debugbar.signInAs.users`, an async resolver returning
`{ id, name, email?, badge?, description? }[]`, or the first 25 rows of
`users` when unset. Only a listed user can be signed in as. Choosing one
POSTs `/__debugbar/sign-in-as`, which issues a token with
`Auth.loginUsingId`, sets the framework auth cookie and returns the token.
When `signInAs.tokenStorageKey` is set the bar writes the token to that
`localStorage` key, dispatches `stacks:debugbar:signed-in` on `window`, and
reloads. Sign out clears the cookie and the key and dispatches
`stacks:debugbar:signed-out`.

## Safety

Everything under `/__debugbar/` answers only a client on this machine asking
for a local hostname (`localhost`, `*.localhost`, `*.test`, loopback
addresses, or a local-looking `config.app.url`), with no non-loopback
`X-Forwarded-For` or `X-Forwarded-Host`. The same test decides whether a
request is collected and whether the script is injected. `allowRemote: true`
lifts it.

`sign-in-as`, `sign-out` and clearing records also require a same-origin
request (`Origin`, `Sec-Fetch-Site`) and the `X-Debugbar-Token` header, a
secret the page was served and that is stored in the storage directory.

Recorded data is redacted by name (authorization, cookie, set-cookie, and
password, token, secret or key-like fields) and, for bound statement values,
by shape (password hashes, JWTs, long tokens). Cookies are recorded by name
only.

## Wiring a server by hand

`createViewsDebugbar(options)` returns `{ onRequest, onResponse }` for a
`bun-plugin-stx/serve` server, or undefined when disabled. Call `onRequest`
first and synchronously in the server's hook, and `onResponse` last.
`installApiDebugbar(route)` registers the API middleware and returns false,
registering nothing, when disabled.

## Gotchas

- Never enable the debugbar or "Sign in as" impersonation in production; both are gated to local development (`config/debugbar.ts`).
- When wiring `createViewsDebugbar(options)` by hand, call `onRequest` first and synchronously in the request hook, and `onResponse` last; both return `undefined` when disabled.
- Sensitive fields and credentials are redacted through the debugbar redactor, but custom collectors must avoid capturing raw secrets or full bearer tokens.

Source: core/debugbar/src/{index,state,runtime,context,collectors,api,
storage,endpoints,guard,inject,middleware,views,redact,sql,frames}.ts,
collectors/ and client/. Retained evidence: the state, storage, redact, sql,
inject, endpoints, collectors, models-and-tx-queries, views and serve-e2e test
suites.
