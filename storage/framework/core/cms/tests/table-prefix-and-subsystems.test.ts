import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { config } from '@stacksjs/config/core-runtime'
import { cmsModelEnabled, cmsSubsystem, cmsSubsystems, cmsTable, cmsTablePrefix } from '@stacksjs/config/cms'
import { getDb } from '../src/database'
import {
  authors,
  buildCmsAtomFeed,
  buildCmsRssFeed,
  buildCmsSitemap,
  comments,
  createPageDocument,
  createRedirect,
  fetchMenuTree,
  fetchPageDocument,
  fetchRevisions,
  listPostRevisions,
  pages,
  posts,
  publishDueContent,
  registerDefaultBlocks,
  resolvePublishedPage,
  resolveRedirectDetailed,
  restoreRevision,
  tags,
  updatePageDocument,
} from '../src/index'
import { refreshDatabase } from '../src/tests/setup'

describe('CMS tablePrefix & subsystem config resolution (#3710)', () => {
  it('resolves tablePrefix for CMS-owned tables while leaving core and shared trait tables untouched', () => {
    expect(cmsTablePrefix({ tablePrefix: '' })).toBe('')
    expect(cmsTablePrefix({ tablePrefix: 'cms_' })).toBe('cms_')

    expect(cmsTable('posts', { tablePrefix: 'cms_' })).toBe('cms_posts')
    expect(cmsTable('pages', { tablePrefix: 'cms_' })).toBe('cms_pages')
    expect(cmsTable('authors', { tablePrefix: 'cms_' })).toBe('cms_authors')
    expect(cmsTable('redirects', { tablePrefix: 'cms_' })).toBe('cms_redirects')
    expect(cmsTable('menus', { tablePrefix: 'cms_' })).toBe('cms_menus')
    expect(cmsTable('menu_items', { tablePrefix: 'cms_' })).toBe('cms_menu_items')
    expect(cmsTable('tags', { tablePrefix: 'cms_' })).toBe('cms_tags')
    expect(cmsTable('taggable_models', { tablePrefix: 'cms_' })).toBe('cms_taggable_models')
    expect(cmsTable('commentables', { tablePrefix: 'cms_' })).toBe('cms_commentables')

    // Non-CMS tables are never prefixed.
    expect(cmsTable('users', { tablePrefix: 'cms_' })).toBe('users')
    expect(cmsTable('sites', { tablePrefix: 'cms_' })).toBe('sites')
    expect(cmsTable('taggables', { tablePrefix: 'cms_' })).toBe('taggables')
    expect(cmsTable('categorizables', { tablePrefix: 'cms_' })).toBe('categorizables')
    expect(cmsTable('categorizable_models', { tablePrefix: 'cms_' })).toBe('categorizable_models')
  })

  it('rejects invalid SQL identifier prefixes', () => {
    expect(() => cmsTablePrefix({ tablePrefix: '123_' })).toThrow(RangeError)
    expect(() => cmsTablePrefix({ tablePrefix: 'cms-bad' })).toThrow(RangeError)
    expect(() => cmsTablePrefix({ tablePrefix: 'cms_; DROP TABLE posts' })).toThrow(RangeError)
    expect(() => cmsTablePrefix({ tablePrefix: 42 as unknown as string })).toThrow(TypeError)
  })

  it('resolves per-subsystem toggles and Author/Post model gating', () => {
    const pagesOnly = { enabled: true, posts: false, taxonomy: false, comments: false, feeds: false }
    expect(cmsSubsystems(pagesOnly)).toEqual({
      pages: true,
      posts: false,
      taxonomy: false,
      comments: false,
      feeds: false,
    })
    expect(cmsModelEnabled('Page', pagesOnly)).toBe(true)
    expect(cmsModelEnabled('Author', pagesOnly)).toBe(true)
    expect(cmsModelEnabled('Post', pagesOnly)).toBe(false)
    expect(cmsModelEnabled('Tag', pagesOnly)).toBe(false)
    expect(cmsModelEnabled('Comment', pagesOnly)).toBe(false)

    // Explicit `subsystems.<name>` takes precedence over top-level shorthand.
    const nestedWins = { enabled: true, posts: true, subsystems: { posts: false } }
    expect(cmsSubsystem('posts', nestedWins)).toBe(false)
    expect(cmsSubsystem('pages', nestedWins)).toBe(true)

    // Disabling both pages and posts also disables Author.
    const commentsOnly = { enabled: true, subsystems: { pages: false, posts: false, taxonomy: false, comments: true, feeds: false } }
    expect(cmsModelEnabled('Author', commentsOnly)).toBe(false)
    expect(cmsModelEnabled('Comment', commentsOnly)).toBe(true)
  })
})

