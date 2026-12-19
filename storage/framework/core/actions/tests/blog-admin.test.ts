import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadPost, loadPosts } from '@stacksjs/cms/blog'
import { getBlogPost, listBlogPosts, saveBlogPost } from '../src/blog-admin'

let dir: string
let previousDir: string | undefined

beforeEach(() => {
  previousDir = process.env.STACKS_BLOG_CONTENT_DIR
  dir = mkdtempSync(join(tmpdir(), 'stacks-post-edit-'))
  process.env.STACKS_BLOG_CONTENT_DIR = dir
})

afterEach(() => {
  if (previousDir === undefined)
    delete process.env.STACKS_BLOG_CONTENT_DIR
  else
    process.env.STACKS_BLOG_CONTENT_DIR = previousDir
  rmSync(dir, { recursive: true, force: true })
})

describe('editing file-backed posts', () => {
  it('keeps a Windows draft private through a title edit and separates the body from metadata', () => {
    writeFileSync(join(dir, 'draft.md'), '---\r\ntitle: Notes\r\ndate: 2025-04-01\r\ndraft: true\r\n---\r\n\r\nFirst line.\r\n')
    const edited = saveBlogPost({ ...getBlogPost('draft')!, originalSlug: 'draft', title: 'Edited' })
    expect(loadPost('draft', { dir })).toBeNull()
    expect(edited.body).toBe('First line.')
    expect(edited.date).toBe('2025-04-01')
  })

  it('round-trips quoted metadata through the admin and the public page', () => {
    const title = 'Notes: "Chris\'s" C:\\demo'
    saveBlogPost({ title, slug: 'notes' })
    expect(getBlogPost('notes')?.title).toBe(title)
    expect(loadPost('notes', { dir })?.title).toBe(title)
  })

  it('preserves custom fields, lists and comments when renaming a post', () => {
    const extra = '# Reviewed\nupdated: 2025-04-02\nauthor.ada.name: Ada\nauthors: ada\ntags:\n  - One\n  - Two\ncustom: "a: b"'
    writeFileSync(join(dir, 'notes.md'), `---\ntitle: Notes\ndate: 2025-04-01\n${extra}\n---\n\nBody`)
    saveBlogPost({ ...getBlogPost('notes')!, originalSlug: 'notes', slug: 'new', title: 'Edited' })
    const post = loadPost('new', { dir })
    expect(post?.tags).toEqual(['One', 'Two'])
    expect(post?.frontmatter.updated).toBe('2025-04-02')
    expect(post?.authors[0]?.name).toBe('Ada')
    expect(post?.frontmatter.custom).toBe('a: b')
    expect(readFileSync(join(dir, 'new.md'), 'utf8')).toContain(extra)
  })

  it('only closes metadata on a complete fence and supports a BOM and trailing spaces', () => {
    writeFileSync(join(dir, 'notes.md'), '\uFEFF---  \ntitle: Notes\ndate: 2025-04-01\n---custom: value\ndraft: true\n---  \nBody')
    expect(getBlogPost('notes')).toMatchObject({ draft: true, body: 'Body' })
    writeFileSync(join(dir, 'partial.md'), '---\ntitle: Notes\ndate: 2025-04-01\n---custom: value\ndraft: true\n---\nBody')
    expect(loadPosts({ dir })).toEqual([])
  })

  it('retains omitted draft and content fields on a partial edit until explicitly cleared', () => {
    saveBlogPost({ title: 'Notes', date: '2025-04-01', draft: true, body: 'Private', featured: true })
    saveBlogPost({ originalSlug: 'notes', title: 'Edited' })
    expect(loadPosts({ dir })).toEqual([])
    expect(getBlogPost('notes')).toMatchObject({ title: 'Edited', body: 'Private', date: '2025-04-01', featured: true })
    saveBlogPost({ originalSlug: 'notes', title: 'Edited', draft: false, featured: false, body: '' })
    expect(loadPost('notes', { dir })?.featured).toBe(false)
    expect(getBlogPost('notes')?.body).toBe('')
  })

  it('keeps commented draft flags private in the listing and editor', () => {
    writeFileSync(join(dir, 'notes.md'), '---\ntitle: Notes\ndate: 2025-04-01\ndraft: True # still editing\n---\nBody')
    expect(loadPosts({ dir })).toEqual([])
    expect(getBlogPost('notes')?.draft).toBe(true)
    saveBlogPost({ originalSlug: 'notes', title: 'Edited' })
    expect(readFileSync(join(dir, 'notes.md'), 'utf8')).toContain('draft: True # still editing')
    expect(loadPost('notes', { dir })).toBeNull()
  })

  it('does not publish undated notes during a title edit', () => {
    writeFileSync(join(dir, 'notes.md'), '---\ntitle: Notes\n---\nBody')
    saveBlogPost({ originalSlug: 'notes', title: 'Edited' })
    expect(getBlogPost('notes')?.date).toBe('')
    expect(loadPost('notes', { dir })).toBeNull()
  })

  it('keeps leading code-block indentation on repeated saves', () => {
    const body = '    const one = 1\n    const two = 2'
    saveBlogPost({ title: 'Code', body })
    saveBlogPost({ ...getBlogPost('code')!, originalSlug: 'code' })
    expect(getBlogPost('code')?.body).toBe(body)
    expect(loadPost('code', { dir })?.body).toBe(`\n${body}\n`)
  })

  it('rejects impossible publication dates without changing the original', () => {
    saveBlogPost({ title: 'Leap', date: '2024-02-29' })
    for (const date of ['2025-02-29', '2025-04-31', '2025-13-01'])
      expect(() => saveBlogPost({ originalSlug: 'leap', title: 'Leap', date })).toThrow(/date/i)
    expect(getBlogPost('leap')?.date).toBe('2024-02-29')
  })

  it('skips directories with a Markdown suffix in admin and public reads', () => {
    mkdirSync(join(dir, 'assets.md'))
    saveBlogPost({ title: 'Example' })
    expect(listBlogPosts().map(post => post.slug)).toEqual(['example'])
    expect(loadPosts({ dir }).map(post => post.slug)).toEqual(['example'])
    expect(getBlogPost('assets')).toBeNull()
    expect(loadPost('assets', { dir })).toBeNull()
  })

  it('generates a valid slug when truncation lands on a word separator', () => {
    const word = 'a'.repeat(79)
    expect(saveBlogPost({ title: `${word} more` }).slug).toBe(word)
  })
})
