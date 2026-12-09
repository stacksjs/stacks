/**
 * BunPress-powered blog.
 *
 * The blog at `/blog` is rendered by BunPress (our docs engine) with a custom
 * Stacks theme — not by the stx view layer. Posts are markdown files in
 * `content/blog/*.md`. A post body is Markdown, not a BunPress docs page: it is
 * rendered by `renderSafeMarkdown` from `@stacksjs/cms/markdown` (GFM, heading
 * anchors, HTML in the post shown as text, unsafe links dropped), never through
 * BunPress's docs pipeline, which evaluates templates and includes files.
 * BunPress highlights its code blocks and wraps the page in its themed shell.
 * We style its BunPress theme via `content/blog/.theme.css` and add blog
 * chrome (post header, author card, share, listing cards). RSS + sitemap are
 * generated here from `listPosts()`, not by BunPress's `buildRssFeed` /
 * `buildSitemap` — see the note on `feedXml` for why.
 *
 * A post with `draft: true` in its frontmatter is written by the dashboard
 * (see ./blog-admin.ts) and is excluded from the listing, the feed, the sitemap,
 * and its own URL, so unpublished work has no public surface.
 *
 * Branding (titles, nav, author fallback, colophon, theme modes) is read from
 * the app's `config/blog.ts`; the defaults below match the Stacks blog so an
 * unconfigured app renders exactly as before.
 *
 * Post bodies go through `renderPostHtml` from `@stacksjs/cms/article` (built
 * on ts-medium-editor's article renderer): images become figures and adjacent
 * ones grids, sized from the files in public/, with lazy loading and
 * click-to-zoom, and a bare YouTube, Vimeo or HQ.training link becomes an
 * embed. stx-native blogs call the same function from their post view.
 *
 * Two consumers share the same renderers:
 *   - `renderBlog(req)` — dynamic, used by the dev server's onRequest hook.
 *   - `buildBlog({ outDir, baseUrl })` — static, used at deploy time to emit
 *     `dist/blog/**` (see config/cloud.ts), the same way /docs builds.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { articleCss, articleScript, renderPostHtml } from '@stacksjs/cms/article'
import { loadPosts } from '@stacksjs/cms/blog'
import { renderSafeMarkdown } from '@stacksjs/cms/markdown'
import { usableOrigin } from './site-origin'

// Re-exported: it lived here first, and callers import it from this module.
export { usableOrigin }

const CONTENT_DIR = join(process.cwd(), 'content/blog')
const THEME_FILE = join(CONTENT_DIR, '.theme.css')

interface BunPress {
  highlightCode: (code: string, language: string, theme?: string) => Promise<string>
  wrapInLayout: (content: string, config: any, currentPath: string, layout?: string) => Promise<string>
  buildRssFeed?: (docsDir: string, config: any, rssConfig?: any) => Promise<string>
  buildSitemap?: (docsDir: string, config: any) => Promise<string>
  defaultConfig: any
}

type BlogThemeMode = 'colored' | 'light' | 'dark'

/** Branding knobs read from `config/blog.ts` (all optional there). */
interface BlogSiteConfig {
  title: string
  description: string
  /** Short title used in the layout nav; defaults to `title`. */
  siteTitle: string
  /** Fallback post author when frontmatter has none. */
  author: string
  /** Canonical site origin for feed/sitemap URLs when no request origin exists. */
  url: string
  nav: { text: string, link: string }[]
  /** Which modes the theme toggle offers. */
  themes: BlogThemeMode[]
  defaultTheme: BlogThemeMode
  /** Raw HTML for the footer colophon line. */
  colophon: string
  /** Empty-state heading shown when no posts exist yet. */
  emptyTitle: string
  /** Empty-state copy shown under the heading (plain text). */
  emptyText: string
}

/**
 * What a key missing from `config/blog.ts` falls back to: the app's own name
 * (APP_NAME) and origin (APP_URL). These were stacksjs.com's values, so an app
 * whose config left `url` out published a feed and sitemap linking to
 * stacksjs.com, under "The Stacks Blog".
 *
 * Read at call time rather than module load, so the app's env is in place.
 */
function blogDefaults(): BlogSiteConfig {
  const appName = (process.env.APP_NAME || '').trim()
  const appUrl = (process.env.APP_URL || '').trim().replace(/\/+$/, '')
  const title = appName ? `${appName} Blog` : 'Blog'

  return {
    title,
    description: '',
    siteTitle: title,
    author: appName,
    url: appUrl && !/^https?:\/\//.test(appUrl) ? `https://${appUrl}` : appUrl,
    nav: [
      { text: 'Home', link: '/' },
      { text: 'Blog', link: '/blog' },
    ],
    themes: ['colored', 'light', 'dark'],
    defaultTheme: 'colored',
    colophon: '<a href="/blog/feed.xml">RSS</a>',
    emptyTitle: 'No posts yet',
    emptyText: 'The first one is in the works. Leave your email and it will land in your inbox the moment it ships.',
  }
}

