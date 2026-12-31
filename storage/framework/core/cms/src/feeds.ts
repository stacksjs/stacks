import { getDatabaseRuntime, getDb } from './database'
import { normalizePath } from './public/resolve'
import { sanitizeRichText } from './public/sanitize'
import { cmsTable, cmsTableRef } from './tables'

export type FeedEnclosureMimeType =
  | 'audio/mpeg'
  | 'video/mp4'
  | 'image/jpeg'
  | 'image/png'
  | 'image/webp'
  | 'application/pdf'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

export interface FeedEnclosure {
  url: string
  length: number
  type: FeedEnclosureMimeType
}

export interface FeedItem {
  title: string
  link: string
  description?: string
  content?: string
  guid?: string
  isPermaLink?: boolean
  pubDate?: Date | string | number | null
  updatedAt?: Date | string | number | null
  author?: string
  categories?: readonly string[]
  enclosure?: FeedEnclosure
}

export interface RssFeedOptions {
  title: string
  link: string
  description: string
  feedUrl?: string
  language?: string
  copyright?: string
  ttl?: number
  lastBuildDate?: Date | string | number | null
  items: ReadonlyArray<FeedItem>
}

export interface AtomFeedOptions {
  id?: string
  title: string
  link: string
  subtitle?: string
  feedUrl?: string
  rights?: string
  updated?: Date | string | number | null
  author?: string
  items: ReadonlyArray<FeedItem>
}

export type SitemapChangeFreq =
  | 'always'
  | 'hourly'
  | 'daily'
  | 'weekly'
  | 'monthly'
  | 'yearly'
  | 'never'

export interface SitemapEntry {
  loc: string
  lastmod?: Date | string | number | null
  changefreq?: SitemapChangeFreq
  priority?: number
}

export interface BuildCmsFeedOptions {
  siteId?: number
  title: string
  link: string
  description: string
  feedUrl?: string
  language?: string
  /** URL prefix for post links when deriving from `slug`. Defaults to `/posts`. */
  postPathPrefix?: string
  /** Maximum number of published posts to include. Defaults to 50. */
  limit?: number
}

export interface BuildCmsSitemapOptions {
  siteId?: number
  /** Canonical origin, e.g. `https://example.com`. */
  baseUrl: string
  /** Include published CMS pages. Defaults to true. */
  includePages?: boolean
  /** Include published CMS posts. Defaults to true. */
  includePosts?: boolean
  /** URL prefix for post links when deriving from `slug`. Defaults to `/posts`. */
  postPathPrefix?: string
  /** Optional extra static entries merged into the sitemap. */
  extraEntries?: ReadonlyArray<SitemapEntry>
}

// Strip XML 1.0 illegal control characters while preserving tab, LF, CR.
// eslint-disable-next-line no-control-regex
const INVALID_XML_CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g

