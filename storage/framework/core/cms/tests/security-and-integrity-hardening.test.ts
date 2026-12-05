import { beforeEach, describe, expect, test } from 'bun:test'
import {
  buildCmsRssFeed,
  comments,
  createPageDocument,
  createRedirect,
  recordRedirectHit,
  registerDefaultBlocks,
  renderCmsPage,
  sanitizeRichText,
  updatePageDocument,
  validateBlocks,
} from '../src/index'
import { getDb } from '../src/database'

async function setupTables() {
  const db = await getDb()
  try { await db.unsafe(`PRAGMA foreign_keys = OFF`).execute() } catch {}
  await db.unsafe(`DROP TABLE IF EXISTS page_revisions`).execute()
  await db.unsafe(`DROP TABLE IF EXISTS pages`).execute()
  await db.unsafe(`DROP TABLE IF EXISTS redirects`).execute()
  await db.unsafe(`DROP TABLE IF EXISTS posts`).execute()
  await db.unsafe(`DROP TABLE IF EXISTS commentables`).execute()

  await db.unsafe(`CREATE TABLE pages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    site_id INTEGER NOT NULL,
    author_id INTEGER,
    parent_id INTEGER,
    title TEXT NOT NULL,
    slug TEXT,
    path TEXT,
    template TEXT,
    blocks TEXT,
    meta_description TEXT,
    status TEXT DEFAULT 'draft',
    scheduled_at TEXT,
    published_at TEXT,
    views INTEGER DEFAULT 0,
    conversions INTEGER DEFAULT 0,
    created_at TEXT,
    updated_at TEXT
  )`)
  await db.unsafe(`CREATE TABLE page_revisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    page_id INTEGER NOT NULL,
    author_id INTEGER,
    revision INTEGER NOT NULL,
    title TEXT NOT NULL,
    blocks TEXT,
    meta_description TEXT,
    note TEXT,
    created_at TEXT,
    updated_at TEXT
  )`)
  await db.unsafe(`CREATE TABLE redirects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    site_id INTEGER NOT NULL,
    from_path TEXT NOT NULL,
    to_path TEXT NOT NULL,
    status_code INTEGER DEFAULT 301,
    source TEXT DEFAULT 'manual',
    hits INTEGER DEFAULT 0,
    last_hit_at TEXT,
    created_at TEXT,
    updated_at TEXT
  )`)
  await db.unsafe(`CREATE TABLE posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    site_id INTEGER,
    title TEXT NOT NULL,
    slug TEXT,
    content TEXT,
    excerpt TEXT,
    status TEXT DEFAULT 'draft',
    published_at TEXT,
    created_at TEXT,
    updated_at TEXT
  )`)
  await db.unsafe(`CREATE TABLE commentables (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT DEFAULT 'pending',
    user_id INTEGER,
    commentables_id INTEGER NOT NULL,
    commentables_type TEXT NOT NULL,
    parent_id INTEGER,
    is_active INTEGER DEFAULT 1,
    approved_at TEXT,
    rejected_at TEXT,
    created_at TEXT,
    updated_at TEXT
  )`)
}

