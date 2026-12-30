import { beforeEach, describe, expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { imageSize, publicImageResolver } from '../src/article'
import { getDb } from '../src/database'
import { generateAtomFeed, generateRssFeed } from '../src/feeds'
import { renderSafeMarkdown, safeUrl } from '../src/markdown'
import { fetchMenuTree } from '../src/menus'
import { createPageDocument, PageDocumentError, updatePageDocument } from '../src/pages/document'
import { isStaticAssetPath } from '../src/public/fallback'
import { normalizePath } from '../src/public/resolve'
import { sanitizeRichText } from '../src/public/sanitize'
import { createRedirect, resolveRedirect } from '../src/redirects'
import { refreshDatabase } from '../src/tests/setup'

const SITE_ID = 1

describe('@stacksjs/cms hardening — markdown, safeUrl & rich-text sanitization', () => {
  test('safeUrl and renderSafeMarkdown block XSS schemes, HTML5 named-entity colon bypasses, and raw HTML', () => {
    expect(safeUrl('https://example.com/a?x=1', 'link')).toBe('https://example.com/a?x=1')
    expect(safeUrl('mailto:hi@example.com', 'link')).toBe('mailto:hi@example.com')
    expect(safeUrl('mailto:hi@example.com', 'image')).toBeNull()
    expect(safeUrl('/relative/path', 'image')).toBe('/relative/path')
    expect(safeUrl('#section-1', 'link')).toBe('#section-1')

    for (const bad of [
      '',
      '   ',
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      'vbscript:msgbox(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      '//evil.example/phish',
      '///evil.example/phish',
      ' //evil.example/phish',
      '/\\evil.example/phish',
      'https://example.com\\evil',
      'https://example.com/\u0000x',
      'https://example.com/has space',
    ]) {
      expect(safeUrl(bad, 'link')).toBeNull()
    }

    const md = [
      '# Heading One',
      '',
      '[entity-colon](javascript&colon;alert(1))',
      '[hex-entity](&#x6a;avascript:alert(1))',
      '![bad-img](data:image/svg+xml;base64,PHN2Zz4=)',
      '<script>alert("xss")</script>',
      '',
      '```yaml',
      '---',
      'title: inside code fence',
      '---',
      '```',
      '',
      '# Heading One',
    ].join('\n')

    const html = renderSafeMarkdown(md)
    expect(html).not.toContain('javascript')
    expect(html).not.toContain('data:image/svg')
    expect(html).not.toContain('<script>')
    expect(html).toContain('title: inside code fence')
    expect(html).toContain('<h1 id="heading-one">Heading One</h1>')
    expect(html).toContain('<h1 id="heading-one-1">Heading One</h1>')
  })

  test('sanitizeRichText strips dangerous elements, nested reconstructions, HTML5 entity XSS, and enforces safe target="_blank"', () => {
    expect(sanitizeRichText('<p>Hello <script>alert(1)</script><svg><onload=alert(1)></svg>World</p>'))
      .toBe('<p>Hello World</p>')

    // Nested tag reconstruction attack
    expect(sanitizeRichText('<scr<script>ipt>alert(1)</scr</script>ipt>')).not.toContain('<script')

    // HTML5 named-entity colon/tab/newline XSS in href/src
    const colonLink = sanitizeRichText('<a href="javascript&colon;alert(1)">Click</a>')
    expect(colonLink).not.toContain('href=')
    expect(colonLink).toContain('<a>Click</a>')

    const tabLink = sanitizeRichText('<a href="java&tab;script&colon;alert(1)">Click</a>')
    expect(tabLink).not.toContain('href=')

    // Protocol-relative URLs (raw and HTML5 entity-obfuscated) are stripped from links and images
    for (const raw of [
      '<a href="//evil.example/phish">Click</a>',
      '<a href="///evil.example/phish">Click</a>',
      '<a href=" //evil.example/phish">Click</a>',
      '<a href="&sol;&sol;evil.example/phish">Click</a>',
      '<a href="&#x2f;&#x2f;evil.example/phish">Click</a>',
      '<a href="/\\evil.example/phish">Click</a>',
      '<a href="&sol;&bsol;evil.example/phish">Click</a>',
    ]) {
      const sanitized = sanitizeRichText(raw)
      expect(sanitized).not.toContain('href=')
      expect(sanitized).toBe('<a>Click</a>')
    }
    expect(sanitizeRichText('<img src="//evil.example/tracker.png" alt="x" />')).toBe('<img alt="x" />')
    expect(sanitizeRichText('<a href="/docs">Docs</a>')).toBe('<a href="/docs">Docs</a>')

    // target="_blank" automatically enforces rel="noopener noreferrer" and strips `opener`
    const blank = sanitizeRichText('<a href="https://example.com" target="_blank" rel="opener external">Link</a>')
    expect(blank).toContain('target="_blank"')
    expect(blank).toContain('rel="external noopener noreferrer"')
    expect(blank).not.toMatch(/\bopener\b/)

    // Inline event handlers, style, srcdoc, iframe removed
    const dirty = sanitizeRichText('<div onclick="evil()" style="background:url(javascript:1)" aria-label="Card"><iframe srcdoc="<script>1</script>"></iframe>Safe</div>')
    expect(dirty).toBe('<div aria-label="Card">Safe</div>')
  })
})

describe('@stacksjs/cms hardening — feeds, imageSize, fallback & paths', () => {
  test('RSS and Atom feeds parse offset-bearing SQL timestamps and guard NaN/Infinity enclosure lengths', () => {
    const rss = generateRssFeed({
      title: 'Blog',
      link: 'https://example.com',
      description: 'Posts',
      lastBuildDate: '2026-06-01 12:30:00+02:00',
      items: [
        {
          title: 'Episode 1',
          link: 'https://example.com/ep1',
          pubDate: '2026-06-01 12:30:00+02:00',
          enclosure: { url: 'https://cdn.example.com/ep1.mp3', length: Number.NaN, type: 'audio/mpeg' },
        },
        {
          title: 'Episode 2',
          link: 'https://example.com/ep2',
          pubDate: '2026-06-02 08:00:00Z',
          enclosure: { url: 'https://cdn.example.com/ep2.mp3', length: Number.POSITIVE_INFINITY, type: 'audio/mpeg' },
        },
      ],
    })
    expect(rss).toContain('<pubDate>Mon, 01 Jun 2026 10:30:00 GMT</pubDate>')
    expect(rss).toContain('<pubDate>Tue, 02 Jun 2026 08:00:00 GMT</pubDate>')
    expect(rss).not.toContain('length="NaN"')
    expect(rss).not.toContain('length="Infinity"')
    expect(rss).toContain('length="0"')

    const atom = generateAtomFeed({
      title: 'Atom',
      link: 'https://example.com',
      updated: '2026-06-01 12:30:00+02:00',
      items: [],
    })
    expect(atom).toContain('<updated>2026-06-01T10:30:00.000Z</updated>')
  })

  test('imageSize parses PNG/GIF/JPEG (with 0xFF padding), rejects malformed length<2 JPEGs, and publicImageResolver blocks traversal/directories', () => {
    // Minimal PNG IHDR (width=320, height=240)
    const png = new Uint8Array(24)
    png.set([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A], 0)
    new DataView(png.buffer).setUint32(16, 320)
    new DataView(png.buffer).setUint32(20, 240)
    expect(imageSize(png)).toEqual({ width: 320, height: 240 })

    // Minimal JPEG with 0xFF padding bytes before SOF0 (width=640, height=480)
    const jpegPadded = new Uint8Array([
      0xFF, 0xD8, // SOI
      0xFF, 0xFF, 0xFF, 0xC0, // padding 0xFF + SOF0
      0x00, 0x0B, // length = 11
      0x08, // precision
      0x01, 0xE0, // height = 480
      0x02, 0x80, // width = 640
    ])
    expect(imageSize(jpegPadded)).toEqual({ width: 640, height: 480 })

    // Malformed JPEG with length=0 must terminate cleanly and return null
    const badJpeg = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
    expect(imageSize(badJpeg)).toBeNull()
    expect(imageSize(new Uint8Array([]))).toBeNull()

    // publicImageResolver blocks remote URLs, protocol-relative URLs, path traversal, and directories
    const resolver = publicImageResolver(tmpdir())
    expect(resolver('https://example.com/a.png')).toBeNull()
    expect(resolver('//evil.com/a.png')).toBeNull()
    expect(resolver('/../../etc/passwd')).toBeNull()
    expect(resolver('/')).toBeNull()

    // Static asset and path normalization edge cases
    expect(isStaticAssetPath('/assets/app.JS')).toBe(true)
    expect(isStaticAssetPath('/legacy/index.html')).toBe(false)
    expect(isStaticAssetPath('/docs/v1.2')).toBe(false)
    expect(isStaticAssetPath('/.well-known')).toBe(false)
    expect(normalizePath('///about//team///')).toBe('/about/team')
    expect(normalizePath('/')).toBe('/')
  })
})

describe('@stacksjs/cms hardening — redirects, page hierarchy cycles & menu cycles', () => {
  beforeEach(async () => {
    await refreshDatabase()
  })

  test('wildcard redirects preserve $& / $$ tokens and :// in captured external suffixes', async () => {
    await createRedirect(SITE_ID, { fromPath: '/blog/*', toPath: '/articles/*', statusCode: 301 })
    await createRedirect(SITE_ID, { fromPath: '/ext/*', toPath: 'https://docs.example.com/$1', statusCode: 302 })

    // `$&` and `$$` must NOT trigger String.replace substitution
    expect(await resolveRedirect(SITE_ID, '/blog/deal-$&-$$50')).toEqual({
      toPath: '/articles/deal-$&-$$50',
      statusCode: 301,
    })

    // Captured suffix containing `://` must not be truncated by split('://')
    expect(await resolveRedirect(SITE_ID, '/ext/ref/proto://target')).toEqual({
      toPath: 'https://docs.example.com/ref/proto:/target',
      statusCode: 302,
    })
  })

  test('updatePageDocument rejects self-parent and descendant-ancestor hierarchy cycles', async () => {
    const parent = await createPageDocument(SITE_ID, { title: 'Parent', slug: 'parent' })
    const child = await createPageDocument(SITE_ID, { title: 'Child', slug: 'child', parentId: parent.id })
    const grandchild = await createPageDocument(SITE_ID, { title: 'Grandchild', slug: 'grandchild', parentId: child.id })

    // Self-parent rejected
    await expect(updatePageDocument(SITE_ID, parent.id, { title: 'Parent', parentId: parent.id }))
      .rejects.toThrow(PageDocumentError)

    // Ancestor cycle (parent -> grandchild -> child -> parent) rejected
    await expect(updatePageDocument(SITE_ID, parent.id, { title: 'Parent', parentId: grandchild.id }))
      .rejects.toThrow('cannot be its own ancestor')
  })

  test('fetchMenuTree breaks self-cycles and multi-node cycles without losing items or creating circular graphs', async () => {
    const db = await getDb()
    await db.insertInto('menus').values({
      site_id: SITE_ID,
      name: 'Main',
      handle: 'main-cyclic',
    } as never).execute()
    const menu = await db
      .selectFrom('menus')
      .where('site_id', '=', SITE_ID)
      .where('handle', '=', 'main-cyclic')
      .select(['id'])
      .executeTakeFirst() as { id: number }

    // Insert self-cycle (id 100 -> 100) and 2-node cycle (id 101 <-> 102)
    await db.insertInto('menu_items').values({
      id: 100,
      menu_id: menu.id,
      label: 'Self',
      url: '/self',
      parent_id: 100,
      position: 1,
    } as never).execute()
    await db.insertInto('menu_items').values({
      id: 101,
      menu_id: menu.id,
      label: 'Node A',
      url: '/a',
      parent_id: 102,
      position: 2,
    } as never).execute()
    await db.insertInto('menu_items').values({
      id: 102,
      menu_id: menu.id,
      label: 'Node B',
      url: '/b',
      parent_id: 101,
      position: 3,
    } as never).execute()

    const tree = await fetchMenuTree(SITE_ID, 'main-cyclic')
    // Must be JSON-serializable (strictly acyclic) and preserve all 3 items
    expect(() => JSON.stringify(tree)).not.toThrow()
    const collectIds = (nodes: typeof tree): number[] =>
      nodes.flatMap(n => [n.id, ...collectIds(n.children)])
    expect(collectIds(tree).sort((a, b) => a - b)).toEqual([100, 101, 102])
  })
})