let sitePromise: Promise<BlogSiteConfig> | null = null

/** Load `config/blog.ts` and merge over the app-derived defaults (cached). */
function site(): Promise<BlogSiteConfig> {
  if (!sitePromise) {
    sitePromise = (async () => {
      try {
        const mod = await import(join(process.cwd(), 'config/blog.ts'))
        const cfg = (mod.default ?? {}) as Partial<BlogSiteConfig>
        const merged: BlogSiteConfig = { ...blogDefaults(), ...cfg }
        if (!cfg.siteTitle && cfg.title)
          merged.siteTitle = cfg.title
        return merged
      }
      catch {
        return blogDefaults()
      }
    })()
  }
  return sitePromise
}

let bunpressPromise: Promise<BunPress | null> | null = null

async function loadBunPress(): Promise<BunPress | null> {
  if (!bunpressPromise) {
    bunpressPromise = (async () => {
      const sourceCandidates = [
        join(homedir(), 'Code/Tools/bunpress/packages/bunpress/dist/src/index.js'),
        join(process.cwd(), 'pantry/@stacksjs/bunpress/dist/src/index.js'),
      ]

      const candidates = sourceCandidates.filter(entry => existsSync(entry))
      try {
        candidates.push(Bun.resolveSync('@stacksjs/bunpress', import.meta.dir))
      }
      catch {
        // BunPress is optional for apps that use their own blog renderer.
      }

      for (const entry of new Set(candidates)) {
        try {
          return (await import(entry)) as unknown as BunPress
        }
        catch (cause) {
          const detail = cause instanceof Error ? cause.message : String(cause)
          throw new Error(`[blog] Failed to import BunPress from ${entry}: ${detail}`, { cause })
        }
      }
      return null
    })()
  }
  return bunpressPromise
}

function escapeHtml(s: string): string {
  return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!))
}

function escapeXml(s: string): string {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&apos;' }[c]!))
}

function escapeCdata(s: string): string {
  return String(s).replaceAll(']]>', ']]]]><![CDATA[>')
}

function postUrl(baseUrl: string, slug: string): string {
  return `${baseUrl.replace(/\/$/, '')}/blog/${slug}`
}

function resolvePublicUrl(raw: unknown, origin: string): string | null {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!value) return null
  if (/^https?:\/\//i.test(value)) return value
  if (value.startsWith('/') && origin) return `${origin.replace(/\/$/, '')}${value}`
  return null
}

function normalizeTags(fm: Record<string, any>): string[] {
  const seen = new Set<string>()
  const collected: string[] = []
  const add = (value: unknown) => {
    const clean = String(value ?? '').trim()
    if (!clean) return
    const key = clean.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    collected.push(clean)
  }
  if (Array.isArray(fm.tags)) {
    for (const tag of fm.tags) add(tag)
  }
  else if (typeof fm.tags === 'string') {
    for (const tag of fm.tags.split(',')) add(tag)
  }
  if (typeof fm.category === 'string') add(fm.category)
  return collected
}

function firstMarkdownImage(body: string): string | null {
  const match = /!\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/.exec(body)
  return match?.[1] || null
}

function absolutizeRelativeHtmlUrls(html: string, origin: string): string {
  const cleanOrigin = origin.replace(/\/$/, '')
  if (!cleanOrigin) return html
  return html.replace(/\b(src|href)="(\/[^"]*)"/g, (_, attr: string, path: string) => `${attr}="${cleanOrigin}${path}"`)
}

const HTML_ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': '\'',
}

function stripTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(?:amp|lt|gt|quot|#39);/g, entity => HTML_ENTITIES[entity] ?? entity)
    .replace(/\s+/g, ' ')
    .trim()
}

