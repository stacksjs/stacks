/**
 * Markdown blog admin.
 *
 * The public blog at `/blog` is BunPress + markdown (see `./blog.ts`): posts are
 * files in `content/blog/*.md` and git is the source of truth. This module is the
 * write side of that same store, so the dashboard can create, edit, publish, and
 * delete posts as files rather than as database rows.
 *
 * It deliberately shares the on-disk contract with `blog.ts`:
 *   - a post is `content/blog/<slug>.md`
 *   - frontmatter is single-line `key: value` (what `blog.ts` can parse)
 *   - a post needs `title` + `date` to be addressable
 *
 * `draft: true` keeps a post out of the public listing, feed, and sitemap while
 * leaving the file in place. Posts with no `draft` key are published, so every
 * post written before this module existed keeps rendering.
 */
import type { ResponseStatus } from '@stacksjs/router'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { parseFrontmatter, splitFrontmatter } from '@stacksjs/cms/blog'

/**
 * Where the posts live.
 *
 * `STACKS_BLOG_CONTENT_DIR` wins; otherwise `content/blog` under the current
 * working directory, which is the ordinary case.
 *
 * The override exists because cwd cannot isolate anything. This was a
 * module-level `const` joined to `process.cwd()`, and `tests/blog-admin.test.ts`
 * worked around that by chdir-ing into a temp directory BEFORE its import,
 * specifically to avoid touching the real `content/blog` — it says so in a
 * comment. That holds when the file runs alone. Run alongside other suites in
 * one `bun test` process, which is what a broad local run does, and
 * `process.chdir` is process-global: another file changes the cwd back and the
 * fixtures land in the actual blog. Observed as `content/blog/first.md` and
 * `dupe.md` left untracked in the repo, one `git add -A` from being published.
 *
 * Resolving lazily instead of at import does not fix it either — it just moves
 * which calls leak. An explicit override does, because it does not depend on
 * global state the test cannot own.
 */
function contentDir(): string {
  const override = process.env.STACKS_BLOG_CONTENT_DIR
  return override && override.trim() ? override : join(process.cwd(), 'content/blog')
}

/** Frontmatter keys we manage, in the order they are written to the file. */
const FIELD_ORDER = ['title', 'description', 'date', 'author', 'authorBio', 'poster', 'featured', 'draft'] as const

export interface BlogPost {
  slug: string
  title: string
  description: string
  date: string
  author: string
  authorBio: string
  poster: string
  featured: boolean
  draft: boolean
  /** Markdown body, without frontmatter. */
  body: string
  /** Derived, read-only. */
  wordCount: number
  readingTime: number
  updatedAt: string
}

export interface BlogPostInput {
  slug?: string
  /** Set when renaming an existing post's slug; the old file is removed. */
  originalSlug?: string
  title: string
  description?: string
  date?: string
  author?: string
  authorBio?: string
  poster?: string
  featured?: boolean
  draft?: boolean
  body?: string
}

export class BlogAdminError extends Error {
  constructor(message: string, readonly status: ResponseStatus = 422) {
    super(message)
    this.name = 'BlogAdminError'
  }
}

/**
 * Turn a title into a filename-safe slug.
 *
 * Kept intentionally strict (lowercase a-z, 0-9, single hyphens) because the
 * slug becomes both a filename and a public URL.
 */
export function slugify(input: string): string {
  return String(input)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-/, '')
    .slice(0, 80)
    .replace(/-$/, '')
}

/**
 * Reject anything that is not a plain slug before it reaches the filesystem.
 *
 * This is the only guard between an API caller and `join(contentDir(), slug)`, so
 * it refuses separators, traversal, and dotfiles outright rather than sanitising
 * them into something that merely looks safe.
 */
function assertSafeSlug(slug: string): string {
  if (!slug)
    throw new BlogAdminError('A slug is required.')

  if (slug.length > 80)
    throw new BlogAdminError('Slug cannot exceed 80 characters.')

  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug))
    throw new BlogAdminError(`Invalid slug "${slug}". Use lowercase letters, numbers, and hyphens.`)

  return slug
}

