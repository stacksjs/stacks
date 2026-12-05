import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { buildCommentTree, onBeforeComment } from '../src/commentables/store'
import { getDb } from '../src/database'
import { escapeXml, generateAtomFeed, generateRssFeed, generateXmlSitemap } from '../src/feeds'
import { signPreviewToken, verifyPreviewToken } from '../src/public/preview'
import { createRedirect, recordSlugChangeRedirects, resolveRedirect, resolveRedirectDetailed } from '../src/redirects'
import { refreshDatabase } from '../src/tests/setup'

const SECRET = 'cms-deep-edge-preview-secret-32bytes!'
const SITE_ID = 1

beforeAll(async () => {
  const db = await getDb()
  const cols = await db.unsafe('PRAGMA table_info(redirects)').execute() as Array<{ name: string }>
  const names = new Set(cols.map(c => c.name))
  if (!names.has('hits'))
    await db.unsafe('ALTER TABLE redirects ADD COLUMN hits INTEGER NOT NULL DEFAULT 0').execute()
  if (!names.has('last_hit_at'))
    await db.unsafe('ALTER TABLE redirects ADD COLUMN last_hit_at TIMESTAMP').execute()
})

beforeEach(async () => {
  await refreshDatabase()
  onBeforeComment(null)
})

afterEach(() => {
  onBeforeComment(null)
})

describe('@stacksjs/cms deep edge cases — feeds & XML escaping', () => {
  test('escapeXml escapes all XML special characters, CDATA terminators, control chars, and preserves unicode', () => {
    expect(escapeXml('A & B <tag attr="x">\'y\'</tag>')).toBe(
      'A &amp; B &lt;tag attr=&quot;x&quot;&gt;&apos;y&apos;&lt;/tag&gt;',
    )
    // CDATA terminator `]]>` cannot break out because `>` is escaped
    expect(escapeXml('text ]]> <script>alert(1)</script>')).toBe(
      'text ]]&gt; &lt;script&gt;alert(1)&lt;/script&gt;',
    )
    // Strips illegal XML 1.0 control chars but preserves tab (\t), LF (\n), CR (\r)
    expect(escapeXml('a\x00\x07\x08\x0B\x0C\x1F\x7Fb\tc\nd\re')).toBe('ab\tc\nd\re')
    // Preserves international unicode & emoji
    expect(escapeXml('日本語 & résumé 🚀')).toBe('日本語 &amp; résumé 🚀')
  })

  test('generateRssFeed handles empty feeds, XML escaping, CDATA sequences, non-permalink guids, and invalid dates', () => {
    const empty = generateRssFeed({
      title: 'Empty & <Blog>',
      link: 'https://example.com/?a=1&b=2',
      description: 'Desc ]]> here',
      lastBuildDate: '2026-06-01T00:00:00Z',
      ttl: -5, // ignored
      items: [],
    })
    expect(empty).toContain('<title>Empty &amp; &lt;Blog&gt;</title>')
    expect(empty).toContain('<link>https://example.com/?a=1&amp;b=2</link>')
    expect(empty).toContain('<description>Desc ]]&gt; here</description>')
    expect(empty).not.toContain('<ttl>')
    expect(empty).not.toContain('<item>')

    const populated = generateRssFeed({
      title: 'Feed',
      link: 'https://example.com',
      description: 'News',
      feedUrl: 'https://example.com/rss.xml?v=1&lang=en',
      ttl: 60.9,
      items: [
        {
          title: 'Post with ]]> & "quotes"',
          link: 'https://example.com/p/1?x=1&y=2',
          guid: 'urn:uuid:1234',
          content: '<p>HTML content &amp; 日本語</p>',
          pubDate: 'not-a-date',
          categories: ['Tech & Science', '', 'News'],
          enclosure: { url: 'https://cdn.example.com/a.mp3?k=1&t=2', length: -10, type: 'audio/mpeg' },
        },
      ],
    })
    expect(populated).toContain('<ttl>60</ttl>')
    expect(populated).toContain('<guid isPermaLink="false">urn:uuid:1234</guid>')
    expect(populated).toContain('length="0"')
    expect(populated).toContain('<category>Tech &amp; Science</category>')
    expect(populated).not.toContain('<category></category>')
    expect(populated).not.toContain('<pubDate>')
  })

  test('generateAtomFeed and generateXmlSitemap handle empty items, priority clamping, and SQL/epoch timestamps', () => {
    const emptyAtom = generateAtomFeed({
      title: 'Atom <Feed>',
      link: 'https://example.com',
      updated: '2026-06-01 12:30:00',
      items: [],
    })
    expect(emptyAtom).toContain('<title>Atom &lt;Feed&gt;</title>')
    expect(emptyAtom).toContain('<updated>2026-06-01T12:30:00.000Z</updated>')
    expect(emptyAtom).not.toContain('<entry>')

    const atom = generateAtomFeed({
      title: 'Blog',
      link: 'https://example.com',
      items: [
        {
          title: 'Older',
          link: 'https://example.com/1',
          pubDate: 1_700_000_000, // unix seconds
          content: '<b>]]></b>',
        },
        {
          title: 'Newer',
          link: 'https://example.com/2',
          updatedAt: '2026-07-01T00:00:00Z',
        },
      ],
    })
    // Feed updated picks latest item date
    expect(atom).toContain('<updated>2026-07-01T00:00:00.000Z</updated>')
    expect(atom).toContain('<content type="html">&lt;b&gt;]]&gt;&lt;/b&gt;</content>')

    const sitemap = generateXmlSitemap([
      { loc: '' }, // skipped
      { loc: 'https://example.com/?a=1&b=2', priority: 5.5, changefreq: 'daily' },
      { loc: 'https://example.com/low', priority: -0.5, lastmod: '2026-06-01 08:00:00' },
    ])
    expect(sitemap).toContain('<loc>https://example.com/?a=1&amp;b=2</loc>')
    expect(sitemap).toContain('<priority>1.0</priority>')
    expect(sitemap).toContain('<priority>0.0</priority>')
    expect(sitemap).toContain('<lastmod>2026-06-01T08:00:00.000Z</lastmod>')
  })
})

