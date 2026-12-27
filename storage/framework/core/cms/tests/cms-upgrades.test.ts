import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import {
  buildCmsAtomFeed,
  buildCmsRssFeed,
  buildCmsSitemap,
  buildCommentTree,
  cmsPageFallback,
  comments,
  createPageDocument,
  createRedirect,
  diffRevisions,
  escapeXml,
  fetchRevisions,
  generateAtomFeed,
  generateRssFeed,
  generateXmlSitemap,
  isStaticAssetPath,
  listEntityRevisions,
  listPostRevisions,
  onBeforeComment,
  posts,
  publishDueContent,
  publishDuePosts,
  recordRedirectHit,
  recordSlugChangeRedirects,
  registerDefaultBlocks,
  renderCmsPage,
  resolvePageTemplate,
  resolvePreviewPage,
  resolvePreviewPost,
  resolvePublishedPage,
  resolveRedirect,
  resolveRedirectDetailed,
  restoreEntityRevision,
  restorePostRevision,
  sanitizeTemplateName,
  signPreviewToken,
  storeEntityRevision,
  storePostRevision,
  storeRevision,
  VALID_COMMENT_STATUSES,
  verifyPreviewToken,
} from '../src/index'
import { getDb } from '../src/database'
import { refreshDatabase } from '../src/tests/setup'

const SITE = { id: 1, name: 'Test Site', subdomain: 'test', settings: {} }
const SECRET = 'test-preview-signing-secret-32bytes!'

beforeAll(async () => {
  const db = await getDb()

  // This file owns the posts, post_revisions and commentables schema it
  // asserts against. Every file in this directory shares one SQLite database
  // per process, and another (security-and-integrity-hardening) recreates
  // these tables with fewer columns - posts without scheduled_at - so
  // `IF NOT EXISTS` would keep whichever shape ran first.
  for (const table of ['posts', 'post_revisions', 'commentables'])
    await db.unsafe(`DROP TABLE IF EXISTS ${table}`).execute()

  await db.unsafe(`
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uuid VARCHAR(255),
      site_id INTEGER DEFAULT 1,
      author_id INTEGER,
      title VARCHAR(255) NOT NULL,
      slug VARCHAR(255),
      poster VARCHAR(255),
      content TEXT,
      excerpt TEXT,
      meta_description VARCHAR(320),
      views INTEGER NOT NULL DEFAULT 0,
      status VARCHAR(32) NOT NULL DEFAULT 'draft',
      is_featured BOOLEAN DEFAULT 0,
      scheduled_at TIMESTAMP,
      published_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP
    )
  `).execute()

  await db.unsafe(`
    CREATE TABLE post_revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      post_id INTEGER NOT NULL,
      author_id INTEGER,
      revision INTEGER NOT NULL,
      title VARCHAR(255) NOT NULL,
      content TEXT,
      excerpt TEXT,
      slug VARCHAR(255),
      meta_description VARCHAR(320),
      note VARCHAR(500),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP
    )
  `).execute()

  await db.unsafe(`
    CREATE TABLE commentables (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title VARCHAR(255) NOT NULL,
      body TEXT NOT NULL,
      status VARCHAR(32) NOT NULL DEFAULT 'pending',
      user_id INTEGER,
      parent_id INTEGER,
      commentables_id INTEGER NOT NULL,
      commentables_type VARCHAR(255) NOT NULL,
      is_active BOOLEAN NOT NULL DEFAULT 1,
      approved_at BIGINT,
      rejected_at BIGINT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP
    )
  `).execute()

  // Ensure redirects has hit-tracking columns for redirect hit tests.
  const redirectCols = await db.unsafe('PRAGMA table_info(redirects)').execute() as Array<{ name: string }>
  const colNames = new Set(redirectCols.map(c => c.name))
  if (!colNames.has('hits'))
    await db.unsafe('ALTER TABLE redirects ADD COLUMN hits INTEGER NOT NULL DEFAULT 0').execute()
  if (!colNames.has('last_hit_at'))
    await db.unsafe('ALTER TABLE redirects ADD COLUMN last_hit_at TIMESTAMP').execute()
})

beforeEach(async () => {
  await refreshDatabase()
  registerDefaultBlocks()
  onBeforeComment(null)
  const db = await getDb()
  await db.unsafe('DELETE FROM posts').execute()
  await db.unsafe('DELETE FROM post_revisions').execute()
  await db.unsafe('DELETE FROM commentables').execute()
})

afterEach(() => {
  onBeforeComment(null)
})