/**
 * Serialise one frontmatter value.
 *
 * The reader is a single-line parser, so a value containing a newline would
 * silently corrupt the file on the next read. Quote anything ambiguous and
 * refuse anything unrepresentable instead of writing a file we cannot parse back.
 */
function serialiseValue(key: string, value: string): string {
  if (/[\r\n]/.test(value))
    throw new BlogAdminError(`"${key}" cannot contain line breaks.`)

  // Quote when the value would otherwise be re-read as something else.
  const needsQuotes = /^["']|["']$|^\s|\s$|:\s/.test(value) || value === ''
  if (!needsQuotes)
    return value

  if (value.includes('"') && !value.includes('\''))
    return `'${value}'`

  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function toFileContents(post: BlogPost, original: string, previous: BlogPost | null): string {
  const { lines } = splitFrontmatter(original)
  const fm: string[] = []

  for (const key of FIELD_ORDER) {
    const raw = post[key]

    if (typeof raw === 'boolean') {
      const line = lines.findLast(line => line.slice(0, line.indexOf(':')).trim() === key)
      const comment = line?.match(/\s+#.*$/)?.[0]
      if (line && comment && previous?.[key] === raw)
        fm.push(line)
      else if (raw || comment)
        fm.push(`${key}: ${raw}${comment ?? ''}`)
      continue
    }

    const value = String(raw ?? '')
    if (!value)
      continue

    fm.push(`${key}: ${serialiseValue(key, value)}`)
  }

  // Keep unmanaged lines verbatim, including comments and YAML block lists.
  for (const line of lines) {
    const colon = line.indexOf(':')
    if (colon < 0 || !FIELD_ORDER.some(key => key === line.slice(0, colon).trim()))
      fm.push(line)
  }

  return `---\n${fm.join('\n')}\n---\n\n${post.body}\n`
}

// Drop separator lines, but keep the indentation of a leading code block.
function normalizeBody(body: string): string {
  return body.replace(/\r\n/g, '\n').replace(/^(?:[ \t]*\n)+/, '').trimEnd()
}

function readingTimeFor(body: string): { wordCount: number, readingTime: number } {
  const wordCount = body.split(/\s+/).filter(Boolean).length
  return { wordCount, readingTime: Math.max(1, Math.round(wordCount / 200)) }
}

function hydrate(slug: string, raw: string, updatedAt: string): BlogPost {
  const { data, body } = parseFrontmatter(raw)
  const { wordCount, readingTime } = readingTimeFor(body)

  return {
    slug,
    title: data.title ?? '',
    description: data.description ?? '',
    date: data.date ?? '',
    author: data.author ?? '',
    authorBio: data.authorBio ?? '',
    poster: data.poster ?? '',
    featured: data.featured === 'true',
    draft: data.draft === 'true',
    body: normalizeBody(body),
    wordCount,
    readingTime,
    updatedAt,
  }
}

function fileFor(slug: string): string {
  return join(contentDir(), `${assertSafeSlug(slug)}.md`)
}

/**
 * Every post on disk, newest first, drafts included.
 *
 * Unlike the public `listPosts` in `blog.ts` this does not require a `date`, so
 * a half-finished post still shows up in the dashboard instead of vanishing.
 */
export function listBlogPosts(): BlogPost[] {
  if (!existsSync(contentDir()))
    return []

  return readdirSync(contentDir())
    .filter(f => f.endsWith('.md') && !f.startsWith('.'))
    .flatMap((f) => {
      const path = join(contentDir(), f)
      const stat = statSync(path, { throwIfNoEntry: false })
      return stat?.isFile() ? [hydrate(f.replace(/\.md$/, ''), readFileSync(path, 'utf-8'), stat.mtime.toISOString())] : []
    })
    // A post needs a title to be a post. This skips prose docs that live
    // alongside the posts, matching what the public blog considers renderable.
    .filter(p => !!p.title)
    .sort((a, b) => {
      if (a.featured !== b.featured)
        return a.featured ? -1 : 1
      return (b.date || '').localeCompare(a.date || '')
    })
}

export function getBlogPost(slug: string): BlogPost | null {
  const file = fileFor(slug)
  const stat = statSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile())
    return null

  return hydrate(slug, readFileSync(file, 'utf-8'), stat.mtime.toISOString())
}

/**
 * Create or update a post file.
 *
 * Pass `originalSlug` to edit. Omitted fields keep their current values.
 * When renaming, the new file is written first, then the old one
 * is removed, so a failure mid-way leaves the original post intact.
 */
export function saveBlogPost(input: BlogPostInput): BlogPost {
  const title = String(input.title ?? '').trim()
  if (!title)
    throw new BlogAdminError('A title is required.')

  const slug = assertSafeSlug(String(input.slug ?? input.originalSlug ?? '').trim() || slugify(title))
  const originalSlug = input.originalSlug ? assertSafeSlug(input.originalSlug) : ''
  const isRename = !!originalSlug && originalSlug !== slug

  // Creating over an existing file, or renaming onto one, would silently
  // destroy a published post. Both are refused.
  if (existsSync(fileFor(slug)) && (!originalSlug || isRename))
    throw new BlogAdminError(`A post with the slug "${slug}" already exists.`, 409)

  if (originalSlug && !statSync(fileFor(originalSlug), { throwIfNoEntry: false })?.isFile())
    throw new BlogAdminError(`No post found with the slug "${originalSlug}".`, 404)

  const original = originalSlug ? readFileSync(fileFor(originalSlug), 'utf8') : ''
  const previous = originalSlug ? hydrate(originalSlug, original, '') : null
  // A file without a date is not a public post. Only new posts default to today.
  const date = String(input.date ?? previous?.date ?? '').trim() || (previous ? '' : new Date().toISOString().slice(0, 10))
  if (date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date))
      throw new BlogAdminError('Date must be in YYYY-MM-DD format.')

    const day = new Date(`${date}T00:00:00Z`)
    if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== date)
      throw new BlogAdminError('Date must be a valid calendar date.')
  }

  const body = normalizeBody(String(input.body ?? previous?.body ?? ''))
  if (Buffer.byteLength(body, 'utf-8') > 512 * 1024)
    throw new BlogAdminError('Post body must be 512 KB or smaller.', 422)
  const poster = String(input.poster ?? previous?.poster ?? '').trim()
  if (poster && !/^(?:https?:\/\/|\/(?!\/))/i.test(poster))
    throw new BlogAdminError('Poster URL must be an http(s) URL or site-relative path.', 422)
  const { wordCount, readingTime } = readingTimeFor(body)

  const post: BlogPost = {
    slug,
    title,
    description: String(input.description ?? previous?.description ?? '').trim(),
    date,
    author: String(input.author ?? previous?.author ?? '').trim(),
    authorBio: String(input.authorBio ?? previous?.authorBio ?? '').trim(),
    poster,
    featured: (input.featured ?? previous?.featured) === true,
    draft: (input.draft ?? previous?.draft) === true,
    body,
    wordCount,
    readingTime,
    updatedAt: new Date().toISOString(),
  }

  if (!existsSync(contentDir()))
    mkdirSync(contentDir(), { recursive: true })

  const target = fileFor(slug)
  const tempPath = `${target}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tempPath, toFileContents(post, original, previous), 'utf-8')
    renameSync(tempPath, target)
  }
  finally {
    if (existsSync(tempPath)) {
      try {
        unlinkSync(tempPath)
      }
      catch {}
    }
  }

  if (isRename)
    unlinkSync(fileFor(originalSlug))

  return post
}

export function deleteBlogPost(slug: string): boolean {
  const file = fileFor(slug)
  if (!statSync(file, { throwIfNoEntry: false })?.isFile())
    return false

  unlinkSync(file)

  return true
}
