import { Action } from '@stacksjs/actions/runtime'
import { resolveDefaultsResources } from '@stacksjs/actions/dev/defaults-resources'
import { config, feature, overridesReady, resolveViewPatterns } from '@stacksjs/config'
import { db } from '@stacksjs/database/runtime'
import { mountedDefaultRouteBundles, response } from '@stacksjs/router'
import { existsSync } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'

/**
 * Generate the top-level sitemap.xml.
 *
 * Strategy:
 *   1. Walk the view roots the views server serves - the app's views, and
 *      whichever framework default views `ui.defaultViews` and the mounted
 *      route bundles leave in (`resolveViewPatterns`) - collecting static
 *      pages: file paths that don't contain `[` (dynamic) or `[...]`
 *      (catch-all). The static set covers the home page, /about, /faq,
 *      /products listing, etc. This walked the whole defaults tree whatever
 *      the app had turned off, so a sitemap could advertise a page the
 *      server answers 404 for.
 *   2. For dynamic patterns (e.g. resources/views/products/[slug].stx)
 *      fan out using the database — currently the storefront's
 *      `products` table by `slug`. Apps with other dynamic models
 *      (blog posts, categories) can extend this list by re-registering
 *      the route in `routes/api.ts` against their own action.
 *   3. Always exclude private surfaces — /cart, /checkout/*,
 *      /orders/*, /login, /register, /dashboard, /api/* etc. The
 *      EXCLUDED_PATTERNS list below is the source of truth.
 *
 * The output is cached for 1 hour via the `Cache-Control` header so
 * search engine pings don't hit the DB on every fetch. For larger
 * catalogs, switch to a sitemap-index (`/sitemap.xml` pointing at
 * `/sitemap-products.xml` etc.) — left as a follow-up because the
 * current impl handles up to ~50k URLs in <100ms.
 */

const PROJECT_VIEWS = 'resources/views'

// Path prefixes that should never be indexed. Matched as a literal
// prefix on the URL path (so '/cart' matches '/cart' and '/cart/x').
//
// `/blog/category` and `/blog/post` are framework-default templates
// for the dynamic CMS detail pages, NOT routes themselves — the
// actual URLs are `/blog/categories/{slug}` and `/blog/posts/{id}`,
// emitted by the CMS sitemap. Filename-as-route discovery would
// otherwise treat the bare templates as static pages and index URLs
// that 404. Treat them as templates and let CMS-aware sitemaps
// handle the dynamic fan-out.
const EXCLUDED_PATTERNS: ReadonlyArray<string | RegExp> = [
  '/cart',
  '/checkout',
  '/orders',
  '/login',
  '/register',
  '/logout',
  '/dashboard',
  '/api',
  '/auth',
  '/me',
  '/admin',
  '/install',
  '/test-error',
  '/_stx',
  '/voide',
  '/blog/category',
  '/blog/post',
  '/blog/categories',
  '/emails',
  /^\/\[\.\.\..+\]/, // catch-all pages like /[...all].stx
]

interface SitemapEntry {
  loc: string
  changefreq?: 'always' | 'hourly' | 'daily' | 'weekly' | 'monthly' | 'yearly' | 'never'
  priority?: number
  lastmod?: string
}

function isExcluded(urlPath: string): boolean {
  for (const pat of EXCLUDED_PATTERNS) {
    if (typeof pat === 'string') {
      if (urlPath === pat || urlPath.startsWith(`${pat}/`))
        return true
    }
    else if (pat.test(urlPath)) {
      return true
    }
  }

  return false
}

function fileToUrl(viewsRoot: string, file: string): string | null {
  let rel = file.startsWith(viewsRoot) ? file.slice(viewsRoot.length) : file
  if (rel.startsWith('/'))
    rel = rel.slice(1)
  // Strip extension
  rel = rel.replace(/\.(stx|md|html)$/i, '')
  // index.stx → '' (root)
  if (rel === 'index')
    return '/'

  if (rel.endsWith('/index'))
    rel = rel.slice(0, -'/index'.length)
  return `/${rel}`
}

const MAX_VIEW_WALK_DEPTH = 16
const STATIC_ENTRIES_CACHE_TTL_MS = 60_000
let staticEntriesCache: { key: string, expiresAt: number, entries: SitemapEntry[] } | null = null

async function walkViews(root: string, maxDepth = MAX_VIEW_WALK_DEPTH): Promise<string[]> {
  const out: string[] = []

  async function visit(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth)
      return

    let entries: string[]

    try {
      entries = await readdir(dir)
    }
    catch {
      return
    }

    for (const name of entries) {
      const full = join(dir, name)
      let s

      try {
        s = await lstat(full)
      }
      catch {
        continue
      }
      // Never follow symlinks when enumerating public routes (prevents cycles and escapes).
      if (s.isSymbolicLink())
        continue
      // Skip layouts / components / partials — they're not addressable URLs.
      if (s.isDirectory()) {
        if (name === 'layouts' || name === 'components' || name === 'partials' || name === 'emails' || name === 'dashboard')
          continue

        await visit(full, depth + 1)
      }
      else if (s.isFile() && /\.(?:stx|md|html)$/i.test(name)) {
        out.push(full)
      }
    }
  }

  await visit(root, 0)
  return out
}

