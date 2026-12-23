# Maintenance Mode, SEO Sitemap/Robots, Base Controller, and Docker Builds

Deep reference for `stacks-server`. Load when configuring maintenance mode (`down`/`up`/bypass), automatic `/sitemap.xml` and `/robots.txt` (`config/app.ts` `seo`), the `Controller` base class, or the Docker server build pipeline.

## Table of Contents

- [Maintenance mode (`core/server/src/maintenance.ts`)](#maintenance-mode-coreserversrcmaintenancets)
- [Automatic sitemap.xml and robots.txt (`core/actions/src/seo.ts`)](#automatic-sitemapxml-and-robotstxt-coreactionssrcseots)
- [Base Controller (`core/server/src/controllers/base.ts`)](#base-controller-coreserversrccontrollersbasets)
- [Docker build pipeline and Dockerfile (`storage/framework/server/`)](#docker-build-pipeline-and-dockerfile-storageframeworkserver)

## Maintenance mode (`core/server/src/maintenance.ts`)

Writes/removes `storage/framework/down`. CLI: `buddy down` / `buddy up`.

```typescript
import { down, up, isDownForMaintenance, maintenancePayload } from '@stacksjs/server'

await down({ secret: 'my-bypass-token', retry: 300, allowed: ['10.0.0.1'] })
if (await isDownForMaintenance()) {
  const payload = await maintenancePayload()
}
await up()
```

- `MaintenancePayload`: `{ time, message?, retry?, secret?, allowed?, status? (default 503), template?, redirect? }`.
- Bypass helpers: `isAllowedIp(ip, allowed)` (loopback always allowed), `hasValidBypassCookie(cookies, secret)` (`stacks_maintenance_bypass`), `isSecretPath(path, secret)`, `bypassCookieValue(secret)`, `maintenanceHtml(payload)`, `maintenanceResponse(payload)`.

## Automatic sitemap.xml and robots.txt (`core/actions/src/seo.ts`)

Both `buddy dev` and `buddy serve` serve `/sitemap.xml` and `/robots.txt` via `createSiteSeoHandler()` in `onRequest` (after redirects/rewrites). Do NOT add `route.get('/sitemap.xml')` in `routes/` (the views server does not proxy root GETs to the API).

- **Listed:** static routes under `resources/views/` (with file `lastmod`) plus published `content/blog` posts (frontmatter `updated` or `date`).
- **Excluded:** dynamic `[slug].stx`, error/holding pages (`404`, `errors/*`, `coming-soon`), `components/`, `layouts/`, `partials/`, `emails/`, `_`-prefixed files, `definePageMeta({ middleware: ['auth'] })` or `{ sitemap: false }`, framework default views (`/login`, ...), `seo.sitemap.exclude`, `robots.txt` disallows, and pages with `<meta name="robots" content="noindex">`, `robots: 'noindex'`, or `const noindex = true`.
- **Hand-written overrides:** `public/sitemap.xml` / `public/robots.txt` win unless `seo.handwritten: 'replace'`.
- **Config (`config/app.ts`, `SeoOptions`):**

```ts
seo: {
  sitemap: {
    include: ['/products/blue-mug'],
    entries: async () => (await Product.all()).map(p => `/products/${p.slug}`),
    exclude: ['/styleguide', '/internal/'],
    alternates: path => [{ hreflang: 'en', href: path }, { hreflang: 'de', href: `/de${path}` }],
  },
  robots: { disallow: ['/checkout/'], rules: [{ userAgent: 'GPTBot', disallow: ['/'] }] },
}
```

Cached 10 min in production, regenerated per request in dev. Static builds (`buddy build views`) use STX's SSG sitemap.

## Base Controller (`core/server/src/controllers/base.ts`)

```typescript
import { Controller } from '@stacksjs/server'

class UserController extends Controller {
  async index() { return this.success(User.all()) }
  async store(request: Request) {
    await this.validate(request, { name: 'required', email: 'required|email' })
    return this.created(await User.create(request.body))
  }
}
```

Protected helpers: `json(data, status=200)`, `success(data)`, `created(data)`, `noContent()`, `error(msg, status=500)`, `notFound(msg?)`, `unauthorized(msg?)`, `forbidden(msg?)`, `validate(req, rules)`.

## Docker build pipeline and Dockerfile (`storage/framework/server/`)

`storage/framework/server/` is a standalone deployable unit (excluded from workspaces; its `.gitignore` ignores generated `app/`, `config/`, `dist/`, `storage/`).

- `buddy build:server` runs `storage/framework/server/build.ts`: stops existing `stacks-server` container, cleans build dirs, bundles `./src/index.ts` and `app/` with `Bun.build()` (externalizing `@swc/wasm`), remaps imports via `tsconfig.docker.json` (`@stacksjs/*` -> `core/*/dist`), strips `export { ENV_KEY, ENV_SECRET, fromEnv }`, and builds the multi-stage `oven/bun` Docker image (`ENTRYPOINT ["bun", "run", "dist/index.js"]`, non-root `bun` user, `/usr/src/storage` volume) when `cloud.api?.deploy` is truthy.
- Helpers in `server/src/utils.ts`: `buildDockerImage()`, `useCustomOrDefaultServerConfig()`, `cleanCopy()`.
- Local/EFS Docker script: `./dev local` (mounts local dirs) or `./dev` (mounts `/mnt/efs`).