describe('CMS template resolution & rendering (public/render.ts)', () => {
  it('sanitizes template names and rejects path traversal attempts', () => {
    expect(sanitizeTemplateName('landing')).toBe('landing')
    expect(sanitizeTemplateName('marketing/hero.stx')).toBe('marketing/hero')
    expect(sanitizeTemplateName('default')).toBeNull()
    expect(sanitizeTemplateName('page')).toBeNull()
    expect(sanitizeTemplateName('')).toBeNull()
    expect(sanitizeTemplateName(null)).toBeNull()
    expect(sanitizeTemplateName('../secret')).toBeNull()
    expect(sanitizeTemplateName('a/../b')).toBeNull()
    expect(sanitizeTemplateName('..\\windows')).toBeNull()
    expect(sanitizeTemplateName('/etc/passwd')).toBeNull()
    expect(sanitizeTemplateName('bad\0name')).toBeNull()
    expect(sanitizeTemplateName('weird$name')).toBeNull()
  })

  it('resolves cms/<template>.stx when it exists and falls back to cms/page.stx', () => {
    const tempViews = mkdtempSync(join(tmpdir(), 'stacks-cms-views-'))
    try {
      const cmsDir = join(tempViews, 'cms')
      mkdirSync(cmsDir, { recursive: true })
      const defaultPath = join(cmsDir, 'page.stx')
      const landingPath = join(cmsDir, 'landing.stx')
      writeFileSync(defaultPath, '<html><body>DEFAULT: {{ content }}</body></html>')
      writeFileSync(landingPath, '<html><body>LANDING: {{ content }}</body></html>')

      expect(resolvePageTemplate('landing', [tempViews])).toBe(landingPath)
      expect(resolvePageTemplate('landing.stx', [tempViews])).toBe(landingPath)
      expect(resolvePageTemplate('nonexistent', [tempViews])).toBe(defaultPath)
      expect(resolvePageTemplate('../outside', [tempViews])).toBe(defaultPath)
      expect(resolvePageTemplate('default', [tempViews])).toBe(defaultPath)
    }
    finally {
      rmSync(tempViews, { recursive: true, force: true })
    }
  })

  it('renders a page using its custom template and sets no-store headers for previews', async () => {
    const tempProject = mkdtempSync(join(tmpdir(), 'stacks-cms-proj-'))
    const originalCwd = process.cwd()
    try {
      const cmsDir = join(tempProject, 'resources/views/cms')
      mkdirSync(cmsDir, { recursive: true })
      writeFileSync(join(cmsDir, 'landing.stx'), '<!DOCTYPE html><html><body><main data-tpl="landing">{{ page.title }}</main></body></html>')
      process.chdir(tempProject)

      const res = await renderCmsPage(SITE, {
        id: 1,
        siteId: SITE.id,
        title: 'Launch Page',
        path: '/launch',
        template: 'landing',
        metaDescription: 'Launch',
        blocks: [],
        publishedAt: null,
        isPreview: true,
      })

      const body = await res.text()
      expect(res.status).toBe(200)
      expect(body).toContain('data-tpl="landing"')
      expect(body).toContain('Launch Page')
      expect(res.headers.get('Cache-Control')).toBe('private, no-store')
      expect(res.headers.get('X-Robots-Tag')).toBe('noindex, nofollow')
    }
    finally {
      process.chdir(originalCwd)
      rmSync(tempProject, { recursive: true, force: true })
    }
  })
})

