import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { getBlogPost, saveBlogPost } from '@stacksjs/actions'
import { loadPost } from '@stacksjs/cms/blog'
import { acquireDbConfigLock, ensureDatabaseConfigLoaded, initializeDbConfig, resolvedDatabaseConfig } from '@stacksjs/database'
import { applyTestSchema } from '@stacksjs/testing/schema'
import BlogIndex from '../../storage/framework/defaults/app/Actions/Blog/BlogIndexAction'
import BlogStore from '../../storage/framework/defaults/app/Actions/Blog/BlogStoreAction'
import BlogUpdate from '../../storage/framework/defaults/app/Actions/Blog/BlogUpdateAction'
import CategoryDestroy from '../../storage/framework/defaults/app/Actions/Cms/CategorizableDestroyAction'
import TagDestroy from '../../storage/framework/defaults/app/Actions/Cms/TaggableDestroyAction'
import PostStore from '../../storage/framework/defaults/app/Actions/Cms/PostStoreAction'
import PostUpdate from '../../storage/framework/defaults/app/Actions/Cms/PostUpdateAction'

function request(id: string, data: Record<string, unknown> = {}) {
  return {
    jsonBody: data,
    getParam: () => id,
    get: (field: string) => data[field],
    only: (fields: string[]) => Object.fromEntries(Object.entries(data).filter(([field]) => fields.includes(field))),
    validate: async () => {},
    user: async () => ({ id: 1, email: 'ana@example.org', roles: ['admin'] }),
  } as never
}

describe('Markdown blog edits', () => {
  const original = process.env.STACKS_BLOG_CONTENT_DIR
  const draft = {
    slug: 'stable', title: 'Working title', body: 'Original text', description: 'Summary',
    date: '2024-02-29', author: 'Ana', authorBio: 'Editor', poster: '/cover.png',
    draft: true, featured: true,
  }
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stacks-blog-edits-'))
    process.env.STACKS_BLOG_CONTENT_DIR = dir
    saveBlogPost(draft)
  })
  afterEach(() => {
    if (original === undefined)
      delete process.env.STACKS_BLOG_CONTENT_DIR
    else
      process.env.STACKS_BLOG_CONTENT_DIR = original
    rmSync(dir, { recursive: true, force: true })
  })

  it('keeps the URL, body, metadata and draft visibility on a title edit', async () => {
    const result = await BlogUpdate.handle(request('stable', { title: 'New title' }))
    expect(result.status).toBe(200)
    expect(getBlogPost('stable')).toMatchObject({ ...draft, title: 'New title' })
  })

  it('preserves code block indentation on create, replacement and metadata-only edits', async () => {
    const input = { title: 'Example', slug: 'example', date: '2024-02-29', body: '\n    first()\n' }
    expect((await BlogStore.handle(request('', input))).status).toBe(201)
    expect(getBlogPost('example')?.body).toBe('    first()')
    expect((await BlogUpdate.handle(request('example', { body: '    second()' }))).status).toBe(200)
    expect((await BlogUpdate.handle(request('example', { title: 'Edited' }))).status).toBe(200)
    expect(getBlogPost('example')?.body).toBe('    second()')
  })

  it('keeps undated notes outside public posts until a date is set', async () => {
    writeFileSync(join(dir, 'notes.md'), '---\ntitle: Notes\n---\nBody')
    expect((await BlogUpdate.handle(request('notes', { title: 'Edited' }))).status).toBe(200)
    expect(getBlogPost('notes')?.date).toBe('')
    expect(loadPost('notes', { dir })).toBeNull()
    expect((await BlogUpdate.handle(request('notes', { date: '2024-02-29' }))).status).toBe(200)
    expect(loadPost('notes', { dir })?.title).toBe('Edited')
  })

  it('accepts explicit clears, renames and form toggles without resending a title', async () => {
    const result = await BlogUpdate.handle(request('stable', { slug: 'renamed', description: '', featured: 'off' }))
    expect(result.status).toBe(200)
    expect(getBlogPost('stable')).toBeNull()
    expect(getBlogPost('renamed')).toMatchObject({ ...draft, slug: 'renamed', description: '', featured: false })
  })

  it.each([{ draft: 'maybe' }, { featured: [] }, { body: { text: 'a' } }])('refuses malformed edits without publishing or corrupting the post (%j)', async (data) => {
    const result = await BlogUpdate.handle(request('stable', data))
    expect(result.status).toBe(422)
    expect(getBlogPost('stable')).toMatchObject(draft)
  })

  it('lists metadata and word counts without including every article body', async () => {
    const result = await BlogIndex.handle(request(''))
    const list = await result.json()
    expect(list.posts[0]).toMatchObject({ slug: 'stable', wordCount: 2 })
    expect(list.posts[0]).not.toHaveProperty('body')
    expect(getBlogPost('stable')?.body).toBe(draft.body)
  })

  it('refuses impossible calendar dates on create and update', async () => {
    const input = { title: 'Invalid', date: '2025-02-29' }
    expect((await BlogStore.handle(request('', input))).status).toBe(422)
    expect((await BlogUpdate.handle(request('stable', input))).status).toBe(422)
    expect(getBlogPost('stable')).toMatchObject(draft)
  })
})

