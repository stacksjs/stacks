/**
 * `/sitemap.xml` and `/robots.txt` generated from an app's views (../src/seo.ts).
 *
 * The failure this replaces is silent by construction: a hand-written sitemap
 * in `public/` goes stale the day a page is added, and a crawler never reports
 * the pages it was not told about. So the tests pin both halves - which views
 * are listed, and which are not and why - against a real directory of views.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { blogSitemapEntries, blogSitemapPaths, sitemapDate } from '../src/blog'
import {
  buildRobotsTxt,
  buildSitemapXml,
  collectSitemapEntries,
  createSiteSeoHandler,
  declaresNoindex,
  describeSeoAtBoot,
  isDisallowedByRobots,
  isErrorViewPath,
  pathMatchesExclude,
  pathsMissingFromSitemap,
  requiresAuth,
  resolveSeoOrigin,
  scanViewSitemapEntries,
  sitemapLocs,
} from '../src/seo'

let root: string

function write(rel: string, content = '<div>page</div>'): void {
  const file = join(root, rel)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'stacks-seo-'))
  write('resources/views/index.stx')
  write('resources/views/pricing.stx')
  write('resources/views/docs/index.stx')
  write('resources/views/404.stx')
  write('resources/views/errors/500.stx')
  write('resources/views/checkout/[plan].stx')
  write('resources/views/layouts/default.stx')
  write('resources/views/components/Card.stx')
  write('resources/views/emails/welcome.stx')
  write('resources/views/_draft.stx')
  write('resources/views/thanks.stx', '<script server>\nconst noindex = true\n</script>\n<div>thanks</div>')
  write('resources/views/dashboard.stx', '<head><meta name="robots" content="noindex, nofollow"></head>')
  write('resources/views/account.stx', '<script server>\ndefinePageMeta({ middleware: [\'auth\'] })\n</script>')
  write('resources/views/admin/index.stx')
  write('content/blog/hello.md', '---\ntitle: Hello\ndate: 2026-01-01\n---\nBody')
  write('content/blog/edited.md', '---\ntitle: Edited\ndate: 2026-01-10\nupdated: 2026-03-05\n---\nBody')
  write('content/blog/undated.md', '---\ntitle: Undated\ndate: sometime soon\n---\nBody')
  // Newer than every published post, and never listed, so it dates nothing.
  write('content/blog/wip.md', '---\ntitle: WIP\ndate: 2026-02-01\nupdated: 2026-12-01\ndraft: true\n---\nBody')
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('declaresNoindex', () => {
  it('reads a robots meta tag in either attribute order', () => {
    expect(declaresNoindex('<meta name="robots" content="noindex">')).toBe(true)
    expect(declaresNoindex('<meta content="noindex, nofollow" name="robots" />')).toBe(true)
    expect(declaresNoindex('<meta name="googlebot" content="noindex">')).toBe(true)
  })

  it('reads a head object and the noindex flag a head partial consumes', () => {
    expect(declaresNoindex(`useSeoMeta({ robots: 'noindex, follow' })`)).toBe(true)
    expect(declaresNoindex('const noindex = true')).toBe(true)
    expect(declaresNoindex('definePageMeta({ sitemap: false })')).toBe(true)
  })

  it('does not fire on an indexable page, a false flag or a comment', () => {
    expect(declaresNoindex('<meta name="robots" content="index, follow">')).toBe(false)
    expect(declaresNoindex('const noindex = false')).toBe(false)
    expect(declaresNoindex('<!-- <meta name="robots" content="noindex"> -->')).toBe(false)
    expect(declaresNoindex('// const noindex = true')).toBe(false)
    // A conditional in a shared partial is not this page saying noindex.
    expect(declaresNoindex(`robots: hidden ? 'noindex' : 'index, follow'`)).toBe(false)
    // `https://` must not be read as the start of a line comment.
    expect(declaresNoindex('<a href="https://x.com">x</a><meta name="robots" content="noindex">')).toBe(true)
  })
})

describe('page classification', () => {
  it('recognises the auth page middleware', () => {
    expect(requiresAuth(`definePageMeta({ middleware: ['auth'] })`)).toBe(true)
    expect(requiresAuth(`definePageMeta({ middleware: 'auth' })`)).toBe(true)
    expect(requiresAuth(`definePageMeta({ middleware: ['guest'] })`)).toBe(false)
  })

  it('recognises error and holding pages', () => {
    expect(isErrorViewPath('/404')).toBe(true)
    expect(isErrorViewPath('/errors/whatever')).toBe(true)
    expect(isErrorViewPath('/coming-soon')).toBe(true)
    expect(isErrorViewPath('/pricing')).toBe(false)
  })

  it('matches config excludes exactly or by subtree', () => {
    expect(pathMatchesExclude('/admin', '/admin/')).toBe(true)
    expect(pathMatchesExclude('/admin/users', '/admin/')).toBe(true)
    expect(pathMatchesExclude('/administrator', '/admin/')).toBe(false)
    expect(pathMatchesExclude('/admin/users', '/admin*')).toBe(true)
    expect(pathMatchesExclude('/admin/users', '/admin')).toBe(false)
  })

  it('applies robots.txt precedence: longest rule wins, Allow wins a tie', () => {
    const group = { allow: ['/', '/api/public'], disallow: ['/api/', '/thanks', '/*.pdf$'] }
    expect(isDisallowedByRobots('/api/users', group)).toBe(true)
    expect(isDisallowedByRobots('/api/public/x', group)).toBe(false)
    expect(isDisallowedByRobots('/thanks', group)).toBe(true)
    expect(isDisallowedByRobots('/files/a.pdf', group)).toBe(true)
    expect(isDisallowedByRobots('/files/a.pdf.html', group)).toBe(false)
    expect(isDisallowedByRobots('/pricing', group)).toBe(false)
  })
})

describe('scanViewSitemapEntries', () => {
  it('lists static pages and says why every other view was skipped', async () => {
    const scan = await scanViewSitemapEntries(join(root, 'resources/views'), { sitemap: { exclude: ['/admin/'] } })

    expect(scan.entries.map(entry => entry.loc)).toEqual(['/', '/docs', '/pricing'])
    expect(scan.entries[0]!.priority).toBe(1)
    expect(scan.entries[0]!.lastmod).toMatch(/^\d{4}-\d{2}-\d{2}$/)

    const reasons = Object.fromEntries(scan.skipped.map(skip => [skip.path, skip.reason]))
    expect(reasons).toMatchObject({
      '/404': 'error-page',
      '/errors/500': 'error-page',
      '/checkout/[plan]': 'dynamic',
      '/layouts/default': 'non-page',
      '/components/Card': 'non-page',
      '/emails/welcome': 'non-page',
      '/_draft': 'non-page',
      '/thanks': 'noindex',
      '/dashboard': 'noindex',
      '/account': 'auth',
      '/admin': 'excluded',
    })
  })

  it('leaves out a page robots.txt disallows', async () => {
    const scan = await scanViewSitemapEntries(join(root, 'resources/views'), { robots: { disallow: ['/pricing'] } })
    expect(scan.skipped).toContainEqual({ path: '/pricing', reason: 'disallowed' })
  })

  it('is empty for an app with no views', async () => {
    expect(await scanViewSitemapEntries(join(root, 'missing'))).toEqual({ entries: [], skipped: [] })
  })
})

describe('collectSitemapEntries', () => {
  it('merges the blog and config into one list, each path once', async () => {
    const entries = await collectSitemapEntries({
      root,
      origin: 'https://example.com',
      seo: {
        sitemap: {
          include: ['/checkout/monthly', { loc: '/pricing', priority: 0.9 }, 'https://example.com/extra'],
          entries: async () => ['/products/mug', '/admin/secret'],
          exclude: ['/admin/'],
        },
        robots: { disallow: ['/checkout/'] },
      },
    })

    const paths = entries.map(entry => entry.loc)
    // Published posts only: the draft never appears.
    expect(paths).toContain('/blog')
    expect(paths).toContain('/blog/hello')
    expect(paths).not.toContain('/blog/wip')
    expect(paths).toContain('/products/mug')
    expect(paths).toContain('https://example.com/extra')
    // Config cannot list what exclude or robots.txt keeps out.
    expect(paths).not.toContain('/checkout/monthly')
    expect(paths).not.toContain('/admin/secret')
    // Restating a view's path overrides its entry rather than duplicating it.
    expect(entries.filter(entry => entry.loc === '/pricing')).toEqual([expect.objectContaining({ priority: 0.9 })])
  })

  it('survives a failing entries() and lists the rest', async () => {
    const entries = await collectSitemapEntries({
      root,
      origin: '',
      seo: { sitemap: { entries: () => { throw new Error('no database') } } },
    })
    expect(entries.map(entry => entry.loc)).toContain('/pricing')
  })

  it('is empty when the sitemap is turned off', async () => {
    expect(await collectSitemapEntries({ root, origin: '', seo: { sitemap: false } })).toEqual([])
  })

  it('gives each entry its language versions from seo.sitemap.alternates(path)', async () => {
    const asked: string[] = []
    const entries = await collectSitemapEntries({
      root,
      origin: 'https://example.com',
      seo: {
        sitemap: {
          include: ['https://example.com/extra', { loc: '/docs', alternates: [] }],
          alternates: (path) => {
            asked.push(path)
            return path.startsWith('/blog') ? undefined : [{ hreflang: 'en', href: path }, { hreflang: 'de', href: `${path}?locale=de` }]
          },
        },
      },
    })
    const byLoc = Object.fromEntries(entries.map(entry => [entry.loc, entry]))
    expect(byLoc['/pricing']!.alternates).toEqual([{ hreflang: 'en', href: '/pricing' }, { hreflang: 'de', href: '/pricing?locale=de' }])
    // The hook is asked by path, also for an absolute loc.
    expect(asked).toContain('/extra')
    // Nothing returned: no alternates. An entry's own [] wins over the hook.
    expect(byLoc['/blog/hello']!.alternates).toBeUndefined()
    expect(byLoc['/docs']!.alternates).toEqual([])
  })

  it('serves the sitemap without alternates when the hook throws', async () => {
    const entries = await collectSitemapEntries({
      root,
      origin: '',
      seo: { sitemap: { alternates: () => { throw new Error('no locales') } } },
    })
    expect(entries.map(entry => entry.loc)).toContain('/pricing')
    expect(entries.every(entry => !entry.alternates)).toBe(true)
  })
})

describe('a blog post\'s date, as a sitemap takes it', () => {
  it('is the day as written, with or without a time, on any machine', () => {
    expect(sitemapDate('2026-01-05')).toBe('2026-01-05')
    expect(sitemapDate(' 2026-01-05 ')).toBe('2026-01-05')
    // Late evening west of Greenwich is still the day the author wrote.
    expect(sitemapDate('2026-01-05T23:30:00-08:00')).toBe('2026-01-05')
    expect(sitemapDate('2026-01-05 09:00')).toBe('2026-01-05')
  })

  it('reads a named month and a year as that day', () => {
    expect(sitemapDate('January 5, 2026')).toBe('2026-01-05')
    expect(sitemapDate('5 Mar 2026')).toBe('2026-03-05')
  })

  it('is nothing for what is not a date, rather than a guess', () => {
    for (const value of [undefined, '', '   ', 'sometime soon', 'draft 1', '2026', '1767225600000', '01/02/2026', '2026-02-30', '2026-13-01', '2026-1-5'])
      expect(sitemapDate(value), String(value)).toBeUndefined()
  })

  it('lists the published posts with their dates, newest on the listing', () => {
    expect(blogSitemapEntries(join(root, 'content/blog')).sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: '/blog', lastmod: '2026-03-05' },
      { path: '/blog/edited', lastmod: '2026-03-05' },
      { path: '/blog/hello', lastmod: '2026-01-01' },
      { path: '/blog/undated' },
    ])
    expect(blogSitemapPaths(join(root, 'content/blog')).sort()).toEqual(['/blog', '/blog/edited', '/blog/hello', '/blog/undated'])
    expect(blogSitemapEntries(join(root, 'content/none'))).toEqual([])
  })

  it('gives the listing no date when no post has one', () => {
    const dir = join(root, 'content/undated-only')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'one.md'), '---\ntitle: One\ndate: to be decided\n---\nBody')
    expect(blogSitemapEntries(dir)).toEqual([{ path: '/blog' }, { path: '/blog/one' }])
  })
})

describe('the generated files', () => {
  it('writes absolute URLs, and a lastmod only where one is known', async () => {
    const xml = await buildSitemapXml({ root, origin: 'https://example.com' })
    expect(sitemapLocs(xml)).toContain('https://example.com/pricing')
    expect(sitemapLocs(xml)).toContain('https://example.com/blog/hello')
    // A post whose date cannot be read carries none rather than today's.
    const post = xml.slice(xml.indexOf('https://example.com/blog/undated'))
    expect(post.slice(0, post.indexOf('</url>'))).not.toContain('<lastmod>')
  })

  // Every post's frontmatter has a date, and the sitemap listed all of them
  // with no `lastmod`, so a crawler could not tell which had changed.
  it('dates each blog post from its frontmatter, and the listing from the newest', async () => {
    const xml = await buildSitemapXml({ root, origin: 'https://example.com' })
    const lastmodOf = (path: string): string | undefined => {
      const url = xml.split('<url>').find(block => block.includes(`<loc>https://example.com${path}</loc>`))
      expect(url, path).toBeDefined()
      return url!.match(/<lastmod>([^<]*)<\/lastmod>/)?.[1]
    }

    expect(lastmodOf('/blog/hello')).toBe('2026-01-01')
    // `updated` is when it last changed; `date` is when it was published.
    expect(lastmodOf('/blog/edited')).toBe('2026-03-05')
    expect(lastmodOf('/blog/undated')).toBeUndefined()
    // The listing changed when the newest post did. The draft's date is not it.
    expect(lastmodOf('/blog')).toBe('2026-03-05')
    expect(xml).not.toContain('2026-12-01')
    expect(xml).not.toContain('/blog/wip')
  })

  it('lets config restate a post with a lastmod of its own', async () => {
    const entries = await collectSitemapEntries({ root, origin: '', seo: { sitemap: { include: [{ loc: '/blog/hello', lastmod: '2026-06-30' }] } } })
    expect(entries.find(entry => entry.loc === '/blog/hello')).toMatchObject({ lastmod: '2026-06-30', priority: 0.6 })
  })

  it('writes language alternates as xhtml:link on each <url>', async () => {
    const xml = await buildSitemapXml({
      root,
      origin: 'https://example.com',
      seo: { sitemap: { alternates: path => [{ hreflang: 'en', href: path }, { hreflang: 'de', href: `${path}?locale=de` }, { hreflang: 'x-default', href: path }] } },
    })
    expect(xml).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">')
    const pricing = xml.slice(xml.indexOf('<loc>https://example.com/pricing</loc>'))
    expect(pricing.slice(0, pricing.indexOf('</url>'))).toContain([
      '<xhtml:link rel="alternate" hreflang="en" href="https://example.com/pricing"/>',
      '    <xhtml:link rel="alternate" hreflang="de" href="https://example.com/pricing?locale=de"/>',
      '    <xhtml:link rel="alternate" hreflang="x-default" href="https://example.com/pricing"/>',
    ].join('\n'))
    // Still one <url> per page: the German address is an alternate, not an entry.
    expect(sitemapLocs(xml).filter(loc => loc.includes('locale=de'))).toEqual([])
  })

  it('declares no xhtml namespace without alternates', async () => {
    expect(await buildSitemapXml({ root, origin: 'https://example.com' })).not.toContain('xhtml')
  })

  it('robots.txt disallows the API and the app\'s paths, and names the sitemap', () => {
    const txt = buildRobotsTxt({
      origin: 'https://example.com',
      seo: { robots: { disallow: ['/checkout/', '/thanks'], rules: [{ userAgent: 'GPTBot', disallow: ['/'] }] } },
    })
    expect(txt).toContain('User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /checkout/\nDisallow: /thanks')
    expect(txt).toContain('User-agent: GPTBot\nDisallow: /')
    expect(txt).toContain('Sitemap: https://example.com/sitemap.xml')
  })

  it('robots.txt names no sitemap when the sitemap is off', () => {
    expect(buildRobotsTxt({ origin: 'https://example.com', seo: { sitemap: false } })).not.toContain('Sitemap:')
  })
})

describe('resolveSeoOrigin', () => {
  it('prefers seo.origin, then APP_URL, then the request', () => {
    const request = new Request('http://localhost:3000/sitemap.xml')
    expect(resolveSeoOrigin({ seo: { origin: 'https://a.com' }, appUrl: 'b.com', request })).toBe('https://a.com')
    expect(resolveSeoOrigin({ appUrl: 'b.com', request })).toBe('https://b.com')
    expect(resolveSeoOrigin({ appUrl: 'localhost', request })).toBe('http://localhost:3000')
  })

  it('never bakes in an undecrypted APP_URL', () => {
    const request = new Request('http://127.0.0.1:3000/', { headers: { 'x-forwarded-host': 'site.com', 'x-forwarded-proto': 'https' } })
    expect(resolveSeoOrigin({ appUrl: 'encrypted:tLq7abc==', request })).toBe('https://site.com')
  })
})

describe('createSiteSeoHandler', () => {
  it('answers only /sitemap.xml and /robots.txt, for GET and HEAD', async () => {
    const handle = createSiteSeoHandler({ root, appUrl: 'example.com' })
    expect(await handle(new Request('http://x/pricing'))).toBeNull()
    expect(await handle(new Request('http://x/sitemap.xml', { method: 'POST' }))).toBeNull()

    const sitemap = await handle(new Request('http://x/sitemap.xml'))
    expect(sitemap!.headers.get('content-type')).toContain('application/xml')
    expect(await sitemap!.text()).toContain('https://example.com/pricing')

    const head = await handle(new Request('http://x/robots.txt', { method: 'HEAD' }))
    expect(head!.status).toBe(200)
    expect(await head!.text()).toBe('')
  })

  it('steps aside for a hand-written file unless told to replace it', async () => {
    write('public/robots.txt', 'User-agent: *\nDisallow:\n')
    try {
      expect(await createSiteSeoHandler({ root })(new Request('http://x/robots.txt'))).toBeNull()
      const replaced = await createSiteSeoHandler({ root, seo: { handwritten: 'replace' } })(new Request('http://x/robots.txt'))
      expect(await replaced!.text()).toContain('Generated by Stacks')
    }
    finally {
      rmSync(join(root, 'public'), { recursive: true, force: true })
    }
  })

  it('serves nothing for a file the app turned off', async () => {
    const handle = createSiteSeoHandler({ root, seo: { sitemap: false, robots: false } })
    expect(await handle(new Request('http://x/sitemap.xml'))).toBeNull()
    expect(await handle(new Request('http://x/robots.txt'))).toBeNull()
  })

  it('lists a new page on the next request when not caching', async () => {
    const handle = createSiteSeoHandler({ root, appUrl: 'example.com', cacheTtlMs: 0 })
    expect(await (await handle(new Request('http://x/sitemap.xml')))!.text()).not.toContain('/changelog')
    write('resources/views/changelog.stx')
    try {
      expect(await (await handle(new Request('http://x/sitemap.xml')))!.text()).toContain('https://example.com/changelog')
    }
    finally {
      rmSync(join(root, 'resources/views/changelog.stx'))
    }
  })
})

describe('describeSeoAtBoot', () => {
  it('names the pages a hand-written sitemap is missing', async () => {
    write('public/sitemap.xml', '<urlset><url><loc>https://example.com/</loc></url><url><loc>https://example.com/docs/</loc></url></urlset>')
    write('public/robots.txt', 'User-agent: *\nAllow: /\n')
    try {
      const notes = await describeSeoAtBoot({ root })
      expect(notes[0]).toContain('does not list')
      expect(notes[0]).toContain('/pricing')
      expect(notes[0]).not.toContain('/docs,')
      expect(notes[1]).toContain('names no Sitemap')
      expect(await describeSeoAtBoot({ root, seo: { handwritten: 'replace' } })).toEqual([])
    }
    finally {
      rmSync(join(root, 'public'), { recursive: true, force: true })
    }
  })

  it('compares paths, not origins or trailing slashes', () => {
    const xml = '<urlset><url><loc>https://other.com/a/</loc></url><url><loc>/b</loc></url></urlset>'
    expect(pathsMissingFromSitemap(xml, [{ loc: '/a' }, { loc: '/b' }, { loc: '/c' }])).toEqual(['/c'])
  })
})
