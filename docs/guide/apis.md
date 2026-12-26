---
title: Application APIs
description: "Stacks makes it easy to build robust APIs with automatic route generation, request validation, authentication, and documentation. Create RESTful or GraphQL..."
---
# APIs

Stacks makes it easy to build robust APIs with automatic route generation, request validation, authentication, and documentation. Create RESTful or GraphQL APIs with minimal boilerplate.

## Overview

Stacks API features:

- **Auto-generated routes** - Routes from model definitions
- **Request validation** - Type-safe validation
- **Authentication** - Built-in auth middleware
- **Rate limiting** - Protect against abuse
- **API versioning** - Version your endpoints
- **Documentation** - Auto-generated OpenAPI docs

## Quick Start

### Creating an API

APIs are automatically generated from your models:

```typescript
// app/Models/Post.ts
import { defineModel } from '@stacksjs/orm'

export default defineModel({
  name: 'Post',
  table: 'posts',

  traits: {
    useApi: {
      uri: 'posts',
      routes: ['index', 'show', 'store', 'update', 'destroy'],
    },
  },

  attributes: { /* … */ },
} as const)
```

This generates:

- `GET /api/posts` - List posts
- `GET /api/posts/:id` - Get single post
- `POST /api/posts` - Create post
- `PUT /api/posts/:id` - Update post
- `DELETE /api/posts/:id` - Delete post

## Route Configuration

### Customizing Routes

```typescript
// app/Models/User.ts
export default defineModel({
  name: 'User',

  traits: {
    useApi: {
      // Base URI — routes are served under /api/<uri>
      uri: 'users',

      // Only generate these
      routes: ['index', 'show', 'store'],

      // Applied to every generated route
      middleware: ['auth'],
    },
  },
} as const)
```

### Choosing Which Models Publish an API

By default only your own models (those in `app/Models`) get these routes. The
framework's own `useApi` models (`Product`, `Order`, `Review`, `Comment`,
`Tag`, and around 80 more) publish nothing until you ask for them in
`config/security.ts`:

```typescript
// config/security.ts
export default {
  api: {
    // 'own' (the default): only the models in app/Models (an override of a framework model counts as yours)
    // 'all': every useApi model, the framework's included
    // 'none': no generated model APIs
    models: ['own', 'Product'],
  },
} satisfies SecurityConfig
```

A list of model names picks exactly those, and `'own'` can be one of them:
`models: ['own', 'Product']` serves your models plus the framework's
`Product`. Names match case-insensitively. A listed model still needs its own
`useApi` trait, because this setting narrows the set and never adds an API.
A name that matches no `useApi` model is reported at boot.

`STACKS_MODEL_APIS` overrides the config, in the same spellings
`STACKS_DEFAULT_ROUTES` uses:

```bash
STACKS_MODEL_APIS=own
STACKS_MODEL_APIS=own,Product
STACKS_MODEL_APIS=none
```

The OpenAPI document follows the selection, so `buddy generate:openapi`
documents neither the paths nor the schemas of a model you switched off.
Turning a model's API off does not unload the model: `?include=` on a model
you still serve can load its relations through it.

### Framework Default Routes

Stacks ships default routes of its own - auth, the admin dashboard's REST
surface, and email webhooks - registered *after* your routes, so anything you
declare yourself always wins.

Pick which of them you mount with `STACKS_DEFAULT_ROUTES`:

```bash
# Auth only: login, register, logout, refresh/revoke, passkeys, 2FA, password reset
STACKS_DEFAULT_ROUTES=auth

# Several bundles
STACKS_DEFAULT_ROUTES=auth,email

# Everything (the default when the variable is unset)
STACKS_DEFAULT_ROUTES=all

# Nothing
STACKS_DEFAULT_ROUTES=none
```

Available bundles are `auth`, `dashboard`, `delivery`, `email`, `forms`, `payments` and `storefront`. `payments` mounts `POST /webhooks/payments`, which verifies a delivery with the configured payment driver and applies its payments and refunds to orders. `storefront` mounts the cart, checkout and buyer-review endpoints, and the default `/products`, `/products/{slug}`, `/cart`, `/checkout` and `/orders` pages follow it. Like `delivery`, both mount with the `commerce` feature when no bundles are named.
Unset means all of them, so an app that says nothing keeps the behaviour it
already had. Each is still gated on its own feature, so naming a bundle in an
app that has the feature switched off mounts nothing.
`STACKS_SKIP_DEFAULT_ROUTES=1` still means "none" and is still supported.

This exists so an app can mount `/login` and 2FA without also mounting the
AI, voice and admin routes that share `dashboard.ts`. Before it,
the only way to avoid those was to turn everything off and re-declare the auth
routes by hand, rate limits included.