describe('CMS writes', () => {
  let release: () => void
  beforeAll(async () => {
    const unlock = await acquireDbConfigLock()
    await ensureDatabaseConfigLoaded()
    const previous = resolvedDatabaseConfig()
    const dir = mkdtempSync(join(tmpdir(), 'stacks-cms-edits-'))
    release = () => {
      try {
        initializeDbConfig({ database: { default: previous.driver, connections: previous.connections } })
        rmSync(dir, { recursive: true, force: true })
      }
      finally { unlock() }
    }
    initializeDbConfig({ database: { default: 'sqlite', connections: { sqlite: { database: join(dir, 'cms.sqlite'), prefix: '' } } } })
    await applyTestSchema([
      'CREATE TABLE taggables (id INTEGER PRIMARY KEY, name TEXT)',
      'CREATE TABLE categorizables (id INTEGER PRIMARY KEY, name TEXT, is_active INTEGER)',
      "INSERT INTO taggables VALUES (1, 'Winter')",
      "INSERT INTO categorizables VALUES (1, 'Winter', 0)",
      'CREATE TABLE authors (id INTEGER PRIMARY KEY, name TEXT, email TEXT)',
      "INSERT INTO authors VALUES (1, 'Ana', 'ana@example.org')",
      `CREATE TABLE post_revisions (id INTEGER PRIMARY KEY, post_id INTEGER, author_id INTEGER, revision INTEGER,
        title TEXT, content TEXT, excerpt TEXT, slug TEXT, meta_description TEXT, note TEXT, created_at TEXT, updated_at TEXT)`,
      `CREATE TABLE posts (id INTEGER PRIMARY KEY, author_id INTEGER, uuid TEXT, title TEXT, slug TEXT, content TEXT,
        excerpt TEXT, poster TEXT, views INTEGER, status TEXT, published_at TEXT, is_featured INTEGER, updated_at TEXT)`,
    ])
  })
  afterAll(() => release?.())

  it('saves the featured toggle and clears the publication date when returned to draft', async () => {
    const input = { title: 'Winter', content: 'The winter menu', status: 'published', is_featured: 'on' }
    const created = await (await PostStore.handle(request('', input))).json()
    expect(created.is_featured).toBe(true)
    expect(created.published_at).toMatch(/^\d{4}-\d{2}-\d{2}/)
    const update = await PostUpdate.handle(request(String(created.id), { is_featured: '0', status: 'draft' }))
    expect(await update.json()).toMatchObject({ is_featured: false, published_at: null, title: 'Winter' })
  })

  it.each([{ status: 'unknown' }, { is_featured: 'maybe' }, { title: '  ' }])('rejects invalid post changes (%j)', async (invalid) => {
    const data = { title: 'Autumn', content: 'The autumn menu' }
    expect((await PostStore.handle(request('', { ...data, ...invalid }))).status).toBe(422)
    const created = await (await PostStore.handle(request('', data))).json()
    expect((await PostUpdate.handle(request(String(created.id), invalid))).status).toBe(422)
  })

  for (const [label, action] of [['tag', TagDestroy], ['category', CategoryDestroy]] as const) {
    it(`rejects a malformed ${label} id, deletes once and reports subsequent attempts`, async () => {
      expect((await action.handle(request('1e0'))).status).toBe(400)
      const deleted = await action.handle(request('1'))
      expect(deleted.status).toBe(200)
      expect(await deleted.json()).toHaveProperty('message')
      expect((await action.handle(request('1'))).status).toBe(404)
    })
  }
})
