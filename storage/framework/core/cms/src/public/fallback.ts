import type { CmsSiteContextLike } from './render'
import { registerDefaultBlocks } from '../blocks/defaults'
import { resolveRedirectDetailed } from '../redirects'
import { renderCmsPage } from './render'
import { normalizePath, resolvePublishedPage } from './resolve'

/**
 * Known static asset file extensions that should never hit the CMS database
 * during 404 fallback resolution. Legacy document extensions (`.html`, `.php`)
 * and versioned slugs (`/docs/v1.2`) are intentionally excluded so CMS pages
 * and redirects can resolve them.
 */
export const STATIC_ASSET_EXTENSIONS: ReadonlySet<string> = new Set([
  '.js',
  '.css',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.svg',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.map',
  '.mp4',
  '.webm',
  '.pdf',
  '.zip',
])

/**
 * Return true when `pathname` ends in a known static asset extension.
 */
export function isStaticAssetPath(pathname: string): boolean {
  const lastSlash = pathname.lastIndexOf('/')
  const filename = lastSlash >= 0 ? pathname.slice(lastSlash + 1) : pathname
  const lastDot = filename.lastIndexOf('.')
  if (lastDot <= 0)
    return false

  const ext = filename.slice(lastDot).toLowerCase()
  return STATIC_ASSET_EXTENSIONS.has(ext)
}

/**
 * The CMS catch-all for both stx servers' `onRequest`, called AFTER
 * file-routed stx views have had their chance (coded pages win over CMS
 * pages). Returns a Response to serve, or null to fall through to the
 * server's normal 404.
 *
 * Order: published/previewed page -> recorded redirect -> null. Only GET/HEAD;
 * only with a resolved site - the platform's own hosts have no CMS tree.
 */
export async function cmsPageFallback(
  req: Request,
  site: CmsSiteContextLike | null | undefined,
  options: { previewSecret?: string } = {},
): Promise<Response | null> {
  if (!site)
    return null
  if (req.method !== 'GET' && req.method !== 'HEAD')
    return null

  registerDefaultBlocks()

  const url = new URL(req.url)
  const path = normalizePath(url.pathname)
  const previewToken = url.searchParams.get('preview')

  const page = await resolvePublishedPage(site.id, path, previewToken
    ? { previewToken, previewSecret: options.previewSecret }
    : undefined)
  if (page)
    return await renderCmsPage(site, page)

  const redirect = await resolveRedirectDetailed(site.id, path, { trackHit: true })

  if (redirect) {
    if (redirect.statusCode === 410) {
      return new Response(null, { status: 410 })
    }

    const location = url.search && redirect.toPath.includes('?')
      ? `${redirect.toPath}&${url.search.slice(1)}`
      : redirect.toPath + url.search
    return new Response(null, {
      status: redirect.statusCode,
      headers: { Location: location },
    })
  }

  return null
}

/**
 * The one-call version both stx servers use from their `onResponse` hooks
 * when stx-serve produced a 404: coded views win by construction (they never
 * 404), and only then does the CMS tree get a say. Cheap exits first - the
 * static asset extension guard keeps missing .css/.png lookups off the database
 * while still allowing legacy .html/.php redirects and versioned slugs.
 */
export async function cmsNotFoundFallback(req: Request): Promise<Response | null> {
  if (req.method !== 'GET' && req.method !== 'HEAD')
    return null

  const url = new URL(req.url)
  if (isStaticAssetPath(url.pathname))
    return null

  const { requestHost, resolveSiteByHost, sitesOptions } = await import('@stacksjs/sites')
  const options = sitesOptions()
  if (!options.enabled)
    return null

  const site = await resolveSiteByHost(requestHost(req.headers, options), undefined, options)
  return await cmsPageFallback(req, site)
}