describe('@stacksjs/cms deep edge cases — preview tokens', () => {
  test('signPreviewToken & verifyPreviewToken enforce validation, expiry boundaries, and tamper resistance', () => {
    expect(() => signPreviewToken({ entityType: 'page', id: 1 }, '')).toThrow('secret is required')
    expect(() => signPreviewToken({ entityType: 'widget' as 'page', id: 1 }, SECRET)).toThrow('Invalid preview entityType')
    expect(() => signPreviewToken({ entityType: 'post', id: 0 }, SECRET)).toThrow(RangeError)
    expect(() => signPreviewToken({ entityType: 'post', id: -3 }, SECRET)).toThrow(RangeError)
    expect(() => signPreviewToken({ entityType: 'post', id: 1.5 }, SECRET)).toThrow(RangeError)
    expect(() => signPreviewToken({ entityType: 'post', id: 1, expiresAt: Number.NaN }, SECRET)).toThrow(RangeError)

    const exp = 1_800_000_000_000
    const token = signPreviewToken({ entityType: 'post', id: 77, slug: 'draft-post', siteId: 3, expiresAt: exp }, SECRET)

    // Valid at exact expiry ms
    const exact = verifyPreviewToken(token, SECRET, exp)
    expect(exact.valid).toBe(true)
    if (exact.valid) {
      expect(exact.payload.entityType).toBe('post')
      expect(exact.payload.id).toBe(77)
      expect(exact.payload.slug).toBe('draft-post')
      expect(exact.payload.siteId).toBe(3)
    }

    // Expired 1ms after exp
    expect(verifyPreviewToken(token, SECRET, exp + 1)).toEqual({ valid: false, reason: 'expired' })

    // Tampered payload, tampered signature, wrong secret, malformed shapes
    const [enc, sig] = token.split('.')
    const tamperedEnc = Buffer.from(JSON.stringify({ entityType: 'post', id: 78, iat: 1, exp }), 'utf8').toString('base64url')
    expect(verifyPreviewToken(`${tamperedEnc}.${sig}`, SECRET, exp)).toEqual({ valid: false, reason: 'invalid-signature' })
    expect(verifyPreviewToken(`${enc}.${sig!.slice(0, -1)}X`, SECRET, exp)).toEqual({ valid: false, reason: 'invalid-signature' })
    expect(verifyPreviewToken(token, 'different-secret', exp)).toEqual({ valid: false, reason: 'invalid-signature' })
    expect(verifyPreviewToken('', SECRET, exp)).toEqual({ valid: false, reason: 'malformed' })
    expect(verifyPreviewToken('no-dot-token', SECRET, exp)).toEqual({ valid: false, reason: 'malformed' })
    expect(verifyPreviewToken('a.b.c', SECRET, exp)).toEqual({ valid: false, reason: 'malformed' })
    expect(verifyPreviewToken('.sig', SECRET, exp)).toEqual({ valid: false, reason: 'malformed' })
    expect(verifyPreviewToken('enc.', SECRET, exp)).toEqual({ valid: false, reason: 'malformed' })
  })
})

