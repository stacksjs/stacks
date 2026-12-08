import { Action } from '@stacksjs/actions/runtime'
import { config } from '@stacksjs/config'
import { Category, Page, Post } from '@stacksjs/orm'
import { response } from '@stacksjs/router'

const MAX_SITEMAP_URLS = 50_000

function normalizeSiteUrl(raw: string): string {
  let u = raw.trim().replace(/\/+$/, '')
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

function formatLastMod(value: unknown): string {
  const parsed = value ? new Date(String(value)) : new Date()
  if (Number.isNaN(parsed.getTime()))
    return new Date().toISOString().split('T')[0]!
  return parsed.toISOString().split('T')[0]!
}

export default new Action({
  name: 'Sitemap',
  description: 'Generate XML sitemap for SEO',
  method: 'GET',
  async handle() {
    const [allPosts, allCategories, allPages] = await Promise.all([
      Post.select(['id', 'slug', 'updated_at']).where('status', '=', 'published').limit(MAX_SITEMAP_URLS).get(),
      Category.select(['id', 'slug']).limit(MAX_SITEMAP_URLS).get(),
      Page.select(['id', 'path', 'updated_at']).where('status', '=', 'published').limit(MAX_SITEMAP_URLS).get(),
    ])
    const siteUrl = normalizeSiteUrl(config.app.url || 'https://example.com')

    const entries: string[] = [
      `  <url>\n    <loc>${escapeXml(siteUrl)}</loc>\n    <changefreq>daily</changefreq>\n    <priority>1.0</priority>\n  </url>`,
      `  <url>\n    <loc>${escapeXml(`${siteUrl}/blog`)}</loc>\n    <changefreq>daily</changefreq>\n    <priority>0.9</priority>\n  </url>`,
    ]

    for (const post of allPosts) {
      if (entries.length >= MAX_SITEMAP_URLS)
        break
      const slugOrId = encodeURIComponent(String(post.slug || post.id))
      entries.push(`  <url>\n    <loc>${escapeXml(`${siteUrl}/blog/${slugOrId}`)}</loc>\n    <lastmod>${formatLastMod(post.updated_at)}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>0.8</priority>\n  </url>`)
    }

    for (const category of allCategories) {
      if (entries.length >= MAX_SITEMAP_URLS)
        break
      const slugOrId = encodeURIComponent(String(category.slug || category.id))
      entries.push(`  <url>\n    <loc>${escapeXml(`${siteUrl}/blog/category/${slugOrId}`)}</loc>\n    <changefreq>weekly</changefreq>\n    <priority>0.6</priority>\n  </url>`)
    }

    for (const page of allPages) {
      if (entries.length >= MAX_SITEMAP_URLS)
        break
      if (!page.path || page.path === '/')
        continue
      const normalizedPath = page.path.startsWith('/') ? page.path : `/${page.path}`
      entries.push(`  <url>\n    <loc>${escapeXml(`${siteUrl}${normalizedPath}`)}</loc>\n    <lastmod>${formatLastMod(page.updated_at)}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>0.7</priority>\n  </url>`)
    }

    const sitemap = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.join('\n')}\n</urlset>`

    return response.xml(sitemap)
  },
})