describe('CMS static asset extension guard (public/fallback.ts)', () => {
  it('skips known static asset extensions while allowing legacy .html/.php and versioned slugs', () => {
    for (const asset of [
      '/app.js',
      '/styles.css',
      '/img/logo.PNG',
      '/photo.jpg',
      '/photo.jpeg',
      '/anim.gif',
      '/hero.webp',
      '/hero.avif',
      '/icon.svg',
      '/favicon.ico',
      '/fonts/inter.woff',
      '/fonts/inter.woff2',
      '/fonts/inter.ttf',
      '/app.js.map',
      '/video.mp4',
      '/video.webm',
      '/brochure.pdf',
      '/archive.zip',
    ]) {
      expect(isStaticAssetPath(asset)).toBe(true)
    }

    for (const nonAsset of [
      '/legacy/about.html',
      '/old-blog.php',
      '/docs/v1.2',
      '/releases/2.0.1',
      '/about',
      '/',
      '/.hidden',
    ]) {
      expect(isStaticAssetPath(nonAsset)).toBe(false)
    }
  })

  it('resolves legacy .html/.php redirects and versioned slugs through cmsPageFallback', async () => {
    await createPageDocument(SITE.id, {
      title: 'Docs v1.2',
      slug: 'docs',
      status: 'published',
      blocks: [],
    })
    const db = await getDb()
    await db.updateTable('pages').set({ path: '/docs/v1.2' }).where('path', '=', '/docs').execute()

    await createRedirect(SITE.id, { fromPath: '/old-about.html', toPath: '/about', statusCode: 301 })
    await createRedirect(SITE.id, { fromPath: '/removed.php', statusCode: 410 })

    const versionedRes = await cmsPageFallback(new Request('http://test.localhost/docs/v1.2'), SITE)
    expect(versionedRes?.status).toBe(200)

    const legacyRes = await cmsPageFallback(new Request('http://test.localhost/old-about.html?ref=1'), SITE)
    expect(legacyRes?.status).toBe(301)
    expect(legacyRes?.headers.get('Location')).toBe('/about?ref=1')

    const goneRes = await cmsPageFallback(new Request('http://test.localhost/removed.php'), SITE)
    expect(goneRes?.status).toBe(410)
    expect(goneRes?.headers.get('Location')).toBeNull()
  })
})

describe('CMS comments timestamps, threading & onBeforeComment hook', () => {
  // The trait's columns are BIGINT epoch milliseconds (database/src/trait-tables.ts);
  // a date string was refused by Postgres and read as NaN elsewhere.
  it('stores approved_at and rejected_at as epoch milliseconds, one at a time', async () => {
    const created = await comments.createComment({
      title: 'Great post',
      body: 'Really enjoyed reading this.',
      commentables_id: 1,
      commentables_type: 'posts',
    })
    const id = Number(created.id)

    const approved = await comments.approveComment(id)
    expect(approved.status).toBe('approved')
    expect(Math.abs(Number(approved.approved_at) - Date.now())).toBeLessThan(60_000)
    expect(approved.rejected_at).toBeNull()

    const rejected = await comments.rejectComment(id)
    expect(rejected.status).toBe('rejected')
    expect(Math.abs(Number(rejected.rejected_at) - Date.now())).toBeLessThan(60_000)
    expect(rejected.approved_at).toBeNull()
  })

  it('updates a comment to every status it can be created with, and no other', async () => {
    const created = await comments.createComment({ title: 'Buy now', body: 'Cheap', commentables_id: 1, commentables_type: 'posts' })
    const id = Number(created.id)
    for (const status of VALID_COMMENT_STATUSES) {
      const updated = await comments.update(id, { status })
      expect(updated?.status).toBe(status)
      expect(Boolean(updated?.approved_at)).toBe(status === 'approved')
      expect(Boolean(updated?.rejected_at)).toBe(status === 'rejected' || status === 'spam')
    }
    expect(comments.update(id, { status: 'trash' })).rejects.toThrow('Invalid comment status')
  })

  it('persists threaded replies with parentId and assembles nested trees with buildCommentTree', async () => {
    const root = await comments.createComment({
      title: 'Root',
      body: 'First comment',
      commentables_id: 10,
      commentables_type: 'posts',
    })
    const reply1 = await comments.createComment({
      title: 'Reply 1',
      body: 'Replying to root',
      commentables_id: 10,
      commentables_type: 'posts',
      parentId: Number(root.id),
    })
    const nested = await comments.store({
      title: 'Nested Reply',
      body: 'Replying to reply 1',
      user_id: 1,
      commentables_id: 10,
      commentables_type: 'posts',
      parentId: Number(reply1.id),
    })

    expect(Number((reply1 as unknown as { parent_id: number }).parent_id)).toBe(Number(root.id))
    expect(Number((nested as unknown as { parent_id: number }).parent_id)).toBe(Number(reply1.id))

    // Out-of-order input + orphan + self-cycle protection
    const tree = buildCommentTree([
      { id: Number(nested.id), parent_id: Number(reply1.id), title: 'Nested' },
      { id: Number(reply1.id), parent_id: Number(root.id), title: 'Reply 1' },
      { id: Number(root.id), parent_id: null, title: 'Root' },
      { id: 999, parent_id: 888, title: 'Orphan promoted to root' },
      { id: 500, parent_id: 501, title: 'Cycle A' },
      { id: 501, parent_id: 500, title: 'Cycle B' },
    ])

    const rootNode = tree.find(n => n.id === Number(root.id))
    expect(rootNode).toBeDefined()
    expect(rootNode!.replies).toHaveLength(1)
    expect(rootNode!.replies[0]!.id).toBe(Number(reply1.id))
    expect(rootNode!.replies[0]!.replies).toHaveLength(1)
    expect(rootNode!.replies[0]!.replies[0]!.id).toBe(Number(nested.id))
    expect(tree.some(n => n.id === 999)).toBe(true)
  })

  it('invokes onBeforeComment hook to block spam or override moderation status', async () => {
    onBeforeComment((ctx) => {
      if (ctx.body.includes('buy-cheap-crypto'))
        return { allowed: false, reason: 'Spam detected' }
      if (ctx.user_id === 42)
        return { allowed: true, status: 'approved' }
      return true
    })

    await expect(comments.createComment({
      title: 'Spam',
      body: 'Click buy-cheap-crypto now!',
      commentables_id: 1,
      commentables_type: 'posts',
    })).rejects.toThrow('Spam detected')

    const trusted = await comments.createComment({
      title: 'Trusted author',
      body: 'Legitimate answer',
      commentables_id: 1,
      commentables_type: 'posts',
      user_id: 42,
    })
    expect(trusted.status).toBe('approved')

    // Per-call hook override
    await expect(comments.store({
      title: 'Rate limited',
      body: 'Too fast',
      user_id: 42,
      commentables_id: 1,
      commentables_type: 'posts',
    }, {
      onBeforeComment: () => false,
    })).rejects.toThrow('Comment rejected by spam/rate-limit check')
  })
})