One asymmetry worth knowing, because it is confusing when you hit it: turning
bundles off stops framework **routes** from registering, but framework
**actions** still resolve. A route you declare yourself can point straight at
one:

```typescript
// routes/api.ts — works with STACKS_DEFAULT_ROUTES=none,
// with no file in app/Actions/
route.post('/login', 'Actions/Auth/LoginAction').rateLimit(5, 'minute')
```

The framework's default **pages** follow the bundles. Unless `config/ui.ts`
sets `defaultViews`, the auth pages (`/login`, `/register`, `/forgot-password`,
`/password/reset/{token}`, `/auth/magic/{token}`) are served only while `auth`
is mounted, and the demo storefront (`/products`, `/cart`, `/checkout/*`, `/orders/{id}`)
only while `dashboard` is, because that is where its routes live. The error
pages and `/coming-soon` are always served. An app that mounts nothing no
longer answers 200 on a login form that posts into a 404.

If you declare the routes yourself, as above, the views server cannot see
that, so serve the page yourself too. Every default page is a thin view over a
framework component, so the smallest copy is one line (the framework's own
`login.stx` also renders social sign-in buttons; copy that file instead if you
use them):

```html
<!-- resources/views/login.stx -->
<LoginDashboard />
```

`defaultViews: true` in `config/ui.ts` also brings the pages back, all of them
and whatever is mounted, which is what an unset `defaultViews` used to mean.

### Manual API Routes

```typescript
// routes/api.ts
import { route } from '@stacksjs/router'

route.group({ prefix: '/v1' }, () => {
  route.get('/posts', 'Actions/PostIndexAction')
  route.get('/posts/{id}', 'Actions/PostShowAction')
  route.post('/posts', 'Actions/PostStoreAction')
  route.put('/posts/{id}', 'Actions/PostUpdateAction')
  route.delete('/posts/{id}', 'Actions/PostDestroyAction')

  route.post('/posts/{id}/publish', 'Actions/PostPublishAction')
  route.get('/posts/{id}/comments', 'Actions/CommentIndexAction')
})
```

Routes in `routes/api.ts` are already served under `/api`, so the group above
lands at `/api/v1/posts`. Register route files in `app/Routes.ts`.

## Custom actions

The generated routes cover CRUD. Anything beyond that is an action you write and
point a route at - there is no controller layer.

```typescript
// app/Actions/PostIndexAction.ts
import { Action } from '@stacksjs/actions'

export default new Action({
  name: 'PostIndexAction',
  description: 'Lists published posts with their author',

  async handle(request) {
    return Post.with('author')
      .where('status', 'published')
      .orderByDesc('created_at')
      .paginate({
        page: Number(request.query('page') ?? 1),
        perPage: Number(request.query('perPage') ?? 20),
      })
  },
})
```

```typescript
// app/Actions/PostStoreAction.ts
import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'

export default new Action({
  name: 'PostStoreAction',
  description: 'Creates a post owned by the authenticated user',

  validations: {
    title: { rule: schema.string().max(200) },
    content: { rule: schema.string() },
  },

  async handle(request) {
    return Post.create({
      title: request.get('title'),
      content: request.get('content'),
      author_id: request.user.id,
    })
  },
})
```

`validations` runs before `handle`, so a failing request never reaches your
logic. Register the action in a route file:

```typescript
// routes/api.ts
route.get('/posts', 'Actions/PostIndexAction')
route.post('/posts', 'Actions/PostStoreAction').middleware(['auth'])
```

### Authentication

```typescript
// app/Actions/Auth/LoginAction.ts
import { Action } from '@stacksjs/actions'
import { Auth } from '@stacksjs/auth'
import { schema } from '@stacksjs/validation'
import { response } from '@stacksjs/router'

export default new Action({
  name: 'LoginAction',
  description: 'Exchanges credentials for an access token',

  validations: {
    email: { rule: schema.string().email() },
    password: { rule: schema.string() },
  },

  async handle(request) {
    const user = await Auth.attempt({
      email: request.get('email'),
      password: request.get('password'),
    })

    if (!user)
      return response.error('Invalid credentials', 401)

    return { user, token: await Auth.createToken(user) }
  },
})
```

Stacks ships these as default actions under
`storage/framework/defaults/app/Actions/Auth/`. Create the same path under
`app/` to override one.

## API Resources

### Transforming Responses

`buddy make:resource UserResource` scaffolds one. Resources extend
`JsonResource` from `@stacksjs/api`, and the model is `this.resource`:

```typescript
// app/Resources/UserResource.ts
import type { Request } from '@stacksjs/router'
import { JsonResource } from '@stacksjs/api'

export default class UserResource extends JsonResource<User> {
  toArray(request?: Request): Record<string, any> {
    return {
      id: this.resource.id,
      name: this.resource.name,
      email: this.resource.email,
      avatar: this.resource.avatar_url,

      // Only for callers who should see it.
      secret: this.when(request?.user?.isAdmin, this.resource.secret),

      // Only when the relation was eager-loaded, so a resource cannot
      // trigger a query per row.
      posts: this.whenLoaded('posts', () => PostResource.collection(this.resource.posts)),
      posts_count: this.whenCounted('posts'),

      created_at: this.resource.created_at,
      updated_at: this.resource.updated_at,
    }
  }
}

// Usage
return new UserResource(user).toResponse()
return UserResource.collection(users).toResponse()

// With extra top-level data
return new UserResource(user)
  .withAdditional({ message: 'Success' })
  .toResponse()
```

### Resource Collections

```typescript
// app/Resources/PostResource.ts
import { JsonResource } from '@stacksjs/api'

export default class PostResource extends JsonResource<Post> {
  toArray(): Record<string, any> {
    return {
      id: this.resource.id,
      title: this.resource.title,
      excerpt: this.resource.content.substring(0, 200),
      author: new UserResource(this.resource.author).toArray(),
      created_at: this.resource.created_at,
    }
  }
}

// A collection, with extra top-level data
return PostResource.collection(posts)
  .withAdditional({ meta: { total: posts.length } })
  .toResponse()
```

For a paginated response, `fromPagination` builds the `meta` and `links`
(`current_page`, `last_page`, `from`, `to`, `total`) rather than you assembling
them:

```typescript
import { PaginatedResourceCollection } from '@stacksjs/api'

return PaginatedResourceCollection.fromPagination(posts, PostResource, {
  currentPage: 1,
  perPage: 20,
  total,
  baseUrl: '/api/posts',
}).toResponse()
```

## Pagination

### Automatic Pagination

```typescript
async index(request: Request): Promise<Response> {
  const posts = await Post.query()
    .paginate(request.query.page || 1, request.query.per_page || 15)

  return this.json(posts)
}

// Response:
// {
//   data: [...],
//   meta: {
//     current_page: 1,
//     per_page: 15,
//     total: 100,
//     last_page: 7
//   }
// }
```

### Cursor Pagination

```typescript
// Newest first. End the order with the id so posts created in the same
// second keep a stable place. A cursor owns the ordering, so there is no
// orderBy(): pass the columns and the direction instead.
const page = await Post.where('published', true)
  .cursorPaginate(15, null, ['created_at', 'id'], 'desc')

// page.next_cursor and page.prev_cursor are opaque strings, or null when
// there is no such page. Inside a request, `?cursor=` is read for you, so the
// call above already continues from the cursor the client sent back.
```

`Post.simplePaginate(15)` skips the `COUNT(*)` that `paginate()` runs and only
reports whether another page follows.

## Rate Limiting

### Route-Level

```typescript
route.group({
  middleware: ['throttle:60,1'], // 60 requests per minute
}, () => {
  route.post('/login', 'Actions/Auth/LoginAction')
})
```

### Custom Rate Limits

Rate limiting ships as the `throttle` middleware - attach it to a route with a
Laravel-style pattern:

```typescript
// routes/api.ts
route.get('/posts', 'Actions/PostIndexAction').middleware('throttle:60,1')    // 60/minute
route.post('/uploads', 'Actions/UploadAction').middleware('throttle:10,30s')  // 10/30 seconds
route.get('/search', 'Actions/SearchAction').middleware('throttle:1000,1h')   // 1000/hour
```

It keys on the authenticated user when there is one and the IP otherwise, adds
`X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset` to every
response, and answers 429 with `Retry-After` when the limit is hit.

For a limit the pattern cannot express, write a middleware. Note the real shape:
a `Middleware` instance from `@stacksjs/router` with a `handle(request)`, which
returns nothing to pass the request through - there is no `response`/`next`
pair:

```typescript
// app/Middleware/PlanQuota.ts
import { HttpError } from '@stacksjs/error-handling'
import { Middleware } from '@stacksjs/router'

export default new Middleware({
  name: 'planQuota',
  priority: 2, // after auth, which is what resolves request.user

  async handle(request) {
    const used = await countCallsThisMonth(request.user?.id)

    if (used >= quotaFor(request.user?.plan))
      throw new HttpError(429, 'Monthly API quota exhausted')

    // Returning nothing continues the request.
  },
})
```

Register it in `app/Middleware.ts`, then attach it by name:
`.middleware('planQuota')`.

## API Versioning

### URL Versioning

```typescript
// routes/api.ts
route.group({ prefix: '/v1' }, () => {
  route.get('/posts', 'Actions/V1/PostIndexAction')
})

route.group({ prefix: '/v2' }, () => {
  route.get('/posts', 'Actions/V2/PostIndexAction')
})
```

### Header Versioning