function imageMimeType(url: string): string {
  const clean = url.split(/[?#]/)[0]?.toLowerCase() || ''
  if (clean.endsWith('.png')) return 'image/png'
  if (clean.endsWith('.webp')) return 'image/webp'
  if (clean.endsWith('.gif')) return 'image/gif'
  if (clean.endsWith('.svg')) return 'image/svg+xml'
  return 'image/jpeg'
}

interface FeedPostRecord {
  slug: string
  title: string
  url: string
  description: string
  author: string
  date?: string
  tags: string[]
  image: string | null
  contentHtml: string
  contentText: string
}

function readFeedPosts(origin: string, defaultAuthor: string): FeedPostRecord[] {
  return listPosts().slice(0, 50).map((entry) => {
    const file = join(CONTENT_DIR, `${entry.slug}.md`)
    let fm: Record<string, any> = entry.fm
    let body = ''
    if (existsSync(file)) {
      const parsed = splitFrontmatter(readFileSync(file, 'utf-8'))
      fm = { ...entry.fm, ...parsed.frontmatter }
      body = parsed.body
    }
    const contentHtml = body ? absolutizeRelativeHtmlUrls(renderSafeMarkdown(body), origin) : ''
    const contentText = contentHtml ? stripTags(contentHtml) : String(fm.description || '')
    const image = resolvePublicUrl(fm.image || fm.cover || firstMarkdownImage(body), origin)
    return {
      slug: entry.slug,
      title: String(fm.title || entry.slug),
      url: postUrl(origin, entry.slug),
      description: String(fm.description || contentText.slice(0, 240)),
      author: String(fm.author || defaultAuthor || ''),
      date: fm.date ? String(fm.date) : undefined,
      tags: normalizeTags(fm),
      image,
      contentHtml,
      contentText,
    }
  })
}

function rssDate(date?: string): string {
  if (!date)
    return ''
  const parsed = new Date(date)
  return Number.isNaN(parsed.getTime()) ? date : parsed.toUTCString()
}

function isoDate(date?: string): string | undefined {
  if (!date) return undefined
  const parsed = new Date(date)
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString()
}

async function fallbackFeedXml(baseUrl: string): Promise<string> {
  const cfg = await site()
  const origin = usableOrigin(baseUrl) || usableOrigin(cfg.url) || cfg.url
  const posts = readFeedPosts(origin, cfg.author)
  const feedUrl = `${origin.replace(/\/$/, '')}/blog/feed.xml`
  const newestDate = posts.map(p => rssDate(p.date)).find(Boolean)
  const items = posts.map((p) => {
    const lines = [
      '    <item>',
      `      <title>${escapeXml(p.title)}</title>`,
      `      <link>${escapeXml(p.url)}</link>`,
      `      <guid isPermaLink="true">${escapeXml(p.url)}</guid>`,
      ...(p.date ? [`      <pubDate>${escapeXml(rssDate(p.date))}</pubDate>`] : []),
      `      <description>${escapeXml(p.description)}</description>`,
      ...(p.author ? [`      <dc:creator>${escapeXml(p.author)}</dc:creator>`] : []),
      ...p.tags.map(tag => `      <category>${escapeXml(tag)}</category>`),
      ...(p.image ? [`      <enclosure url="${escapeXml(p.image)}" length="0" type="${imageMimeType(p.image)}"/>`] : []),
      ...(p.contentHtml ? [`      <content:encoded><![CDATA[${escapeCdata(p.contentHtml)}]]></content:encoded>`] : []),
      '    </item>',
    ]
    return lines.join('\n')
  }).join('\n')

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>${escapeXml(cfg.title)}</title>
    <link>${escapeXml(`${origin.replace(/\/$/, '')}/blog`)}</link>
    <description>${escapeXml(cfg.description)}</description>
    <atom:link href="${escapeXml(feedUrl)}" rel="self" type="application/rss+xml"/>
${newestDate ? `    <lastBuildDate>${escapeXml(newestDate)}</lastBuildDate>\n` : ''}${items}
  </channel>
</rss>`
}

async function fallbackFeedJson(baseUrl: string): Promise<string> {
  const cfg = await site()
  const origin = (usableOrigin(baseUrl) || usableOrigin(cfg.url) || cfg.url).replace(/\/$/, '')
  const posts = readFeedPosts(origin, cfg.author)
  const payload: Record<string, unknown> = {
    version: 'https://jsonfeed.org/version/1.1',
    title: cfg.title,
    home_page_url: `${origin}/blog`,
    feed_url: `${origin}/blog/feed.json`,
    description: cfg.description,
    ...(cfg.author ? { authors: [{ name: cfg.author }] } : {}),
    items: posts.map((p) => {
      const published = isoDate(p.date)
      return {
        id: p.url,
        url: p.url,
        title: p.title,
        summary: p.description,
        ...(p.contentHtml ? { content_html: p.contentHtml } : {}),
        ...(p.contentText ? { content_text: p.contentText } : {}),
        ...(published ? { date_published: published } : {}),
        ...(p.author ? { authors: [{ name: p.author }] } : {}),
        ...(p.tags.length ? { tags: p.tags } : {}),
        ...(p.image ? { image: p.image } : {}),
      }
    }),
  }
  return `${JSON.stringify(payload, null, 2)}\n`
}

function injectFeedDiscovery(html: string, title: string, origin: string): string {
  const cleanOrigin = origin.replace(/\/$/, '')
  const rssHref = cleanOrigin ? `${cleanOrigin}/blog/feed.xml` : '/blog/feed.xml'
  const jsonHref = cleanOrigin ? `${cleanOrigin}/blog/feed.json` : '/blog/feed.json'
  const links = [
    html.includes('application/rss+xml')
      ? ''
      : `  <link rel="alternate" type="application/rss+xml" title="${escapeHtml(title)}" href="${escapeHtml(rssHref)}">`,
    html.includes('application/feed+json')
      ? ''
      : `  <link rel="alternate" type="application/feed+json" title="${escapeHtml(title)} (JSON)" href="${escapeHtml(jsonHref)}">`,
  ].filter(Boolean).join('\n')
  if (!links || !html.includes('</head>')) return html
  return html.replace('</head>', `${links}\n</head>`)
}

async function fallbackSitemapXml(baseUrl: string): Promise<string> {
  const cfg = await site()
  const origin = usableOrigin(baseUrl) || usableOrigin(cfg.url) || cfg.url
  const urls = [`${origin}/blog`, ...listPosts().map(p => postUrl(origin, p.slug))]
    .map(url => `  <url><loc>${escapeXml(url)}</loc></url>`)
    .join('\n')

  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>`
}

function formatDate(d?: string): string {
  if (!d)
    return ''
  const date = new Date(d)
  if (Number.isNaN(date.getTime()))
    return d
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
  return `${months[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`
}

const THEME_BUTTONS: Record<BlogThemeMode, { label: string, glyph: string }> = {
  colored: { label: 'Glacier theme', glyph: '🌲' },
  light: { label: 'Light theme', glyph: '☀' },
  dark: { label: 'Dark theme', glyph: '🌙' },
}

/**
 * Chrome injected into every blog page:
 *   - an early (head-ish) script that applies the saved theme before paint and
 *     defines the toggle handler, then
 *   - a fixed theme switcher offering the configured modes.
 * The default mode comes from config (`defaultTheme`); the script only diverges
 * from it when the visitor has previously chosen another mode, or when a
 * `?theme=` override is present.
 */
async function blogChrome(): Promise<string> {
  const cfg = await site()
  const modes = cfg.themes.length ? cfg.themes : blogDefaults().themes
  const fallback = modes.includes(cfg.defaultTheme) ? cfg.defaultTheme : modes[0]
  const buttons = modes.map(m => `<button type="button" data-t="${m}" title="${THEME_BUTTONS[m].label}" aria-label="${THEME_BUTTONS[m].label}" onclick="stxBlogTheme('${m}')">${THEME_BUTTONS[m].glyph}</button>`).join('\n      ')
  const toggle = modes.length > 1
    ? `<div class="blog-theme-toggle" role="group" aria-label="Theme">
      ${buttons}
    </div>`
    : ''

  return `<script>
    (function () {
      var modes = ${JSON.stringify(modes)}
      function ok(theme) {
        return modes.indexOf(theme) !== -1
      }

      var queryTheme = ''
      try {
        queryTheme = new URLSearchParams(location.search).get('theme') || ''
      }
      catch {}

      // 'stacks-theme' is the shared key; the marketing page writes it too, so a
      // choice made on / carries to /blog. 'stacks-blog-theme' is the old
      // blog-only key, read once so an existing choice is not thrown away.
      var savedTheme = ''
      try {
        savedTheme = localStorage.getItem('stacks-theme') || localStorage.getItem('stacks-blog-theme') || ''
      }
      catch {}

      // A visitor who has never chosen gets their OS preference rather than a
      // hard-coded default, which is what prefers-color-scheme is for. The
      // configured default still answers for everyone who prefers light.
      var prefersDark = false
      try {
        prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches
      }
      catch {}

      var systemTheme = (prefersDark && ok('dark')) ? 'dark' : ${JSON.stringify(fallback)}
      var theme = ok(queryTheme) ? queryTheme : (ok(savedTheme) ? savedTheme : systemTheme)
      document.documentElement.setAttribute('data-theme', theme)
      window.stxBlogTheme = function (nextTheme) {
        try {
          localStorage.setItem('stacks-theme', nextTheme)
        }
        catch {}
        document.documentElement.setAttribute('data-theme', nextTheme)
      }
    })()
  </script>
    ${toggle}`
}

/** Minimal hairline footer that closes out every blog page. */
async function blogFooter(): Promise<string> {
  const cfg = await site()
  return `<footer class="blog-foot">
      <p class="colophon">${cfg.colophon}</p>
    </footer>`
}

async function blogConfig(bp: BunPress, fm: Record<string, any>) {
  const cfg = await site()
  const themeCss = existsSync(THEME_FILE) ? readFileSync(THEME_FILE, 'utf-8') : ''
  const baseCss = (bp.defaultConfig.markdown?.css as string) || ''
  return {
    ...bp.defaultConfig,
    title: fm.title || cfg.title,
    description: fm.description || cfg.description,
    docsDir: CONTENT_DIR,
    theme: 'bun',
    markdown: { ...bp.defaultConfig.markdown, css: `${baseCss}\n${articleCss()}\n${themeCss}` },
    themeConfig: {
      siteTitle: cfg.siteTitle,
      nav: cfg.nav,
    },
  }
}

/**
 * The published blog's paths, for the site-wide `/sitemap.xml` to merge in
 * (see `./seo.ts`). Empty when there are no published posts, so an app with an
 * empty `content/blog` does not advertise a listing page.
 *
 * Driven by `listPosts()` like the feed and `/blog/sitemap.xml`, so a draft is
 * missing from every one of them rather than from some.
 */
export function blogSitemapPaths(contentDir: string = CONTENT_DIR): string[] {
  return blogSitemapEntries(contentDir).map(entry => entry.path)
}

/** A blog path for `/sitemap.xml`, with the day it last changed where the post says. */
export interface BlogSitemapEntry {
  path: string
  /** `YYYY-MM-DD`. Left out when the post's dates cannot be read as one. */
  lastmod?: string
}

/**
 * {@link blogSitemapPaths} with each path's `lastmod`.
 *
 * A post's is its frontmatter `updated`, else its `date`: every published
 * post has a date, and the sitemap used to list all of them with none, so a
 * crawler had nothing to tell a post edited yesterday from one untouched for a
 * year. The `/blog` listing changes when a post does, so it carries the newest.
 *
 * A date that cannot be read gives no `lastmod` at all. Today's date in its
 * place would say the post changed on every fetch, and a `lastmod` that is
 * wrong some of the time is one a crawler learns to ignore all of the time.
 */
export function blogSitemapEntries(contentDir: string = CONTENT_DIR): BlogSitemapEntry[] {
  const posts = listPosts(contentDir)
  if (posts.length === 0)
    return []

  const entries = posts.map((post): BlogSitemapEntry => {
    const lastmod = sitemapDate(post.fm.updated) ?? sitemapDate(post.fm.date)
    return { path: `/blog/${post.slug}`, ...(lastmod ? { lastmod } : {}) }
  })
  // `YYYY-MM-DD` sorts as text the way it sorts as a date.
  const newest = entries.map(entry => entry.lastmod).filter((day): day is string => Boolean(day)).sort().pop()
  return [{ path: '/blog', ...(newest ? { lastmod: newest } : {}) }, ...entries]
}

/**
 * A frontmatter date as the `YYYY-MM-DD` a sitemap takes, or undefined.
 *
 * One written `2026-01-05`, with or without a time after it, is that day as
 * written: no clock or time zone is consulted, so the same file gives the same
 * `lastmod` on every machine. A named month and a year (`January 5, 2026`) is
 * read in local time and answered in local time, which is the day that was
 * written. A day that does not exist (`2026-02-30`), a bare number and a
 * numeric date with slashes are no date.
 */
export function sitemapDate(value?: string): string | undefined {
  const text = String(value ?? '').trim()
  if (!text)
    return undefined

  const written = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/)
  if (written) {
    const day = `${written[1]}-${written[2]}-${written[3]}`
    const parsed = new Date(`${day}T00:00:00Z`)
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(day) ? day : undefined
  }

  // `Date` reads far more than dates: a bare number is a year or a count of
  // milliseconds, `01/02/2026` is two different days depending on who wrote
  // it, and some engines find a date in any word followed by a digit. Only a
  // named month beside a four-digit year is taken as one.
  if (!/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/i.test(text) || !/\b\d{4}\b/.test(text))
    return undefined
  const parsed = new Date(text)
  if (Number.isNaN(parsed.getTime()))
    return undefined
  const pad = (part: number): string => String(part).padStart(2, '0')
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}`
}

/**
 * The published posts, featured first and then newest first, read by
 * `@stacksjs/cms/blog`: the same reader stx-native blog pages use, so the
 * pages, the feed and the sitemap agree on what is published. A real post
 * needs a title and a date, which skips docs like STRATEGY.md; `draft: true`
 * (set by the dashboard) holds one back from all of them.
 */
function listPosts(contentDir: string = CONTENT_DIR): { slug: string, fm: Record<string, string> }[] {
  return loadPosts({ dir: contentDir }).map(post => ({ slug: post.slug, fm: post.frontmatter }))
}

// ── HTML/XML builders (shared by the dynamic + static paths) ─────────────────

async function notFoundHtml(bp: BunPress): Promise<string> {
  const body = `
    <a class="blog-back" href="/blog">← All posts</a>
    <div class="blog-404">
      <p class="blog-kicker">404</p>
      <h1>Nothing here</h1>
      <p>This post doesn't exist (or it moved). Head back to <a href="/blog">all posts</a>.</p>
    </div>`
  return bp.wrapInLayout(await blogChrome() + body + await blogFooter(), await blogConfig(bp, { title: 'Not found' }), '/blog', 'page')
}

/** A post's YAML frontmatter and the Markdown after it. */
function splitFrontmatter(raw: string): { frontmatter: Record<string, any>, body: string } {
  const normalized = raw.replace(/\r\n/g, '\n')
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized)
  if (!match)
    return { frontmatter: {}, body: normalized }
  let frontmatter: unknown
  try {
    frontmatter = Bun.YAML.parse(match[1] ?? '')
  }
  catch {
    frontmatter = null
  }
  return {
    frontmatter: frontmatter && typeof frontmatter === 'object' && !Array.isArray(frontmatter) ? frontmatter as Record<string, any> : {},
    body: normalized.slice(match[0].length),
  }
}

function unescapeHtml(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, '\'').replace(/&amp;/g, '&')
}

/**
 * Syntax-highlight the fenced code blocks in rendered post HTML. The
 * highlighter escapes the code it is given, so `<` in code still shows as `<`.
 */
async function highlightCodeBlocks(bp: BunPress, html: string): Promise<string> {
  const theme = bp.defaultConfig.markdown?.syntaxHighlightTheme || 'github-light'
  const blocks = /<pre><code class="language-([\w+#.-]{1,30})">([\s\S]*?)<\/code><\/pre>/g
  const highlighted: string[] = []
  for (const [, lang = '', code = ''] of html.matchAll(blocks))
    highlighted.push(await bp.highlightCode(unescapeHtml(code).replace(/\n$/, ''), lang, theme))
  let index = 0
  return html.replace(blocks, (_, lang: string) => `<pre data-lang="${lang}"><code class="language-${lang}">${highlighted[index++]}</code></pre>`)
}

/** Full HTML for a single post, or null if the markdown file doesn't exist. */
async function postHtml(bp: BunPress, slug: string, origin: string): Promise<string | null> {
  const cfg = await site()
  const file = join(CONTENT_DIR, `${slug}.md`)
  if (!existsSync(file))
    return null

  const raw = readFileSync(file, 'utf-8')
  const { frontmatter: fm, body } = splitFrontmatter(raw)
  // Figures, image grids sized from the files in public/, lazy loading,
  // click-to-zoom and embeds for bare links (see @stacksjs/cms/article).
  const html = renderPostHtml(await highlightCodeBlocks(bp, renderSafeMarkdown(body)))

  // Only real posts (title + date) are served; prose docs in content/blog/
  // (e.g. STRATEGY.md) are not addressable as posts. `draft: true` 404s here as
  // well as hiding from the listing, so an unpublished post has no public URL.
  // BunPress parses YAML, so `draft` arrives as a boolean, not the string the
  // single-line parser behind `listPosts` sees.
  if (!fm.title || !fm.date || fm.draft === true || fm.draft === 'true')
    return null

  const author = fm.author || cfg.author
  const initial = escapeHtml(author.charAt(0).toUpperCase())
  const header = `
    <a class="blog-back" href="/blog">← All posts</a>
    <div class="blog-post-head">
      <p class="blog-post-meta">
        <time>${escapeHtml(formatDate(fm.date))}</time>
        <span class="dot">·</span>
        <span class="author">${escapeHtml(author)}</span>
      </p>
      <h1>${escapeHtml(fm.title || slug)}</h1>
    </div>`

  const authorCard = fm.authorBio
    ? `<aside class="blog-author-card">
        <div class="avatar">${initial}</div>
        <div><span class="name">${escapeHtml(author)}</span><p class="bio">${escapeHtml(fm.authorBio)}</p></div>
      </aside>`
    : ''

  const shareUrl = `${origin}/blog/${slug}`
  const share = `
    <div class="blog-share">
      <span class="blog-share-label">Share</span>
      <a href="https://twitter.com/intent/tweet?url=${encodeURIComponent(shareUrl)}&text=${encodeURIComponent(fm.title || '')}" target="_blank" rel="noreferrer">X / Twitter</a>
      <a href="https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(shareUrl)}" target="_blank" rel="noreferrer">LinkedIn</a>
    </div>`

  const others = listPosts().filter(p => p.slug !== slug).slice(0, 3)
  const more = others.length
    ? `<nav class="blog-more">
        <h2>More from the blog</h2>
        <ul>${others.map(p => `<li><a href="/blog/${escapeHtml(p.slug)}">${escapeHtml(p.fm.title || p.slug)}</a></li>`).join('')}</ul>
      </nav>`
    : ''

  const rendered = await bp.wrapInLayout(await blogChrome() + header + html + authorCard + share + more + await blogFooter() + articleScript(), await blogConfig(bp, fm), `/blog/${slug}`, 'page')
  return injectFeedDiscovery(rendered, cfg.title, usableOrigin(origin) || usableOrigin(cfg.url) || '')
}

/** Full HTML for the blog listing. */
async function indexHtml(bp: BunPress, origin = ''): Promise<string> {
  const cfg = await site()
  const posts = listPosts()

  // Editorial index: the lead post (featured first, otherwise newest) gets a
  // hero treatment, everything after it is a hairline row. No thumbnails;
  // type, rules, and whitespace carry the page.
  const [lead, ...rest] = posts
  const leadHtml = lead
    ? `<a class="blog-feature" href="/blog/${escapeHtml(lead.slug)}">
        <p class="blog-feature-meta">${lead.fm.featured === 'true' ? '<span class="chip">Featured</span>' : ''}<time>${escapeHtml(formatDate(lead.fm.date))}</time></p>
        <h2>${escapeHtml(lead.fm.title || lead.slug)}</h2>
        <p class="blog-feature-excerpt">${escapeHtml((lead.fm.description || '').slice(0, 200))}</p>
        <span class="blog-read">Read the post <span class="arrow" aria-hidden="true">→</span></span>
      </a>`
    : ''
  const rows = rest.map(p => `<a class="blog-row" href="/blog/${escapeHtml(p.slug)}">
      <time>${escapeHtml(formatDate(p.fm.date))}</time>
      <div class="blog-row-main">
        <h2>${escapeHtml(p.fm.title || p.slug)}</h2>
        <p>${escapeHtml((p.fm.description || '').slice(0, 160))}</p>
      </div>
      <span class="blog-row-arrow" aria-hidden="true">→</span>
    </a>`).join('\n')
  const cards = leadHtml + (rest.length ? `<div class="blog-index">${rows}</div>` : '')

  // Empty state doubles as an email-capture moment: every Stacks app ships the
  // public `/api/email/subscribe` endpoint, so the form works out of the box.
  const emptyState = `
    <div class="blog-empty">
      <h2>${escapeHtml(cfg.emptyTitle)}</h2>
      <p>${escapeHtml(cfg.emptyText)}</p>
      <form class="blog-subscribe" method="POST" action="/api/email/subscribe">
        <input type="email" name="email" placeholder="you@example.com" autocomplete="email" aria-label="Email address" required>
        <input type="hidden" name="source" value="blog-empty">
        <button type="submit">Subscribe</button>
        <p class="blog-form-note" role="status" aria-live="polite"></p>
      </form>
    </div>
    <script>
      (function () {
        var form = document.querySelector('.blog-subscribe')
        if (!form) return
        var note = form.querySelector('.blog-form-note')
        var button = form.querySelector('button[type="submit"]')
        var say = function (text) { if (note) note.textContent = text }
        form.addEventListener('submit', function (event) {
          event.preventDefault()
          var input = form.querySelector('input[name="email"]')
          if (!input || !input.value) { say('Enter an email address first.'); return }
          if (button) button.disabled = true
          say('Subscribing...')
          var body = new URLSearchParams()
          body.set('email', input.value)
          body.set('source', 'blog-empty')
          fetch('/api/email/subscribe', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: body.toString(),
          })
            .then(function (res) { return res.json().catch(function () { return {} }) })
            .then(function (data) {
              if (data && data.success) {
                say(data.message === 'Already subscribed' ? 'You are already on the list.' : 'Subscribed. Check your inbox to confirm.')
                form.reset()
              }
              else {
                say((data && data.message) || 'Something went wrong. Try again.')
              }
            })
            .catch(function () { say('Network error. Try again in a moment.') })
            .finally(function () { if (button) button.disabled = false })
        })
      })()
    </script>`

  const body = `
    <div class="blog-head">
      <h1>${escapeHtml(cfg.title)}</h1>
      <p class="blog-head-sub">${escapeHtml(cfg.description)}</p>
      ${posts.length ? `<p class="blog-count">${posts.length} ${posts.length === 1 ? 'post' : 'posts'}</p>` : ''}
    </div>
    <div class="blog-list">${cards || emptyState}</div>`

  const rendered = await bp.wrapInLayout(await blogChrome() + body + await blogFooter(), await blogConfig(bp, { title: cfg.title, description: cfg.description }), '/blog', 'page')
  return injectFeedDiscovery(rendered, cfg.title, usableOrigin(origin) || usableOrigin(cfg.url) || '')
}

/**
 * RSS feed, JSON Feed 1.1, and XML sitemap. `baseUrl` is the site origin (no /blog).
 *
 * Both are generated from `listPosts()` rather than BunPress's `buildRssFeed` /
 * `buildSitemap`. Those scan `content/blog/*.md` themselves and have no concept
 * of our `draft` flag, so they published an unfinished post's title, description,
 * and link even though the listing hid it and its own URL 404'd. Driving every
 * public surface off `listPosts()` keeps one answer to "what is published".
 */