/** Escape text for safe inclusion inside XML elements and attributes. */
export function escapeXml(value: string): string {
  return String(value)
    .replace(INVALID_XML_CONTROL_CHARS, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function parseDateValue(value: Date | string | number | null | undefined): Date | null {
  if (value === null || value === undefined || value === '')
    return null
  if (value instanceof Date)
    return Number.isNaN(value.getTime()) ? null : value

  if (typeof value === 'number') {
    const ms = value > 0 && value < 10_000_000_000 ? value * 1000 : value
    const d = new Date(ms)
    return Number.isNaN(d.getTime()) ? null : d
  }

  const raw = String(value).trim()

  if (/^\d+$/.test(raw)) {
    const num = Number(raw)
    const ms = num > 0 && num < 10_000_000_000 ? num * 1000 : num
    const d = new Date(ms)
    return Number.isNaN(d.getTime()) ? null : d
  }
  // Treat timezone-naive SQL timestamps (`YYYY-MM-DD HH:MM:SS`) as UTC without breaking offset-bearing timestamps.
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(raw)
    ? `${raw.replace(' ', 'T')}Z`
    : raw
  const d = new Date(normalized)
  return Number.isNaN(d.getTime()) ? null : d
}

function joinUrl(baseUrl: string, path: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, '')
  const cleanPath = normalizePath(path)
  return cleanPath === '/' ? `${cleanBase}/` : `${cleanBase}${cleanPath}`
}

function isMissingTableOrColumnError(err: unknown): boolean {
  const msg = String((err as { message?: string } | null)?.message ?? '').toLowerCase()
  return msg.includes('no such table')
    || msg.includes('no such column')
    || msg.includes("doesn't exist")
    || (msg.includes('relation') && msg.includes('does not exist'))
    || (msg.includes('column') && msg.includes('does not exist'))
}

/** Text for a CDATA section: illegal XML 1.0 control chars are stripped and `]]>` is split across two sections. */
function cdata(value: string): string {
  const clean = String(value).replace(INVALID_XML_CONTROL_CHARS, '')
  return `<![CDATA[${clean.replace(/\]\]>/g, ']]]]><![CDATA[>')}]]>`
}

/**
 * Generate a standards-compliant RSS 2.0 XML document with RFC 822 dates,
 * `<atom:link rel="self">` support, and proper XML escaping.
 *
 * An item's `content` is its full body as HTML, sent as `<content:encoded>`
 * beside the `description` summary, so a reader shows the whole entry.
 */
export function generateRssFeed(options: RssFeedOptions): string {
  const hasContent = options.items.some(item => Boolean(item.content))
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    hasContent
      ? '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/">'
      : '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">',
    '  <channel>',
    `    <title>${escapeXml(options.title)}</title>`,
    `    <link>${escapeXml(options.link)}</link>`,
    `    <description>${escapeXml(options.description)}</description>`,
  ]

  if (options.language)
    lines.push(`    <language>${escapeXml(options.language)}</language>`)

  if (options.copyright)
    lines.push(`    <copyright>${escapeXml(options.copyright)}</copyright>`)

  if (options.ttl !== undefined && Number.isFinite(options.ttl) && options.ttl > 0)
    lines.push(`    <ttl>${Math.floor(options.ttl)}</ttl>`)

  const lastBuild = parseDateValue(options.lastBuildDate) ?? new Date()
  lines.push(`    <lastBuildDate>${escapeXml(lastBuild.toUTCString())}</lastBuildDate>`)

  if (options.feedUrl) {
    lines.push(`    <atom:link href="${escapeXml(options.feedUrl)}" rel="self" type="application/rss+xml" />`)
  }

  for (const item of options.items) {
    lines.push('    <item>')
    lines.push(`      <title>${escapeXml(item.title)}</title>`)
    lines.push(`      <link>${escapeXml(item.link)}</link>`)
    // Readers render an RSS description as HTML, so it is sanitized like
    // content:encoded. A post with no excerpt falls back to its body, and that
    // used to put the raw body (script tags, onerror handlers) in front of them.
    lines.push(`      <description>${escapeXml(sanitizeRichText(item.description ?? item.content ?? ''))}</description>`)

    if (item.content)
      lines.push(`      <content:encoded>${cdata(sanitizeRichText(item.content))}</content:encoded>`)

    const guid = item.guid ?? item.link
    const isPermaLink = item.isPermaLink ?? (guid === item.link && /^https?:\/\//i.test(guid))
    lines.push(`      <guid isPermaLink="${isPermaLink ? 'true' : 'false'}">${escapeXml(guid)}</guid>`)

    const pubDate = parseDateValue(item.pubDate)
    if (pubDate)
      lines.push(`      <pubDate>${escapeXml(pubDate.toUTCString())}</pubDate>`)

    if (item.author)
      lines.push(`      <author>${escapeXml(item.author)}</author>`)

    if (item.categories) {
      for (const category of item.categories) {
        if (category)
          lines.push(`      <category>${escapeXml(category)}</category>`)
      }
    }

    if (item.enclosure) {
      const length = Number.isFinite(item.enclosure.length) ? Math.max(0, Math.floor(item.enclosure.length)) : 0
      lines.push(`      <enclosure url="${escapeXml(item.enclosure.url)}" length="${length}" type="${escapeXml(item.enclosure.type)}" />`)
    }

    lines.push('    </item>')
  }

  lines.push('  </channel>')
  lines.push('</rss>')
  return lines.join('\n')
}

/**
 * Generate a standards-compliant Atom 1.0 XML feed.
 */
export function generateAtomFeed(options: AtomFeedOptions): string {
  const updated = parseDateValue(options.updated)
    ?? options.items
      .map(item => parseDateValue(item.updatedAt ?? item.pubDate))
      .filter((d): d is Date => d !== null)
      .sort((a, b) => b.getTime() - a.getTime())[0]
    ?? new Date()

  const feedId = options.id ?? options.feedUrl ?? options.link

  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    `  <id>${escapeXml(feedId)}</id>`,
    `  <title>${escapeXml(options.title)}</title>`,
    `  <updated>${escapeXml(updated.toISOString())}</updated>`,
    `  <link href="${escapeXml(options.link)}" rel="alternate" />`,
  ]

  if (options.feedUrl)
    lines.push(`  <link href="${escapeXml(options.feedUrl)}" rel="self" type="application/atom+xml" />`)

  if (options.subtitle)
    lines.push(`  <subtitle>${escapeXml(options.subtitle)}</subtitle>`)

  if (options.rights)
    lines.push(`  <rights>${escapeXml(options.rights)}</rights>`)

  if (options.author)
    lines.push(`  <author><name>${escapeXml(options.author)}</name></author>`)

  for (const item of options.items) {
    const entryUpdated = parseDateValue(item.updatedAt ?? item.pubDate) ?? updated
    const entryPublished = parseDateValue(item.pubDate)
    const entryId = item.guid ?? item.link

    lines.push('  <entry>')
    lines.push(`    <id>${escapeXml(entryId)}</id>`)
    lines.push(`    <title>${escapeXml(item.title)}</title>`)
    lines.push(`    <link href="${escapeXml(item.link)}" rel="alternate" />`)
    lines.push(`    <updated>${escapeXml(entryUpdated.toISOString())}</updated>`)

    if (entryPublished)
      lines.push(`    <published>${escapeXml(entryPublished.toISOString())}</published>`)

    if (item.author)
      lines.push(`    <author><name>${escapeXml(item.author)}</name></author>`)

    if (item.description)
      lines.push(`    <summary>${escapeXml(item.description)}</summary>`)

    if (item.content)
      lines.push(`    <content type="html">${escapeXml(sanitizeRichText(item.content))}</content>`)

    if (item.categories) {
      for (const category of item.categories) {
        if (category)
          lines.push(`    <category term="${escapeXml(category)}" />`)
      }
    }

    lines.push('  </entry>')
  }

  lines.push('</feed>')
  return lines.join('\n')
}