describe('CMS revisions race safety, diffing, post revisions & scheduled publishing', () => {
  it('assigns unique sequential revision numbers under concurrent writes', async () => {
    const page = await createPageDocument(SITE.id, { title: 'Concurrent', status: 'draft' })

    const revisions = await Promise.all([
      storeRevision(page.id, { title: 'v1', blocks: '[]', metaDescription: null }),
      storeRevision(page.id, { title: 'v2', blocks: '[]', metaDescription: null }),
      storeRevision(page.id, { title: 'v3', blocks: '[]', metaDescription: null }),
      storeRevision(page.id, { title: 'v4', blocks: '[]', metaDescription: null }),
      storeRevision(page.id, { title: 'v5', blocks: '[]', metaDescription: null }),
    ])

    expect([...revisions].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5])
    const stored = await fetchRevisions(page.id)
    expect(stored.map(r => r.revision)).toEqual([5, 4, 3, 2, 1])
  })

  it('diffs two revisions field-by-field and line-by-line', () => {
    const diff = diffRevisions(
      { title: 'Old Title', slug: 'old-slug', content: 'line 1\nline 2\nline 3', meta_description: 'same' },
      { title: 'New Title', slug: 'old-slug', content: 'line 1\nline 2 edited\nline 3\nline 4', meta_description: 'same' },
    )

    expect(diff.changed).toBe(true)
    expect(diff.changedFields).toEqual(['title', 'content'])
    expect(diff.fields.title).toEqual({ field: 'title', before: 'Old Title', after: 'New Title', changed: true })
    expect(diff.fields.slug?.changed).toBe(false)
    expect(diff.contentLines).toEqual([
      { type: 'unchanged', line: 'line 1' },
      { type: 'removed', line: 'line 2' },
      { type: 'added', line: 'line 2 edited' },
      { type: 'unchanged', line: 'line 3' },
      { type: 'added', line: 'line 4' },
    ])
  })

  it('stores, lists, restores post revisions and wires revisions + slug redirects + scheduled status into posts.update', async () => {
    const db = await getDb()
    await db.insertInto('posts').values({
      site_id: SITE.id,
      title: 'Original Post',
      slug: 'original-post',
      content: 'First body text',
      excerpt: 'First excerpt',
      status: 'draft',
    }).execute()
    const created = await db.selectFrom('posts').selectAll().executeTakeFirst() as { id: number }

    // Update post: changes title, content, slug, and schedules it
    const updated = await posts.update(created.id, {
      title: 'Renamed Post',
      slug: 'renamed-post',
      content: 'Updated body text',
      status: 'scheduled',
      scheduled_at: '2020-01-01 00:00:00',
    }, { note: 'SEO rename', slugPrefix: '/blog' })

    expect(updated.title).toBe('Renamed Post')
    expect(updated.status).toBe('scheduled')

    // Pre-update revision was captured automatically
    const revs = await listPostRevisions(created.id)
    expect(revs).toHaveLength(1)
    expect(revs[0]?.title).toBe('Original Post')
    expect(revs[0]?.content).toBe('First body text')
    expect(revs[0]?.note).toBe('SEO rename')

    // Slug-change redirect was recorded
    expect(await resolveRedirect(SITE.id, '/blog/original-post')).toEqual({
      toPath: '/blog/renamed-post',
      statusCode: 301,
    })

    // Restore post revision (undoable: snapshots current state first)
    await restorePostRevision(revs[0]!.id)
    const afterRestore = await db.selectFrom('posts').where('id', '=', created.id).selectAll().executeTakeFirst() as Record<string, unknown>
    expect(afterRestore.title).toBe('Original Post')
    expect(afterRestore.content).toBe('First body text')

    const revsAfterRestore = await listPostRevisions(created.id)
    expect(revsAfterRestore).toHaveLength(2)
    expect(revsAfterRestore[0]?.title).toBe('Renamed Post')

    // Direct storePostRevision + generalized entity revision helpers work for posts too
    const directRev = await storePostRevision(created.id, { title: 'Direct Snap', content: 'direct' })
    expect(directRev).toBe(3)
    const revNum = await storeEntityRevision('post', created.id, { title: 'Manual Snap', content: 'snap' })
    expect(revNum).toBe(4)
    const entityRevs = await listEntityRevisions('post', created.id)
    expect(entityRevs).toHaveLength(4)
    await restoreEntityRevision('post', entityRevs[0]!.id)
    const afterEntityRestore = await db.selectFrom('posts').where('id', '=', created.id).selectAll().executeTakeFirst() as Record<string, unknown>
    expect(afterEntityRestore.title).toBe('Manual Snap')
  })

  it('publishes due scheduled posts and pages via publishDuePosts and publishDueContent', async () => {
    const db = await getDb()
    await createPageDocument(SITE.id, { title: 'Due Page', status: 'scheduled', scheduledAt: '2020-01-01 00:00:00' })
    await createPageDocument(SITE.id, { title: 'Future Page', status: 'scheduled', scheduledAt: '2999-01-01 00:00:00' })

    await db.insertInto('posts').values([
      { site_id: SITE.id, title: 'Due Post', slug: 'due-post', content: 'Ready now', status: 'scheduled', scheduled_at: '2020-01-01 00:00:00' },
      { site_id: SITE.id, title: 'Future Post', slug: 'future-post', content: 'Later', status: 'scheduled', scheduled_at: '2999-01-01 00:00:00' },
    ]).execute()

    const result = await publishDueContent()
    expect(result).toEqual({ pages: 1, posts: 1, total: 2 })

    const duePost = await db.selectFrom('posts').where('slug', '=', 'due-post').selectAll().executeTakeFirst() as Record<string, unknown>
    const futurePost = await db.selectFrom('posts').where('slug', '=', 'future-post').selectAll().executeTakeFirst() as Record<string, unknown>
    expect(duePost.status).toBe('published')
    expect(duePost.published_at).toBeTruthy()
    expect(futurePost.status).toBe('scheduled')

    // Second run is idempotent
    expect(await publishDuePosts()).toBe(0)
  })

  it('publishes at the minute a time names, however it was written', async () => {
    const now = new Date('2026-03-04T10:00:00.000Z')
    for (const [title, scheduledAt] of [
      ['Iso Due', '2026-03-04T09:59:00.000Z'],
      ['Offset Due', '2026-03-04T10:59:00+01:00'],
      ['Sql Due', '2026-03-04 10:00:00'],
      ['Iso Later', '2026-03-04T10:01:00.000Z'],
      ['Not A Time', 'soon'],
    ] as const)
      await createPageDocument(SITE.id, { title, status: 'scheduled', scheduledAt })

    expect(await publishDueContent(now)).toEqual({ pages: 3, posts: 0, total: 3 })
  })

  it('reads published_at in a posts table without scheduled_at, and leaves a part that is off alone', async () => {
    const db = await getDb()
    await db.unsafe('ALTER TABLE posts RENAME TO posts_with_schedule').execute()
    try {
      await db.unsafe('CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT, status TEXT, published_at TEXT, updated_at TEXT)').execute()
      await db.unsafe(`INSERT INTO posts (id, title, status, published_at) VALUES (1, 'Due', 'scheduled', '2020-01-01 00:00:00'), (2, 'Later', 'scheduled', '2999-01-01 00:00:00'), (3, 'No time', 'scheduled', NULL)`).execute()
      expect(await publishDueContent(new Date(), { pages: false, posts: false })).toEqual({ pages: 0, posts: 0, total: 0, skipped: true })
      expect(await publishDueContent(new Date(), { posts: false })).toEqual({ pages: 0, posts: 0, total: 0 })
      expect(await publishDueContent()).toEqual({ pages: 0, posts: 1, total: 1 })

      // An app's own `posts`, which schedules nothing.
      await db.unsafe('DROP TABLE posts').execute()
      await db.unsafe('CREATE TABLE posts (id INTEGER PRIMARY KEY, headline TEXT)').execute()
      expect(await publishDueContent()).toEqual({ pages: 0, posts: 0, total: 0 })
    }
    finally {
      await db.unsafe('DROP TABLE IF EXISTS posts').execute()
      await db.unsafe('ALTER TABLE posts_with_schedule RENAME TO posts').execute()
    }
  })
})