async function feedXml(baseUrl: string): Promise<string> {
  return fallbackFeedXml(baseUrl)
}

async function feedJson(baseUrl: string): Promise<string> {
  return fallbackFeedJson(baseUrl)
}

async function sitemapXml(baseUrl: string): Promise<string> {
  return fallbackSitemapXml(baseUrl)
}

// ── Dynamic path (dev server onRequest) ──────────────────────────────────────

/**
 * Render a blog request via BunPress, or return null to let the caller handle
 * non-blog paths. Handles the listing, posts, the RSS/JSON feeds, and the sitemap.
 */
export async function renderBlog(req: Request): Promise<Response | null> {
  if (req.method !== 'GET' && req.method !== 'HEAD')
    return null

  const url = new URL(req.url)
  const { pathname } = url
  const isFeed = pathname === '/blog/feed.xml'
  const isJsonFeed = pathname === '/blog/feed.json'
  const isSitemap = pathname === '/blog/sitemap.xml'
  const isPage = pathname === '/blog' || pathname === '/blog/' || /^\/blog\/[^/.]+$/.test(pathname)
  if (!isFeed && !isJsonFeed && !isSitemap && !isPage)
    return null // assets, category/tag, etc. → not ours

  if (isFeed)
    return new Response(await feedXml(url.origin), { headers: { 'Content-Type': 'application/rss+xml; charset=utf-8' } })
  if (isJsonFeed)
    return new Response(await feedJson(url.origin), { headers: { 'Content-Type': 'application/feed+json; charset=utf-8' } })
  if (isSitemap)
    return new Response(await sitemapXml(url.origin), { headers: { 'Content-Type': 'application/xml; charset=utf-8' } })

  const bp = await loadBunPress()
  if (!bp)
    return null // BunPress unavailable — fall back to whatever the caller does

  const html = (s: string, status = 200) => new Response(s, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } })

  if (pathname === '/blog' || pathname === '/blog/')
    return html(await indexHtml(bp, url.origin))

  const slug = pathname.replace(/^\/blog\//, '').replace(/\/$/, '')
  const post = await postHtml(bp, slug, url.origin)
  return post ? html(post) : html(await notFoundHtml(bp), 404)
}