/**
 * Generate a standards-compliant XML Sitemap (`sitemaps.org` 0.9).
 */
export function generateXmlSitemap(entries: ReadonlyArray<SitemapEntry>): string {
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  ]

  for (const entry of entries) {
    if (!entry.loc)
      continue

    lines.push('  <url>')
    lines.push(`    <loc>${escapeXml(entry.loc)}</loc>`)

    const lastmod = parseDateValue(entry.lastmod)
    if (lastmod)
      lines.push(`    <lastmod>${escapeXml(lastmod.toISOString())}</lastmod>`)

    if (entry.changefreq)
      lines.push(`    <changefreq>${escapeXml(entry.changefreq)}</changefreq>`)

    if (entry.priority !== undefined && Number.isFinite(entry.priority)) {
      const clamped = Math.min(1, Math.max(0, entry.priority))
      lines.push(`    <priority>${clamped.toFixed(1)}</priority>`)
    }

    lines.push('  </url>')
  }

  lines.push('</urlset>')
  return lines.join('\n')
}

async function loadPublishedPostRows(siteId?: number, limit = 50): Promise<Record<string, unknown>[]> {
  const { db, isPostgresWire, resolvedDatabaseDriver } = await getDatabaseRuntime()
  const nowDate = new Date()
  const nowMs = nowDate.getTime()
  const nowIso = nowDate.toISOString()
  const nowSql = nowIso.slice(0, 19).replace('T', ' ')
  const safeLimit = Math.max(1, Math.min(10_000, Math.floor(Number.isFinite(limit) ? limit : 50)))
  const isPg = isPostgresWire(resolvedDatabaseDriver())
  const ph = (index: number): string => (isPg ? `$${index}` : '?')
  const postsTable = cmsTable('posts')

  const params: unknown[] = ['published', nowIso, nowSql]
  // Compare ISO-8601 timestamps ('...T...') against nowIso and SQL space-separated
  // timestamps ('YYYY-MM-DD HH:MM:SS') against nowSql so future same-day SQL-formatted
  // posts cannot slip past `published_at <= nowIso` (ASCII ' ' < 'T') and consume LIMIT slots.
  const clauses: string[] = [
    `status = ${ph(1)}`,
    `(published_at IS NULL OR (CASE WHEN published_at LIKE '%T%' THEN published_at <= ${ph(2)} ELSE published_at <= ${ph(3)} END))`,
  ]

  if (siteId !== undefined) {
    params.push(siteId)
    clauses.push(`site_id = ${ph(params.length)}`)
  }

  params.push(safeLimit)
  const limitPh = ph(params.length)

  let rows: Record<string, unknown>[] = []

  try {
    const result = await db.unsafe(
      `SELECT * FROM ${postsTable} WHERE ${clauses.join(' AND ')} ORDER BY published_at DESC LIMIT ${limitPh}`,
      params,
    )
    rows = Array.isArray(result)
      ? result as Record<string, unknown>[]
      : (result && typeof result === 'object' && 'rows' in result && Array.isArray((result as { rows: unknown[] }).rows))
          ? (result as { rows: Record<string, unknown>[] }).rows
          : []
  }
  catch (err) {
    // Never drop a caller-requested `siteId` filter on missing-column errors:
    // failing closed prevents cross-tenant feed leakage when `site_id` is absent.
    if (isMissingTableOrColumnError(err)) {
      return []
    }

    throw err
  }

  return rows.filter((row) => {
    const pub = parseDateValue(row.published_at as string | number | Date | null | undefined)
    return !pub || pub.getTime() <= nowMs
  })
}

