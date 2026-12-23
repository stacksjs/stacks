# Built-in Middleware, Loading Pipeline, and Representative Implementations

## Contents
- [Alias registry (`app/Middleware.ts`)](#alias-registry-appmiddlewarets)
- [Default middleware table](#default-middleware-table)
- [Middleware loading flow](#middleware-loading-flow)
- [Representative implementations](#representative-implementations)
- [Standalone auth middleware and source verification](#standalone-auth-middleware-and-source-verification)

## Alias registry (`app/Middleware.ts`)

`app/Middleware.ts` merges over framework defaults (not a replacement). Aliases are checked against `app/Middleware/` and framework defaults at compile time so typos like `{ auth: 'Auht' }` fail typecheck:

```typescript
import { defineMiddleware } from '@stacksjs/router'

export default defineMiddleware({
  'maintenance': 'Maintenance',
  'auth': 'Auth',
  'guest': 'Guest',
  'api': 'Api',
  'team': 'Team',
  'site': 'Site',
  'logger': 'Logger',
  'abilities': 'Abilities',
  'can': 'Can',
  'throttle': 'Throttle',
  'honeypot': 'Honeypot',
  'signed': 'Signed',
  'env': 'Env',
  'env:local': 'EnvLocal',
  'env:development': 'EnvDevelopment',
  'env:dev': 'EnvDevelopment',
  'env:staging': 'EnvStaging',
  'env:production': 'EnvProduction',
  'env:prod': 'EnvProduction',
  'role': 'Role',
  'permission': 'Permission',
  'verified': 'EnsureEmailIsVerified',
})
```

## Default middleware table

| Alias | Class | Priority | Description |
|---|---|---|---|
| `maintenance` | `Maintenance` | 0 | Maintenance mode gate with secret bypass URL, cookie, and IP allowlist |
| `auth` | `Auth` | 1 | Resolves bearer, token cookie, or `session_id`; stamps user and token |
| `api` | `Api` | 1 | Validates request accepts JSON |
| `guest` | `Guest` | 1 | Ensures user is not authenticated (login/register) |
| `env` | `Env` | 1 | Checks current environment |
| `logger` | `Logger` | 2 | Logs request method and URL |
| `abilities` | `Abilities` | 2 | Checks token abilities/scopes (`abilities:read,write`) |
| `honeypot` | `Honeypot` | 2 | Rejects filled `_hp`, `_renderedMs` under `config.forms.spam.minSubmitSeconds`, or links in name field; passes absent fields unless `honeypot:strict` |
| `can` | `Can` | 3 | Authorization gate (`can:update,post`) |
| `role` | `Role` | 3 | Checks user roles (`role:admin,editor`) |
| `permission` | `Permission` | 3 | Checks user permissions (`permission:edit-posts`) |
| `team` | `Team` | 3 | Ensures user belongs to team (`team:teamId`) |
| `verified` | `EnsureEmailIsVerified` | 4 | Verifies email is confirmed |
| `throttle` | `Throttle` | - | Rate limiting (`throttle:60,1`, `throttle:100,5m`, `throttle:1000,1h`) |
| `env:local` | `EnvLocal` | - | Local environment only |
| `env:development` / `env:dev` | `EnvDevelopment` | - | Development only |
| `env:staging` | `EnvStaging` | - | Staging only |
| `env:production` / `env:prod` | `EnvProduction` | - | Production only |

Environment negation classes (`EnvNotLocal`, `EnvNotDevelopment`, `EnvNotStaging`, `EnvNotProduction`) have no alias; reference by class name or invert the positive alias (`'!env:production'`).

## Middleware loading flow

1. Strip any leading `'!'` and remember inversion.
2. Look up the **whole** remainder in the merged alias map first (`'env:production'` matches as an alias; `'throttle:60,1'` splits into `{ name: 'throttle', params: '60,1' }`).
3. Check the middleware cache (loaded once per process).
4. Resolve alias (`'throttle'` -> `'Throttle'`; unaliased names PascalCase).
5. Load `app/Middleware/<Class>.ts` first (user override), falling back to `storage/framework/defaults/app/Middleware/<Class>.ts`.
6. Write params to `request._middlewareParams[name]`.
7. Wrap in inverter if step 1 saw `'!'` (only `Response` or status-carrying errors count as refusals; crashes like `TypeError` propagate).
8. Sort the combined chain by `priority` (lower runs first; default 10), then execute `await middleware.handle(req)`.

## Representative implementations

### Short-circuiting
```typescript
// 1. Error with statusCode
const error = new Error('Unauthorized') as Error & { statusCode: number }
error.statusCode = 401
throw error

// 2. Direct Response
throw new Response(JSON.stringify({ error: 'Rate limited' }), {
  status: 429,
  headers: { 'Retry-After': '60' },
})
```

### Default Auth middleware
`storage/framework/defaults/app/Middleware/Auth.ts` checks parsed bearer first, then the configured token cookie, then `session_id`. It loads the user, calls `Auth.setUser`, stamps `_authenticatedUser` (`AuthenticatedUser`, registered via `RequestTypeRegistry`) and `_currentAccessToken` (`AccessToken` with `scopes`) - both typed without casts. Minimal custom bearer guard:

```typescript
export default new Middleware({
  name: 'Auth',
  priority: 1,
  async handle(request) {
    const bearerToken = request.bearerToken()
    if (!bearerToken)
      throw new HttpError(401, 'Unauthorized. No token provided.')
    const isValid = await Auth.validateToken(bearerToken)
    if (!isValid)
      throw new HttpError(401, 'Unauthorized. Invalid token.')
  },
})
```

### Maintenance & Throttle patterns
```typescript
// Maintenance (priority: 0): checks isDownForMaintenance() + maintenancePayload()
// Secret bypass URL -> set cookie & redirect; bypass cookie / allowed IP -> continue; else throw maintenance response

// Throttle: parses request._middlewareParams?.throttle || '60,1' via parseThrottleString + createRateLimitMiddleware
```

## Standalone auth middleware and source verification

- `@stacksjs/auth` exports `authMiddleware` and `authMiddlewareHandler` (checks `request.bearerToken()` and raw `Authorization` header, calls `Auth.getUserFromToken()`, sets `Auth.setUser(user)`, `request._authenticatedUser`, and `request._currentAccessToken`).
- Source verification: `storage/framework/defaults/app/Middleware/Auth.ts`, `core/auth/tests/auth-middleware-entrypoints.test.ts`, and STX page middleware wiring (`loadMiddlewareHandlers`) in `core/actions/src/dev/views.ts` and `core/buddy/src/production-server.ts`.