/**
 * RSS + JSON Feed + sitemap for an stx-native blog. When an app renders /blog
 * with its own stx views (so BunPress is skipped for the HTML pages), it still
 * wants /blog/feed.xml, /blog/feed.json and /blog/sitemap.xml — these are
 * generated straight from `content/blog/*.md` with NO BunPress dependency, so
 * they work in dev and production alike. Returns null for any non-feed path
 * (the stx page layer then handles /blog and /blog/<slug>). Absolute URLs use
 * the configured site url (blog config), never the loopback request origin.
 */
export async function renderBlogFeed(req: Request): Promise<Response | null> {
  if (req.method !== 'GET' && req.method !== 'HEAD')
    return null
  const { pathname } = new URL(req.url)
  if (pathname === '/blog/feed.xml')
    return new Response(await fallbackFeedXml(''), { headers: { 'Content-Type': 'application/rss+xml; charset=utf-8' } })
  if (pathname === '/blog/feed.json')
    return new Response(await fallbackFeedJson(''), { headers: { 'Content-Type': 'application/feed+json; charset=utf-8' } })
  if (pathname === '/blog/sitemap.xml')
    return new Response(await fallbackSitemapXml(''), { headers: { 'Content-Type': 'application/xml; charset=utf-8' } })
  return null
}