describe('CMS HMAC-signed draft preview links (public/preview.ts & resolve.ts)', () => {
  it('signs and verifies valid tokens and rejects tampered or expired tokens', () => {
    const token = signPreviewToken({ entityType: 'page', id: 7, slug: 'draft-page', siteId: 1 }, SECRET)
    const verified = verifyPreviewToken(token, SECRET)
    expect(verified.valid).toBe(true)
    if (verified.valid) {
      expect(verified.payload.entityType).toBe('page')
      expect(verified.payload.id).toBe(7)
      expect(verified.payload.slug).toBe('draft-page')
      expect(verified.payload.siteId).toBe(1)
    }

    // Wrong secret
    expect(verifyPreviewToken(token, 'wrong-secret')).toEqual({ valid: false, reason: 'invalid-signature' })

    // Tampered payload
    const [payloadPart, sigPart] = token.split('.')
    const tampered = `${payloadPart!.slice(0, -1)}X.${sigPart}`
    expect(verifyPreviewToken(tampered, SECRET)).toEqual({ valid: false, reason: 'invalid-signature' })

    // Expired token
    const expiredToken = signPreviewToken({ entityType: 'post', id: 2, expiresAt: Date.now() - 10_000 }, SECRET)
    expect(verifyPreviewToken(expiredToken, SECRET)).toEqual({ valid: false, reason: 'expired' })

    // Malformed token
    expect(verifyPreviewToken('not-a-valid-token', SECRET)).toEqual({ valid: false, reason: 'malformed' })
  })

  it('allows previewing draft/scheduled pages and posts with valid tokens only', async () => {
    const draft = await createPageDocument(SITE.id, {
      title: 'Secret Draft',
      slug: 'secret-draft',
      status: 'draft',
      blocks: [{ type: 'rich-text', props: { html: '<p>Top secret</p>' } }],
    })

    // Normal public resolution hides drafts
    expect(await resolvePublishedPage(SITE.id, '/secret-draft')).toBeNull()

    // Valid token reveals draft on its exact site & path
    const token = signPreviewToken({ entityType: 'page', id: draft.id, siteId: SITE.id }, SECRET)
    const preview = await resolvePublishedPage(SITE.id, '/secret-draft', { previewToken: token, previewSecret: SECRET })
    expect(preview?.title).toBe('Secret Draft')
    expect(preview?.isPreview).toBe(true)

    // Wrong path or wrong site rejected
    expect(await resolvePreviewPage(SITE.id, '/other-path', token, SECRET)).toBeNull()
    expect(await resolvePreviewPage(99, '/secret-draft', token, SECRET)).toBeNull()

    // Works through cmsPageFallback via ?preview=<token>
    const res = await cmsPageFallback(
      new Request(`http://test.localhost/secret-draft?preview=${encodeURIComponent(token)}`),
      SITE,
      { previewSecret: SECRET },
    )
    expect(res?.status).toBe(200)
    expect(res?.headers.get('Cache-Control')).toBe('private, no-store')

    // Post preview works too
    const db = await getDb()
    await db.insertInto('posts').values({
      site_id: SITE.id,
      title: 'Draft Article',
      slug: 'draft-article',
      content: 'Unpublished content',
      status: 'draft',
    }).execute()
    const post = await db.selectFrom('posts').where('slug', '=', 'draft-article').selectAll().executeTakeFirst() as { id: number }
    const postToken = signPreviewToken({ entityType: 'post', id: post.id, slug: 'draft-article' }, SECRET)
    const previewPost = await resolvePreviewPost(postToken, SECRET)
    expect(previewPost?.title).toBe('Draft Article')
    expect(previewPost?.isPreview).toBe(true)
  })
})