```typescript
// app/Middleware/ApiVersion.ts
import { Middleware } from '@stacksjs/router'

export default new Middleware({
  name: 'apiVersion',
  priority: 1,

  async handle(request) {
    // Returning nothing continues the request; there is no `next()`.
    request.apiVersion = request.headers.get('Accept-Version') ?? 'v1'
  },
})
```

## Error Handling

### API Error Responses

Errors are `HttpError` from `@stacksjs/error-handling`, and there is no handler
class to subclass - the framework decides HTML or JSON from the request and
renders accordingly.

```typescript
import { HttpError } from '@stacksjs/error-handling'

// status first, then message, then an optional structured payload
throw new HttpError(404, 'Post not found')
throw new HttpError(403, 'You do not own this post')

// `details` is serialized alongside the message, which is how validation
// attaches its per-field error map instead of stringifying it into `message`.
throw new HttpError(422, 'Validation failed', {
  email: ['must be a valid email address'],
})
```

The response is `{ "error": "...", "details": ... }`, with `error` defaulting to
the standard reason phrase for the status.

### Custom Errors

Subclass `HttpError` where a status and message always travel together:

```typescript
import { HttpError } from '@stacksjs/error-handling'

export class ResourceNotFoundError extends HttpError {
  constructor(resource: string) {
    super(404, `${resource} not found`)
  }
}

// Usage
throw new ResourceNotFoundError('Post')
```

`ModelNotFoundException` already exists for the common case of a lookup that
found nothing.

### Custom rendering

To take over the response, install your own error middleware:

```typescript
import { errorMiddleware } from '@stacksjs/error-handling'

const handle = errorMiddleware({ isDevelopment: false })
const response = await handle(error, request)
```

## API Documentation

### OpenAPI Generation

```bash
# Generate OpenAPI spec
buddy generate:openapi-spec

# In CI: fail when the committed document is out of date
buddy generate:openapi-spec --check
```

The command writes `storage/framework/api/openapi.json`, with the TypeScript
types (`api-types.ts`) and a client (`client.ts`) generated from the same
document. Commit all three. `--check` writes nothing: it fails when any of
them differs from a fresh generation, and when an operation has no
`operationId`, no summary or no error response, or a path parameter that is
not required.

The document's title, version and servers come from `config/security.ts`.
They are committed config, so the document is the same on every machine,
which `APP_NAME` and `APP_URL` are not:

```typescript
// config/security.ts
api: {
  openapi: {
    info: { title: 'Acme API', version: '1', description: 'Orders and invoices' },
    servers: [{ url: 'https://api.acme.com' }],
  },
},
```

### Documenting Endpoints

The generator reads the action a route points at. Everything it writes comes
from fields the action already uses, so the document cannot describe a
parameter the action no longer takes:

- `validations` become the query parameters of a GET, HEAD or DELETE, and the
  request body of anything else. The rule gives the type and limits; a
  `description` and an `example` on the entry say what the field is for.
- `responses` lists what each status answers with (`description`, and an
  optional `schema`, `example` and `contentType`).
- `responseHeaders` and `requestHeaders` list the headers it sends and reads.

```typescript
export default new Action({
  name: 'PostIndexAction',
  description: 'Lists published posts',
  method: 'GET',

  validations: {
    page: {
      rule: schema.number().min(1),
      description: 'The page to return, counting from 1.',
      example: 2,
    },
    per_page: {
      rule: schema.number().min(1).max(100),
      description: 'Posts per page.',
    },
  },

  responses: {
    200: { description: 'A page of posts: `{ data, meta }`' },
  },
  responseHeaders: {
    'X-Total-Count': { description: 'Posts across all pages' },
  },

  async handle(request) {
    // ...
  },
})
```

## Testing APIs

```typescript
import { describe, it, expect } from 'bun:test'
import { http } from '@stacksjs/testing'
import { useTransaction } from '@stacksjs/testing/database'

describe('Posts API', () => {
  useTransaction()

  it('lists posts', async () => {
    const response = await http.get('/api/posts')

    expect(response.status).toBe(200)
    expect(response.json().data).toBeArray()
  })

  it('requires authentication', async () => {
    const response = await http.post('/api/posts', {
      body: { title: 'Test' },
    })

    expect(response.status).toBe(401)
  })
})
```

## Best Practices

1. **Use resources** - Transform responses consistently
2. **Validate all input** - Never trust client data
3. **Version your API** - Plan for future changes
4. **Rate limit** - Protect against abuse
5. **Document endpoints** - Generate OpenAPI specs
6. **Handle errors gracefully** - Return meaningful error messages

## Related

- [Routing](/basics/routing) - Route definitions
- [Models](/basics/models) - Data models
- [Authentication](/guide/auth) - Auth system
- [Middleware](/basics/middleware) - Request middleware
