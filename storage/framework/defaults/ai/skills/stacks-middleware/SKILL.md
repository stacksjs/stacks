---
name: stacks-middleware
description: Use for HTTP middleware - classes, parameterized middleware, groups, pipeline. Covers app/Middleware/.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Middleware

Built into `@stacksjs/router`. Intercepts HTTP API routes and STX pages using one shared registry (`app/Middleware.ts`) and class directory (`app/Middleware/`).

## Key Paths

- Core router engine: `storage/framework/core/router/src/middleware.ts`, `stacks-router.ts`
- Alias registry & overrides: `app/Middleware.ts`, `app/Middleware/`
- Framework defaults: `storage/framework/defaults/app/Middleware/`
- Standalone auth middleware: `storage/framework/core/auth/src/middleware.ts`
- Tests: `storage/framework/core/router/tests/middleware.test.ts`

## Creating & Applying Middleware

```typescript
// app/Middleware/RateLimit.ts
import { Middleware } from '@stacksjs/router'

export default new Middleware({
  name: 'RateLimit',
  priority: 2, // lower runs first; default: 10
  async handle(request) {
    // Throw HttpError / Error with statusCode / Response to short-circuit; return void to continue
  },
})
```

Apply on routes, groups, or STX pages (never build a separate frontend middleware registry):

```typescript
// Per-route or group (nested groups accumulate middleware)
route.get('/dashboard', 'DashboardAction').middleware('auth').middleware('verified')
route.group({ prefix: '/api/v1', middleware: ['auth', 'throttle:60,1'] }, () => {
  route.get('/users', listUsers)
})
```

```stx
<script server>
definePageMeta({ middleware: ['auth', 'verified', 'role:admin'] })
</script>
```

## Reference Forms

| Written | Resolution |
|---|---|
| `'auth'` | Alias in `app/Middleware.ts`, or class name if unaliased (`'signed'` -> `Signed`) |
| `'!auth'` | Inverted: passes only when `auth` refuses with a `Response` or status-carrying error |
| `'throttle:60,1'` | `throttle` with `'60,1'` stored at `request._middlewareParams.throttle` |

Whole-string alias lookup runs **before** splitting on `:`, so `'env:production'` resolves to `EnvProduction` rather than `Env` with a param. STX page servers prepare `EnhancedRequest`, sort by `priority`, support exact colon aliases and `!alias`, and fail closed on unknown aliases.

## When to Read References

- Open [references/builtin-middleware.md](references/builtin-middleware.md) for the full `defineMiddleware` alias list, all 18 default middleware classes/priorities (`maintenance`, `auth`, `honeypot`, `throttle`, `env:*`, `EnvNot*`), the 9-step loading pipeline, `Auth`/`Maintenance`/`Throttle` examples, and standalone `@stacksjs/auth` middleware.

## Gotchas

- **Priority orders execution:** entries sort by `priority` (lower first, default 10) regardless of attach order; non-finite or negative values clamp to 10 with a warning.
- **`terminate()` does not exist** on `MiddlewareConfig`.
- **Inversion (`!alias`) ignores crashes:** a `TypeError` inside `Auth` propagates as a 500 rather than letting `!auth` through.
- **`app/Middleware.ts` merges over defaults**, whereas a file in `app/Middleware/<Name>.ts` completely replaces the default class of that name (inspect `defaults/app/Middleware/Auth.ts` cookie/session/token branches before replacing it).
- **`EnvNot*` classes have no alias:** use the class name (`EnvNotProduction`) or `'!env:production'`.
- **Middleware is cached after first load:** edits require a server restart. Request bodies are parsed before middleware, so `.input()`, `.query()`, and `.file()` are ready inside `handle()`.