describe('@stacksjs/cms deep edge cases — buildCommentTree', () => {
  test('handles empty input, deep nesting (50 levels), out-of-order input, orphans, self-cycles, and multi-node cycles', () => {
    expect(buildCommentTree([])).toEqual([])

    // Deep nesting 50 levels in reverse order (leaves before parents)
    const deep = Array.from({ length: 50 }, (_, idx) => ({
      id: idx + 1,
      parent_id: idx === 0 ? null : idx,
    })).reverse()
    const deepRoots = buildCommentTree(deep)
    expect(deepRoots).toHaveLength(1)
    let cursor = deepRoots[0]!
    let depth = 1
    while (cursor.replies.length > 0) {
      expect(cursor.replies).toHaveLength(1)
      cursor = cursor.replies[0]!
      depth++
    }
    expect(depth).toBe(50)
    expect(cursor.id).toBe(50)

    // Orphaned replies (parent does not exist in list) promote to roots while keeping their own children
    const orphanTree = buildCommentTree([
      { id: 10, parent_id: 999 },
      { id: 11, parent_id: 10 },
      { id: 12, parentId: 11 }, // camelCase alias
    ])
    expect(orphanTree).toHaveLength(1)
    expect(orphanTree[0]!.id).toBe(10)
    expect(orphanTree[0]!.replies[0]!.id).toBe(11)
    expect(orphanTree[0]!.replies[0]!.replies[0]!.id).toBe(12)

    // Self-referential comment (id === parent_id) becomes root without hanging
    const selfCycle = buildCommentTree([{ id: 1, parent_id: 1 }])
    expect(selfCycle).toHaveLength(1)
    expect(selfCycle[0]!.id).toBe(1)
    expect(selfCycle[0]!.replies).toEqual([])

    // 2-node and 3-node circular parent_id + attached tail do not infinite-loop and preserve all nodes
    const circular = buildCommentTree([
      { id: 1, parent_id: 3 },
      { id: 2, parent_id: 1 },
      { id: 3, parent_id: 2 },
      { id: 4, parent_id: 1 },
    ])
    const collectIds = (nodes: typeof circular): number[] =>
      nodes.flatMap(n => [n.id, ...collectIds(n.replies)])
    expect(collectIds(circular).sort((a, b) => a - b)).toEqual([1, 2, 3, 4])
  })
})