describe('CMS upgraded redirects (status codes, wildcards, transactions, hit counts)', () => {
  it('supports 301, 302, 307, 308, and 410 status codes', async () => {
    await createRedirect(SITE.id, { fromPath: '/r301', toPath: '/t301', statusCode: 301 })
    await createRedirect(SITE.id, { fromPath: '/r302', toPath: '/t302', statusCode: 302 })
    await createRedirect(SITE.id, { fromPath: '/r307', toPath: '/t307', statusCode: 307 })
    await createRedirect(SITE.id, { fromPath: '/r308', toPath: '/t308', statusCode: 308 })
    await createRedirect(SITE.id, { fromPath: '/r410', statusCode: 410 })

    expect(await resolveRedirect(SITE.id, '/r301')).toEqual({ toPath: '/t301', statusCode: 301 })
    expect(await resolveRedirect(SITE.id, '/r302')).toEqual({ toPath: '/t302', statusCode: 302 })
    expect(await resolveRedirect(SITE.id, '/r307')).toEqual({ toPath: '/t307', statusCode: 307 })
    expect(await resolveRedirect(SITE.id, '/r308')).toEqual({ toPath: '/t308', statusCode: 308 })
    expect(await resolveRedirect(SITE.id, '/r410')).toEqual({ toPath: '', statusCode: 410 })
  })

  it('matches wildcard prefixes with exact-match and longest-prefix precedence', async () => {
    await createRedirect(SITE.id, { fromPath: '/blog/*', toPath: '/articles/*', statusCode: 301 })
    await createRedirect(SITE.id, { fromPath: '/blog/tech/*', toPath: '/engineering/$1', statusCode: 308 })
    await createRedirect(SITE.id, { fromPath: '/blog/pinned', toPath: '/featured', statusCode: 302 })

    expect(await resolveRedirect(SITE.id, '/blog/hello-world')).toEqual({
      toPath: '/articles/hello-world',
      statusCode: 301,
    })
    expect(await resolveRedirect(SITE.id, '/blog/tech/bun-runtime')).toEqual({
      toPath: '/engineering/bun-runtime',
      statusCode: 308,
    })
    // Exact match beats wildcard
    expect(await resolveRedirect(SITE.id, '/blog/pinned')).toEqual({
      toPath: '/featured',
      statusCode: 302,
    })
  })

  it('tracks redirect hits and records slug-change redirects atomically', async () => {
    await recordSlugChangeRedirects(SITE.id, [
      { fromPath: '/v1/a', toPath: '/v2/a' },
      { fromPath: '/v1/b', toPath: '/v2/b' },
    ])

    const first = await resolveRedirectDetailed(SITE.id, '/v1/a', { trackHit: true })
    expect(first?.hits).toBe(1)

    await recordRedirectHit(first!.id)
    const second = await resolveRedirectDetailed(SITE.id, '/v1/a', { trackHit: true })
    expect(second?.hits).toBe(3)
  })
})