async function discoverProducts(): Promise<SitemapEntry[]> {
  // Best effort: pull from a `products` table if it exists (storefront
  // model is the framework default). Apps without commerce schema get
  // an empty list and the sitemap silently omits this section.
  const dialect = (process.env.DB_CONNECTION || config.database?.default || 'sqlite').toLowerCase()
  const availableValue = dialect === 'postgres' || dialect === 'postgresql' ? true : 1

  try {
    const rows = await db
      .selectFrom('products')
      .where('is_available', '=', availableValue as number)
      .select(['slug', 'updated_at'])
      .limit(50_000)
      .execute() as Array<{ slug: string, updated_at?: string }>
    return rows
      .filter(r => r.slug)
      .map((r) => {
        let lastmod: string | undefined

        if (r.updated_at) {
          const parsed = new Date(r.updated_at)
          if (!Number.isNaN(parsed.getTime()))
            lastmod = parsed.toISOString().split('T')[0]
        }

        return {
          loc: `/products/${encodeURIComponent(r.slug)}`,
          changefreq: 'weekly' as const,
          priority: 0.8,
          lastmod,
        }
      })
  }
  catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    if (!/no such table|does not exist|doesn't exist|unknown table/i.test(msg))
      console.warn('[SitemapAction] discoverProducts query failed:', msg)
    return []
  }
}

/**
 * The view roots the views server serves, and the files under them it does
 * not, resolved exactly as `dev/views.ts` and `production-server.ts` resolve
 * them. Package view roots are left out: this sitemap never listed them.
 */
async function servedViewRoots(): Promise<{ roots: string[], isExcluded: (file: string) => boolean }> {
  await overridesReady
  const resolution = resolveViewPatterns(
    PROJECT_VIEWS,
    join(resolveDefaultsResources(), 'views'),
    config.ui?.defaultViews,
    existsSync,
    [],
    mountedDefaultRouteBundles(feature),
  )
  const excluded = resolution.exclude.map(entry => resolve(entry))
  return {
    roots: resolution.patterns,
    isExcluded: (file) => {
      const full = resolve(file)
      return excluded.some(entry => full === entry || full.startsWith(`${entry}${sep}`))
    },
  }
}

async function staticEntries(): Promise<SitemapEntry[]> {
  const { roots, isExcluded: isWithheld } = await servedViewRoots()
  const cacheKey = roots.join('\0')
  const now = Date.now()
  if (staticEntriesCache && staticEntriesCache.key === cacheKey && staticEntriesCache.expiresAt > now)
    return staticEntriesCache.entries

  const seen = new Set<string>()
  const entries: SitemapEntry[] = []

  for (const root of roots) {
    for (const file of await walkViews(root)) {
      if (isWithheld(file))
        continue

      const urlPath = fileToUrl(root, file)
      if (!urlPath)
        continue
      // Dynamic + catch-all paths get filtered out — they're handled
      // separately (see discoverProducts).
      if (urlPath.includes('['))
        continue
      if (isExcluded(urlPath))
        continue
      if (seen.has(urlPath))
        continue

      seen.add(urlPath)

      // Home gets top priority + daily; everything else is ~0.6 weekly.
      // Pages with dynamic data (products listing, blog index) bump up
      // a touch because they update more often than static copy.
      const isHome = urlPath === '/'
      const isHighChurn = /^\/(?:products|blog)\b/.test(urlPath)
      entries.push({
        loc: urlPath,
        changefreq: isHome ? 'daily' : (isHighChurn ? 'daily' : 'weekly'),
        priority: isHome ? 1.0 : (isHighChurn ? 0.9 : 0.6),
      })
    }
  }

  staticEntriesCache = { key: cacheKey, expiresAt: Date.now() + STATIC_ENTRIES_CACHE_TTL_MS, entries }
  return entries
}

function normalizeSiteUrl(siteUrl: string): string {
  // Strip trailing slash and ensure a scheme. Stacks `.env` files
  // commonly carry `APP_URL=foo.localhost` (no protocol — the dev
  // proxy adds the https:// at runtime), but absolute URLs in a
  // sitemap need an explicit scheme or search engines will reject
  // every entry. Default to https:// since that's what the rpx layer
  // serves; pages forced onto plain HTTP (custom configs) should set
  // an explicit `http://…` in APP_URL.
  let u = siteUrl.trim().replace(/\/$/, '')
  if (!/^https?:\/\//i.test(u))
    u = `https://${u}`
  return u
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function renderXml(siteUrl: string, entries: SitemapEntry[]): string {
  const url = normalizeSiteUrl(siteUrl)
  const xmlEntries = entries.map((e) => {
    const tags: string[] = [`    <loc>${escapeXml(`${url}${e.loc}`)}</loc>`]
    if (e.lastmod)
      tags.push(`    <lastmod>${escapeXml(e.lastmod)}</lastmod>`)
    if (e.changefreq)
      tags.push(`    <changefreq>${escapeXml(e.changefreq)}</changefreq>`)
    if (typeof e.priority === 'number')
      tags.push(`    <priority>${e.priority.toFixed(1)}</priority>`)
    return `  <url>\n${tags.join('\n')}\n  </url>`
  }).join('\n')

  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${xmlEntries}\n</urlset>\n`
}

export default new Action({
  name: 'SitemapAction',
  description: 'Generate the top-level sitemap.xml from views + product catalog',
  method: 'GET',

  async handle() {
    const siteUrl = config.app?.url || 'http://localhost:3000'
    const all: SitemapEntry[] = [
      ...(await staticEntries()),
      // A table left behind by an uninstalled commerce bundle is not a
      // catalogue: products are listed only while commerce is on.
      ...(feature('commerce') ? await discoverProducts() : []),
    ]

    return response.xml(renderXml(siteUrl, all), 200, {
      'Cache-Control': 'public, max-age=3600',
    })
  },
})