describe('@stacksjs/cms deep edge cases — wildcard redirects & query preservation', () => {
  test('resolves exact vs wildcard specificity, $1 substitution, external URLs, 410 Gone, and preserves query strings', async () => {
    await expect(createRedirect(SITE_ID, { fromPath: '/bad', toPath: '/x', statusCode: 200 as 301 }))
      .rejects.toThrow('Invalid redirect status code')
    await expect(createRedirect(SITE_ID, { fromPath: '/empty-to', statusCode: 301 }))
      .rejects.toThrow('toPath is required')

    await createRedirect(SITE_ID, { fromPath: '/old', toPath: '/new', statusCode: 301 })
    await createRedirect(SITE_ID, { fromPath: '/with-q', toPath: '/dest?tab=info', statusCode: 302 })
    await createRedirect(SITE_ID, { fromPath: '/gone', statusCode: 410 })
    await createRedirect(SITE_ID, { fromPath: '/blog/*', toPath: '/articles/*', statusCode: 301 })
    await createRedirect(SITE_ID, { fromPath: '/blog/tech/*', toPath: '/engineering/$1', statusCode: 308 })
    await createRedirect(SITE_ID, { fromPath: '/blog/pinned', toPath: '/featured', statusCode: 302 })
    await createRedirect(SITE_ID, { fromPath: '/ext/*', toPath: 'https://docs.example.com/*', statusCode: 307 })
    await createRedirect(SITE_ID, { fromPath: '*', toPath: '/fallback/*', statusCode: 302 })

    // Exact wins over wildcards and preserves query string
    expect(await resolveRedirect(SITE_ID, '/old?utm_source=email&ref=1')).toEqual({
      toPath: '/new?utm_source=email&ref=1',
      statusCode: 301,
    })

    // Existing query string on destination joins incoming query with '&' instead of double '?'
    expect(await resolveRedirect(SITE_ID, '/with-q?utm=campaign')).toEqual({
      toPath: '/dest?tab=info&utm=campaign',
      statusCode: 302,
    })

    // 410 Gone returns empty toPath even when query string is present
    expect(await resolveRedirect(SITE_ID, '/gone?x=1')).toEqual({
      toPath: '',
      statusCode: 410,
    })

    // Exact match beats wildcard; longer wildcard beats shorter wildcard; wildcard matches base path with query
    expect(await resolveRedirect(SITE_ID, '/blog/pinned?v=2')).toEqual({
      toPath: '/featured?v=2',
      statusCode: 302,
    })
    expect(await resolveRedirect(SITE_ID, '/blog/tech/bun?page=3')).toEqual({
      toPath: '/engineering/bun?page=3',
      statusCode: 308,
    })
    expect(await resolveRedirect(SITE_ID, '/blog/hello?ref=rss')).toEqual({
      toPath: '/articles/hello?ref=rss',
      statusCode: 301,
    })
    expect(await resolveRedirect(SITE_ID, '/blog?page=2')).toEqual({
      toPath: '/articles?page=2',
      statusCode: 301,
    })

    // External URL wildcard preserves scheme and appends query cleanly
    expect(await resolveRedirect(SITE_ID, '/ext/getting-started?lang=en')).toEqual({
      toPath: 'https://docs.example.com/getting-started?lang=en',
      statusCode: 307,
    })

    // Catch-all '*' has lowest specificity (0)
    const fallback = await resolveRedirectDetailed(SITE_ID, '/unmatched/path?q=1', { trackHit: true })
    expect(fallback).toMatchObject({
      fromPath: '*',
      toPath: '/fallback/unmatched/path?q=1',
      statusCode: 302,
      matchedWildcard: true,
      hits: 1,
    })

    // Slug chain collapsing: /a -> /b, then /b -> /c collapses /a -> /c; moving /c -> /a removes self-loop
    await recordSlugChangeRedirects(SITE_ID, [{ fromPath: '/a', toPath: '/b' }])
    await recordSlugChangeRedirects(SITE_ID, [{ fromPath: '/b', toPath: '/c' }])
    expect(await resolveRedirect(SITE_ID, '/a')).toEqual({ toPath: '/c', statusCode: 301 })
    await recordSlugChangeRedirects(SITE_ID, [{ fromPath: '/c', toPath: '/a' }])
    expect(await resolveRedirect(SITE_ID, '/c')).toEqual({ toPath: '/a', statusCode: 301 })
    // Old /a -> /c was deleted so /a falls through to '*' instead of looping
    expect((await resolveRedirectDetailed(SITE_ID, '/a'))?.fromPath).toBe('*')
  })
})
