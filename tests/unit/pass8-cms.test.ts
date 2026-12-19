import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { getBlogPost, saveBlogPost } from '@stacksjs/actions'
import BlogUpdate from '../../storage/framework/defaults/app/Actions/Blog/BlogUpdateAction'

function request(id: string, data: Record<string, unknown> = {}) {
  return {
    jsonBody: data,
    getParam: () => id,
    get: (field: string) => data[field],
    only: (fields: string[]) => Object.fromEntries(Object.entries(data).filter(([field]) => fields.includes(field))),
    validate: async () => {},
    user: async () => ({ id: 1, roles: ['admin'] }),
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
})