function postRowToFeedItem(row: Record<string, unknown>, baseUrl: string, prefix: string): FeedItem {
  const slug = typeof row.slug === 'string' && row.slug.trim() ? row.slug.trim() : String(row.id)
  const path = slug.startsWith('/') ? normalizePath(slug) : normalizePath(`${prefix}/${slug}`)
  const link = joinUrl(baseUrl, path)

  return {
    title: String(row.title ?? 'Untitled'),
    link,
    guid: link,
    isPermaLink: true,
    description: String(row.excerpt ?? row.meta_description ?? row.content ?? ''),
    content: row.content != null ? String(row.content) : undefined,
    pubDate: (row.published_at ?? row.created_at) as string | number | Date | null | undefined,
    updatedAt: (row.updated_at ?? row.published_at ?? row.created_at) as string | number | Date | null | undefined,
  }
}

/**
 * Load published posts from the database and generate an RSS 2.0 XML feed.
 */
export async function buildCmsRssFeed(options: BuildCmsFeedOptions): Promise<string> {
  const prefix = options.postPathPrefix ?? '/posts'
  const rows = await loadPublishedPostRows(options.siteId, options.limit ?? 50)
  const items = rows.map(row => postRowToFeedItem(row, options.link, prefix))

  const latest = items
    .map(item => parseDateValue(item.pubDate))
    .filter((d): d is Date => d !== null)
    .sort((a, b) => b.getTime() - a.getTime())[0]

  return generateRssFeed({
    title: options.title,
    link: options.link,
    description: options.description,
    feedUrl: options.feedUrl,
    language: options.language,
    lastBuildDate: latest ?? new Date(),
    items,
  })
}

/**
 * Load published posts from the database and generate an Atom 1.0 XML feed.
 */
export async function buildCmsAtomFeed(options: BuildCmsFeedOptions): Promise<string> {
  const prefix = options.postPathPrefix ?? '/posts'
  const rows = await loadPublishedPostRows(options.siteId, options.limit ?? 50)
  const items = rows.map(row => postRowToFeedItem(row, options.link, prefix))

  return generateAtomFeed({
    title: options.title,
    link: options.link,
    subtitle: options.description,
    feedUrl: options.feedUrl,
    items,
  })
}

/**
 * Load published CMS pages and posts from the database and generate an XML Sitemap.
 */
export async function buildCmsSitemap(options: BuildCmsSitemapOptions): Promise<string> {
  const db = await getDb()
  const nowMs = Date.now()
  const entries: SitemapEntry[] = []

  if (options.includePages !== false) {
    try {
      let pageQuery = db
        .selectFrom(cmsTableRef('pages'))
        .where('status', '=', 'published')
        .select(['path', 'updated_at', 'published_at'])

      if (options.siteId !== undefined)
        pageQuery = pageQuery.where('site_id', '=', options.siteId)

      const pageRows = await pageQuery.execute() as Array<{ path: string | null, updated_at: string | null, published_at: string | null }>

      for (const page of pageRows) {
        if (!page.path)
          continue

        const pub = parseDateValue(page.published_at)
        if (pub && pub.getTime() > nowMs)
          continue

        const normalized = normalizePath(page.path)
        entries.push({
          loc: joinUrl(options.baseUrl, normalized),
          lastmod: page.updated_at ?? page.published_at,
          changefreq: normalized === '/' ? 'daily' : 'weekly',
          priority: normalized === '/' ? 1.0 : 0.8,
        })
      }
    }
    catch (err) {
      if (!isMissingTableOrColumnError(err))
        throw err
    }
  }

  if (options.includePosts !== false) {
    const prefix = options.postPathPrefix ?? '/posts'
    const postRows = await loadPublishedPostRows(options.siteId, 1000)

    for (const post of postRows) {
      const slug = typeof post.slug === 'string' && post.slug.trim() ? post.slug.trim() : String(post.id)
      const path = slug.startsWith('/') ? normalizePath(slug) : normalizePath(`${prefix}/${slug}`)
      entries.push({
        loc: joinUrl(options.baseUrl, path),
        lastmod: (post.updated_at ?? post.published_at ?? post.created_at) as string | number | Date | null | undefined,
        changefreq: 'weekly',
        priority: 0.7,
      })
    }
  }

  if (options.extraEntries) {
    entries.push(...options.extraEntries)
  }

  return generateXmlSitemap(entries)
}