describe('CMS runtime queries honour config.cms.tablePrefix alongside an app-owned posts table (#3710)', () => {
  const cmsConfig = (config as unknown as { cms: Record<string, unknown> }).cms
  const originalPrefix = cmsConfig.tablePrefix

  beforeAll(async () => {
    registerDefaultBlocks()
    const db = await getDb()

    // Create prefixed CMS tables matching `tablePrefix: 'cms_'`.
    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS cms_authors (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        uuid TEXT,
        user_id INTEGER,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT
      )
    `).execute()

    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS cms_posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        uuid TEXT,
        site_id INTEGER,
        author_id INTEGER,
        title TEXT NOT NULL,
        slug TEXT,
        poster TEXT,
        content TEXT,
        excerpt TEXT,
        meta_description TEXT,
        is_featured INTEGER DEFAULT 0,
        views INTEGER DEFAULT 0,
        status TEXT DEFAULT 'draft',
        scheduled_at TEXT,
        published_at TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT
      )
    `).execute()

    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS cms_post_revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        post_id INTEGER NOT NULL,
        author_id INTEGER,
        revision INTEGER NOT NULL,
        title TEXT NOT NULL,
        content TEXT,
        excerpt TEXT,
        slug TEXT,
        meta_description TEXT,
        note TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT
      )
    `).execute()

    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS cms_pages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        site_id INTEGER,
        author_id INTEGER,
        parent_id INTEGER,
        title TEXT NOT NULL,
        slug TEXT,
        path TEXT,
        template TEXT DEFAULT 'default',
        blocks TEXT,
        meta_description TEXT,
        status TEXT DEFAULT 'draft',
        views INTEGER DEFAULT 0,
        conversions INTEGER DEFAULT 0,
        scheduled_at TEXT,
        published_at TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT
      )
    `).execute()

    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS cms_page_revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        page_id INTEGER NOT NULL,
        author_id INTEGER,
        revision INTEGER NOT NULL,
        title TEXT NOT NULL,
        blocks TEXT,
        meta_description TEXT,
        note TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT
      )
    `).execute()

    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS cms_redirects (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        site_id INTEGER NOT NULL,
        from_path TEXT NOT NULL,
        to_path TEXT NOT NULL,
        status_code INTEGER DEFAULT 301,
        source TEXT DEFAULT 'manual',
        hits INTEGER DEFAULT 0,
        last_hit_at TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT
      )
    `).execute()

    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS cms_menus (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        site_id INTEGER NOT NULL,
        handle TEXT NOT NULL,
        name TEXT
      )
    `).execute()

    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS cms_menu_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        menu_id INTEGER NOT NULL,
        parent_id INTEGER,
        page_id INTEGER,
        label TEXT NOT NULL,
        url TEXT,
        target TEXT DEFAULT '_self',
        position INTEGER DEFAULT 0,
        visibility TEXT DEFAULT 'public'
      )
    `).execute()

    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS cms_tags (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        slug TEXT NOT NULL
      )
    `).execute()

    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS cms_taggable_models (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tag_id INTEGER NOT NULL,
        taggable_id INTEGER NOT NULL,
        taggable_type TEXT NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT
      )
    `).execute()

    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS cms_commentables (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        approved_at TEXT,
        rejected_at TEXT,
        commentables_id INTEGER NOT NULL,
        commentables_type TEXT NOT NULL,
        parent_id INTEGER,
        user_id INTEGER,
        is_active INTEGER DEFAULT 1,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT
      )
    `).execute()
  })

  beforeEach(async () => {
    await refreshDatabase()
    const db = await getDb()
    for (const t of [
      'cms_menu_items', 'cms_menus', 'cms_redirects', 'cms_page_revisions',
      'cms_pages', 'cms_post_revisions', 'cms_taggable_models', 'cms_tags',
      'cms_commentables', 'cms_posts', 'cms_authors',
    ]) {
      await db.unsafe(`DELETE FROM ${t}`).execute()
    }
    // Replace bare `posts` with an incompatible app-owned schema to prove CMS
    // never touches the app's `posts` table when `tablePrefix: 'cms_'` is set.
    await db.unsafe('DROP TABLE IF EXISTS posts').execute()
    await db.unsafe('CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, app_headline TEXT NOT NULL)').execute()
    await db.unsafe(`INSERT INTO posts (app_headline) VALUES ('App-owned article')`).execute()
    cmsConfig.tablePrefix = 'cms_'
  })

  afterEach(async () => {
    cmsConfig.tablePrefix = originalPrefix
    // Restore standard `posts` table so subsequent test files in the same process stay healthy.
    const db = await getDb()
    await db.unsafe('DROP TABLE IF EXISTS posts').execute()
    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        uuid TEXT,
        site_id INTEGER,
        author_id INTEGER,
        title TEXT NOT NULL,
        slug TEXT,
        poster TEXT,
        content TEXT,
        excerpt TEXT,
        meta_description TEXT,
        is_featured INTEGER DEFAULT 0,
        views INTEGER DEFAULT 0,
        status TEXT DEFAULT 'draft',
        scheduled_at TEXT,
        published_at TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT
      )
    `).execute()
  })

  it('routes authors, posts, pages, revisions, redirects, menus, tags, comments, feeds, and publishing to cms_* tables without touching bare posts', async () => {
    const db = await getDb()

    // 1. Authors
    const author = await authors.store({ name: 'Ada Lovelace', email: 'ada@example.com', user_id: 1 })
    expect(author.name).toBe('Ada Lovelace')
    expect((await authors.fetchById(author.id))?.email).toBe('ada@example.com')

    // 2. Posts + revisions + slug-change redirects
    const post = await posts.store({
      title: 'Prefixed CMS Post',
      content: 'Stored safely inside cms_posts',
      status: 'published',
      author_id: author.id,
      published_at: '2026-01-01 00:00:00',
    })
    await db.unsafe('UPDATE cms_posts SET slug = ?, site_id = ? WHERE id = ?', ['prefixed-post', 1, post.id]).execute()
    const updatedPost = await posts.update(post.id, { title: 'Updated Prefixed Post', slug: 'renamed-post' })
    expect(updatedPost.title).toBe('Updated Prefixed Post')
    expect((await listPostRevisions(post.id)).length).toBe(1)

    const postRedirect = await resolveRedirectDetailed(1, '/posts/prefixed-post', { trackHit: true })
    expect(postRedirect?.toPath).toBe('/posts/renamed-post')
    expect(postRedirect?.hits).toBe(1)

    // 3. Pages + revisions + restore + redirects + menus
    const page = await createPageDocument(1, {
      title: 'About Us',
      slug: 'about',
      status: 'published',
      blocks: [{ type: 'hero', props: { heading: 'About' } }],
    })
    expect((await fetchPageDocument(1, page.id))?.title).toBe('About Us')
    expect((await resolvePublishedPage(1, '/about'))?.id).toBe(page.id)

    await updatePageDocument(1, page.id, {
      title: 'About Our Team',
      slug: 'team',
      status: 'published',
      blocks: [{ type: 'hero', props: { heading: 'Team' } }],
    })
    const pageRevs = await fetchRevisions(page.id)
    expect(pageRevs.length).toBe(1)
    await restoreRevision(pageRevs[0]!.id)
    expect((await pages.fetchById(page.id))?.title).toBe('About Us')

    await createRedirect(1, { fromPath: '/old-team', toPath: '/team', statusCode: 301 })
    const manualRedirect = await resolveRedirectDetailed(1, '/old-team', { trackHit: true })
    expect(manualRedirect?.toPath).toBe('/team')
    expect(manualRedirect?.hits).toBe(1)

    await db.unsafe(`INSERT INTO cms_menus (id, site_id, handle, name) VALUES (1, 1, 'main', 'Main')`).execute()
    await db.unsafe(`INSERT INTO cms_menu_items (menu_id, page_id, label, position) VALUES (1, ?, 'Team', 1)`, [page.id]).execute()
    const menu = await fetchMenuTree(1, 'main')
    expect(menu).toHaveLength(1)
    expect(menu[0]!.href).toBe('/team')

    // 4. Tags + pivot
    await db.unsafe(`INSERT INTO cms_tags (id, name, slug) VALUES (1, 'Releases', 'releases')`).execute()
    await posts.attach(post.id, 'taggable_models', [1])
    expect(await tags.countTaggedPosts('posts')).toBe(1)
    expect(await tags.findMostUsedTag('posts')).toEqual({ name: 'Releases', count: 1 })
    expect(await tags.fetchTagsWithPostCounts()).toEqual([{ name: 'Releases', postCount: 1 }])
    expect((await tags.fetchTagDistribution())[0]?.name).toBe('Releases')

    // 5. Comments
    const comment = await comments.createComment({
      title: 'Great release',
      body: 'Works without colliding!',
      commentables_id: post.id,
      commentables_type: 'posts',
      status: 'approved',
    })
    expect((await comments.fetchComments({ commentables_id: post.id })).map(c => c.id)).toContain(comment.id)
    await comments.createComment({ title: 'Second', body: 'Another', commentables_id: post.id, commentables_type: 'posts', status: 'approved' })
    await comments.createComment({ title: 'Third', body: 'Pending one', commentables_id: post.id, commentables_type: 'posts', status: 'pending' })
    // The dashboard counts: each query used to select no count, so all read 0.
    const range = { startDate: new Date(Date.now() - 86_400_000), endDate: new Date(Date.now() + 86_400_000) }
    expect((await comments.fetchPostsWithMostComments(range))[0]).toMatchObject({ id: post.id, comment_count: 3 })
    const donut = await comments.fetchStatusDistributionDonut(range)
    expect(Object.fromEntries(donut.labels.map((label, i) => [label, donut.values[i]]))).toEqual({ approved: 2, pending: 1 })
    expect((await comments.fetchMonthlyCommentCounts(range)).values.reduce((sum, n) => sum + n, 0)).toBe(3)

    // 6. Feeds + Sitemap
    const rss = await buildCmsRssFeed({ title: 'Feed', link: 'https://example.com', description: 'Demo', siteId: 1 })
    expect(rss).toContain('Updated Prefixed Post')
    const atom = await buildCmsAtomFeed({ title: 'Feed', link: 'https://example.com', description: 'Demo', siteId: 1 })
    expect(atom).toContain('Updated Prefixed Post')
    const sitemap = await buildCmsSitemap({ baseUrl: 'https://example.com', siteId: 1 })
    expect(sitemap).toContain('https://example.com/team')
    expect(sitemap).toContain('https://example.com/posts/renamed-post')

    // 7. Scheduled publishing
    await db.unsafe(
      `INSERT INTO cms_pages (site_id, title, slug, path, status, scheduled_at) VALUES (1, 'Scheduled', 'sched', '/sched', 'scheduled', '2020-01-01 00:00:00')`,
    ).execute()
    const published = await publishDueContent(new Date('2026-01-01T00:00:00Z'))
    expect(published.pages).toBe(1)

    // 8. App-owned bare `posts` table was NEVER touched!
    const appPosts = await db.unsafe('SELECT * FROM posts').execute()
    expect(appPosts).toEqual([{ id: 1, app_headline: 'App-owned article' }])
  })
})