describe('CMS security & integrity hardening', () => {
  beforeEach(async () => {
    registerDefaultBlocks()
    await setupTables()
  })

  test('sanitizeRichText escapes {{ / {!! STX delimiters and strips HTML5 bogus and unclosed comments', () => {
    const dirty = '<p>Hello {{ site.settings.secret }} {!! raw !!}<!-- normal --><!-- bogus --!><!--><!---><!-- unclosed <script>alert(1)</script></p>'
    const clean = sanitizeRichText(dirty)

    expect(clean).not.toContain('{{')
    expect(clean).not.toContain('{!!')
    expect(clean).toContain('&#123;&#123; site.settings.secret }}')
    expect(clean).not.toContain('<!--')
    expect(clean).not.toContain('alert(1)')

    // Split delimiter reconstruction via comment must also be neutralized on fixed-point pass
    const reconstructed = sanitizeRichText('<p>{<!-- -->{ site.settings.secret }}</p>')
    expect(reconstructed).not.toContain('{{')
    expect(reconstructed).toContain('&#123;&#123;')
  })

  test('renderCmsPage injects block content after page shell render so SSTI never evaluates', async () => {
    const res = await renderCmsPage(
      { id: 1, name: 'Acme', subdomain: 'acme', settings: { secret: 'TOP_SECRET_VALUE' } },
      {
        id: 10,
        siteId: 1,
        title: 'Home',
        path: '/',
        template: 'default',
        metaDescription: 'Welcome',
        publishedAt: null,
        blocks: [
          {
            id: 'b1',
            type: 'rich-text',
            props: { html: '<p>Probe: {{ site.settings.secret }}</p>' },
          },
        ],
      },
    )
    const html = await res.text()
    expect(html).not.toContain('TOP_SECRET_VALUE')
    expect(html).toContain('&#123;&#123; site.settings.secret }}')
  })

  test('embed.src requires explicit https:// and url() rejects protocol-relative // URLs', async () => {
    const protoRelHero = await validateBlocks([
      { id: '1', type: 'hero', props: { heading: 'Hi', ctaHref: '//evil.example.com/phish' } },
    ])
    expect(protoRelHero.ok).toBe(false)

    const relativeEmbed = await validateBlocks([
      { id: '2', type: 'embed', props: { src: '/admin/internal', title: 'Internal' } },
    ])
    expect(relativeEmbed.ok).toBe(false)

    const httpEmbed = await validateBlocks([
      { id: '3', type: 'embed', props: { src: 'http://example.com/video', title: 'HTTP' } },
    ])
    expect(httpEmbed.ok).toBe(false)

    const protoRelEmbed = await validateBlocks([
      { id: '4', type: 'embed', props: { src: '//evil.example.com/embed', title: 'ProtoRel' } },
    ])
    expect(protoRelEmbed.ok).toBe(false)

    const httpsEmbed = await validateBlocks([
      { id: '5', type: 'embed', props: { src: 'https://www.youtube.com/embed/abc123', title: 'Video' } },
    ])
    expect(httpsEmbed.ok).toBe(true)
  })

  test('feeds filter published_at <= now before limit and fail closed on missing site_id column', async () => {
    const db = await getDb()
    const past = new Date(Date.now() - 86_400_000).toISOString()
    const future = new Date(Date.now() + 86_400_000 * 30).toISOString()

    // Insert 3 future posts (newer published_at) and 2 live posts
    for (let i = 1; i <= 3; i++) {
      await db.insertInto('posts').values({
        site_id: 1,
        title: `Future ${i}`,
        slug: `future-${i}`,
        content: 'soon',
        status: 'published',
        published_at: future,
      }).execute()
    }
    await db.insertInto('posts').values({
      site_id: 1,
      title: 'Live Site 1',
      slug: 'live-1',
      content: 'now',
      status: 'published',
      published_at: past,
    }).execute()
    await db.insertInto('posts').values({
      site_id: 2,
      title: 'Other Tenant Secret Post',
      slug: 'tenant-2',
      content: 'secret',
      status: 'published',
      published_at: past,
    }).execute()

    // With limit=2, future posts must NOT crowd out live posts
    const rss = await buildCmsRssFeed({
      siteId: 1,
      title: 'Site 1',
      link: 'https://site1.test',
      description: 'Feed',
      limit: 2,
    })
    expect(rss).toContain('Live Site 1')
    expect(rss).not.toContain('Future 1')
    expect(rss).not.toContain('Other Tenant Secret Post')

    // If `posts` lacks `site_id`, requesting `siteId: 1` MUST fail closed (empty, never leak)
    await db.unsafe(`DROP TABLE posts`)
    await db.unsafe(`CREATE TABLE posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      slug TEXT,
      content TEXT,
      status TEXT DEFAULT 'draft',
      published_at TEXT
    )`)
    try {
      await db.insertInto('posts').values({
        title: 'Tenant Leak Candidate',
        slug: 'leak',
        content: 'nope',
        status: 'published',
        published_at: past,
      }).execute()

      const failClosedRss = await buildCmsRssFeed({
        siteId: 1,
        title: 'Site 1',
        link: 'https://site1.test',
        description: 'Feed',
      })
      expect(failClosedRss).not.toContain('Tenant Leak Candidate')
    }
    finally {
      await setupTables()
    }
  })

  test('redirects reject CRLF, javascript:/data:, //, self-loops, cyclic chains, and increment hits atomically', async () => {
    await expect(createRedirect(1, { fromPath: '/a', toPath: 'javascript:alert(1)' })).rejects.toThrow()
    await expect(createRedirect(1, { fromPath: '/a', toPath: 'data:text/html,<script>' })).rejects.toThrow()
    await expect(createRedirect(1, { fromPath: '/a', toPath: '//evil.com/phish' })).rejects.toThrow()
    await expect(createRedirect(1, { fromPath: '/a', toPath: '/ok\r\nSet-Cookie: evil=1' })).rejects.toThrow()
    await expect(createRedirect(1, { fromPath: '/self', toPath: '/self/' })).rejects.toThrow(/loop/i)

    // Cyclic chain /a -> /b -> /c -> /a
    await createRedirect(1, { fromPath: '/a', toPath: '/b' })
    await createRedirect(1, { fromPath: '/b', toPath: '/c' })
    await expect(createRedirect(1, { fromPath: '/c', toPath: '/a' })).rejects.toThrow(/cycle/i)

    // Atomic SQL hits increment under concurrency
    await Promise.all(Array.from({ length: 10 }, () => recordRedirectHit({ siteId: 1, fromPath: '/a' })))
    const db = await getDb()
    const row = await db.selectFrom('redirects').where('site_id', '=', 1).where('from_path', '=', '/a').select(['hits']).executeTakeFirst() as { hits: number }
    expect(Number(row.hits)).toBe(10)
  })

  test('page document enforces unique root /, wraps updates atomically, and does not rewrite unrelated top-level pages on root move', async () => {
    const home = await createPageDocument(1, { title: 'Home', slug: '/', blocks: [] })
    expect(home.path).toBe('/')

    // Second root page on same site must fail
    await expect(createPageDocument(1, { title: 'Dup Home', slug: '/', blocks: [] })).rejects.toThrow(/root page/i)

    // Unrelated top-level page (parent_id = null)
    const about = await createPageDocument(1, { title: 'About', slug: 'about', blocks: [] })
    expect(about.path).toBe('/about')

    // Child explicitly parented to Home
    const sub = await createPageDocument(1, { title: 'Welcome', slug: 'welcome', parentId: home.id, blocks: [] })
    expect(sub.path).toBe('/welcome')

    // Move Home from `/` to `/home`
    await updatePageDocument(1, home.id, { title: 'Home', slug: 'home', blocks: [] })

    const db = await getDb()
    const aboutAfter = await db.selectFrom('pages').where('id', '=', about.id).select(['path']).executeTakeFirst() as { path: string }
    const subAfter = await db.selectFrom('pages').where('id', '=', sub.id).select(['path']).executeTakeFirst() as { path: string }

    // Unrelated `/about` MUST remain `/about`, NOT `/home/about`!
    expect(aboutAfter.path).toBe('/about')
    // True descendant of Home moves with it
    expect(subAfter.path).toBe('/home/welcome')
  })

  test('comments validate status, allowlist mutable fields on update, and verify parent_id target ownership', async () => {
    await expect(comments.createComment({
      title: 'Hi',
      body: 'Body',
      commentables_id: 1,
      commentables_type: 'post',
      status: 'bogus_status',
    })).rejects.toThrow(/Invalid comment status/)

    const parent = await comments.createComment({
      title: 'Parent',
      body: 'Parent body',
      commentables_id: 100,
      commentables_type: 'post',
      status: 'approved',
    })

    // Replying to a parent belonging to a DIFFERENT post must be rejected
    await expect(comments.createComment({
      title: 'Cross-post reply',
      body: 'Sneaky',
      commentables_id: 200,
      commentables_type: 'post',
      parentId: Number(parent.id),
    })).rejects.toThrow(/does not belong/)

    // Same target succeeds
    const reply = await comments.createComment({
      title: 'Valid reply',
      body: 'Ok',
      commentables_id: 100,
      commentables_type: 'post',
      parentId: Number(parent.id),
    })
    expect(Number(reply.parent_id)).toBe(Number(parent.id))

    // updateComment allowlists fields & validates status
    await expect(comments.updateComment(Number(reply.id), { status: 'hacked' })).rejects.toThrow(/Invalid comment status/)
    const updated = await comments.updateComment(Number(reply.id), {
      title: 'Edited',
      body: 'Edited body',
      status: 'approved',
      // Attempt mass-assignment of protected columns
      ...({ commentables_id: 999, user_id: 999 } as any),
    })
    expect(updated.title).toBe('Edited')
    expect(updated.status).toBe('approved')
    expect(Number(updated.commentables_id)).toBe(100)
  })
})