// ── Static path (deploy-time build → dist/blog) ──────────────────────────────

/**
 * Build the blog to a static directory the same way /docs is built (see
 * config/cloud.ts). Emits clean-URL pages (`<slug>/index.html`), the listing,
 * the RSS feed, JSON Feed 1.1, and the sitemap. `baseUrl` is the deployed site
 * origin (e.g. https://stacksjs.com) — used for absolute feed/sitemap/share URLs.
 */
export async function buildBlog(options: { outDir: string, baseUrl?: string } = { outDir: 'dist/blog' }): Promise<void> {
  const outDir = options.outDir || 'dist/blog'
  // `options.baseUrl` comes from APP_URL at deploy time and is not trusted: see
  // `usableOrigin`. An unusable value falls back to the configured site url
  // rather than being baked into every absolute link.
  const siteUrl = (await site()).url
  const baseUrl = usableOrigin(options.baseUrl) || usableOrigin(siteUrl) || siteUrl.replace(/\/$/, '')

  if (options.baseUrl && !usableOrigin(options.baseUrl)) {
    // eslint-disable-next-line no-console
    console.warn(`[blog] ignoring unusable baseUrl ${JSON.stringify(options.baseUrl)}; falling back to ${baseUrl}`)
  }

  const bp = await loadBunPress()
  if (!bp)
    throw new Error('[blog] BunPress not found; cannot build the blog.')

  mkdirSync(outDir, { recursive: true })
  const write = (rel: string, content: string) => {
    const target = join(outDir, rel)
    mkdirSync(join(target, '..'), { recursive: true })
    writeFileSync(target, content, 'utf-8')
  }

  // Listing
  write('index.html', await indexHtml(bp, baseUrl))

  // Posts — clean-URL directories (`<slug>/index.html`).
  const posts = listPosts()
  for (const p of posts) {
    const html = await postHtml(bp, p.slug, baseUrl)
    if (html)
      write(join(p.slug, 'index.html'), html)
  }

  // SEO & Feeds
  write('feed.xml', await feedXml(baseUrl))
  write('feed.json', await feedJson(baseUrl))
  write('sitemap.xml', await sitemapXml(baseUrl))

  // eslint-disable-next-line no-console
  console.log(`[blog] built ${posts.length} post(s) + listing, feed.xml, feed.json, sitemap.xml → ${outDir}`)
}