describe('CMS RSS 2.0, Atom 1.0 & XML Sitemap generators (feeds.ts)', () => {
  it('escapes XML special characters and generates valid RSS 2.0, Atom 1.0, and Sitemap XML', () => {
    expect(escapeXml('<a & "b" \'c\'>')).toBe('&lt;a &amp; &quot;b&quot; &apos;c&apos;&gt;')

    const pubDate = new Date('2026-05-01T12:00:00.000Z')
    const rss = generateRssFeed({
      title: 'Stacks & News',
      link: 'https://example.com',
      description: 'Updates <2026>',
      feedUrl: 'https://example.com/rss.xml',
      language: 'en-us',
      lastBuildDate: pubDate,
      items: [{
        title: 'Release 1.0 & Beyond',
        link: 'https://example.com/posts/release-1',
        description: 'Details about <tags> & features',
        pubDate,
        categories: ['Releases'],
        enclosure: { url: 'https://example.com/audio.mp3', length: 12345, type: 'audio/mpeg' },
      }],
    })

    expect(rss).toContain('<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">')
    expect(rss).toContain('<title>Stacks &amp; News</title>')
    expect(rss).toContain('<atom:link href="https://example.com/rss.xml" rel="self" type="application/rss+xml" />')
    expect(rss).toContain(`<pubDate>${pubDate.toUTCString()}</pubDate>`)
    expect(rss).toContain('<category>Releases</category>')
    expect(rss).toContain('<enclosure url="https://example.com/audio.mp3" length="12345" type="audio/mpeg" />')
    // No item has a body: no content namespace, no content:encoded.
    expect(rss).not.toContain('content:encoded')

    const full = generateRssFeed({
      title: 'Stacks',
      link: 'https://example.com',
      description: 'Updates',
      items: [{
        title: 'Release 1.0',
        link: 'https://example.com/posts/release-1',
        description: 'Summary',
        content: '<p>Hello</p><pre>a]]>b</pre>',
      }],
    })
    expect(full).toContain('<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/">')
    expect(full).toContain('<description>Summary</description>')
    // The body whole, with a `]]>` in it split so the CDATA section does not end early.
    expect(full).toContain('<content:encoded><![CDATA[<p>Hello</p><pre>a]]]]><![CDATA[>b</pre>]]></content:encoded>')

    const atom = generateAtomFeed({
      title: 'Stacks & News',
      link: 'https://example.com',
      feedUrl: 'https://example.com/atom.xml',
      updated: pubDate,
      items: [{
        title: 'Release 1.0',
        link: 'https://example.com/posts/release-1',
        description: 'Summary',
        content: '<p>Hello</p>',
        pubDate,
      }],
    })

    expect(atom).toContain('<feed xmlns="http://www.w3.org/2005/Atom">')
    expect(atom).toContain('<link href="https://example.com/atom.xml" rel="self" type="application/atom+xml" />')
    expect(atom).toContain('<updated>2026-05-01T12:00:00.000Z</updated>')
    expect(atom).toContain('<content type="html">&lt;p&gt;Hello&lt;/p&gt;</content>')

    const sitemap = generateXmlSitemap([
      { loc: 'https://example.com/', lastmod: pubDate, changefreq: 'daily', priority: 1.5 },
      { loc: 'https://example.com/search?a=1&b=2', changefreq: 'weekly', priority: 0.6 },
    ])

    expect(sitemap).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">')
    expect(sitemap).toContain('<loc>https://example.com/</loc>')
    expect(sitemap).toContain('<priority>1.0</priority>')
    expect(sitemap).toContain('<loc>https://example.com/search?a=1&amp;b=2</loc>')
    expect(sitemap).toContain('<changefreq>weekly</changefreq>')
  })

  it('builds DB-backed RSS, Atom, and Sitemap excluding drafts and future posts', async () => {
    const db = await getDb()
    await createPageDocument(SITE.id, { title: 'Home', slug: '/', status: 'published' })
    await createPageDocument(SITE.id, { title: 'About', slug: 'about', status: 'published' })
    await createPageDocument(SITE.id, { title: 'Hidden Draft', slug: 'hidden', status: 'draft' })

    await db.insertInto('posts').values([
      { site_id: SITE.id, title: 'Live Post', slug: 'live-post', excerpt: 'Published excerpt', content: 'Body', status: 'published', published_at: '2025-06-01 10:00:00' },
      { site_id: SITE.id, title: 'Draft Post', slug: 'draft-post', excerpt: 'Hidden', content: 'Body', status: 'draft', published_at: null },
      { site_id: SITE.id, title: 'Future Post', slug: 'future-post', excerpt: 'Later', content: 'Body', status: 'published', published_at: '2999-01-01 00:00:00' },
    ]).execute()

    const rss = await buildCmsRssFeed({
      siteId: SITE.id,
      title: 'My Blog',
      link: 'https://example.com',
      description: 'Latest posts',
      feedUrl: 'https://example.com/rss.xml',
    })
    expect(rss).toContain('Live Post')
    expect(rss).toContain('https://example.com/posts/live-post')
    expect(rss).not.toContain('Draft Post')
    expect(rss).not.toContain('Future Post')

    const atom = await buildCmsAtomFeed({
      siteId: SITE.id,
      title: 'My Blog',
      link: 'https://example.com',
      description: 'Latest posts',
    })
    expect(atom).toContain('Live Post')
    expect(atom).not.toContain('Draft Post')

    const sitemap = await buildCmsSitemap({
      siteId: SITE.id,
      baseUrl: 'https://example.com',
    })
    expect(sitemap).toContain('<loc>https://example.com/</loc>')
    expect(sitemap).toContain('<loc>https://example.com/about</loc>')
    expect(sitemap).toContain('<loc>https://example.com/posts/live-post</loc>')
    expect(sitemap).not.toContain('hidden')
    expect(sitemap).not.toContain('draft-post')
    expect(sitemap).not.toContain('future-post')
  })
})
