import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let root: string
let previousCwd: string
let buildBlog: (options?: { outDir: string, baseUrl?: string }) => Promise<void>
let renderBlog: (req: Request) => Promise<Response | null>
let renderBlogFeed: (req: Request) => Promise<Response | null>

const POST = `---
title: "Release Dispatch"
description: "Shipping full-content feeds and auto-discovery."
date: 2026-12-03
author: Chris Breuer
tags:
  - macOS
  - Open Source
---

Welcome to our **first** dispatch.

![Overview screenshot](/images/overview.png)
`

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'stacks-blog-feeds-'))
  mkdirSync(join(root, 'content/blog'), { recursive: true })
  mkdirSync(join(root, 'config'), { recursive: true })
  writeFileSync(join(root, 'config/blog.ts'), `export default {
  title: 'Example Blog',
  description: 'Dispatches from Example.',
  author: 'Chris Breuer',
  url: 'https://example.app',
}\n`)
  writeFileSync(join(root, 'content/blog/release-dispatch.md'), POST)
  previousCwd = process.cwd()
  process.chdir(root)
  const mod = await import(`../src/blog.ts?blog-feeds=${Date.now()}`)
  buildBlog = mod.buildBlog
  renderBlog = mod.renderBlog
  renderBlogFeed = mod.renderBlogFeed
})

afterAll(() => {
  process.chdir(previousCwd)
  rmSync(root, { recursive: true, force: true })
})

describe('blog feeds and auto-discovery', () => {
  it('renders rich RSS 2.0 with content:encoded, categories, enclosure, and atom self link', async () => {
    const res = await renderBlogFeed(new Request('http://localhost/blog/feed.xml'))
    expect(res?.status).toBe(200)
    expect(res?.headers.get('content-type')).toContain('application/rss+xml')
    const xml = await res!.text()
    expect(xml).toContain('xmlns:atom="http://www.w3.org/2005/Atom"')
    expect(xml).toContain('xmlns:content="http://purl.org/rss/1.0/modules/content/"')
    expect(xml).toContain('<atom:link href="https://example.app/blog/feed.xml" rel="self" type="application/rss+xml"/>')
    expect(xml).toContain('<category>macOS</category>')
    expect(xml).toContain('<category>Open Source</category>')
    expect(xml).toContain('<enclosure url="https://example.app/images/overview.png" length="0" type="image/png"/>')
    expect(xml).toContain('<content:encoded><![CDATA[')
    expect(xml).toContain('src="https://example.app/images/overview.png"')
  })

  it('renders JSON Feed 1.1 at /blog/feed.json', async () => {
    const res = await renderBlogFeed(new Request('http://localhost/blog/feed.json'))
    expect(res?.status).toBe(200)
    expect(res?.headers.get('content-type')).toContain('application/feed+json')
    const feed = await res!.json() as any
    expect(feed.version).toBe('https://jsonfeed.org/version/1.1')
    expect(feed.title).toBe('Example Blog')
    expect(feed.home_page_url).toBe('https://example.app/blog')
    expect(feed.feed_url).toBe('https://example.app/blog/feed.json')
    expect(feed.items).toHaveLength(1)
    expect(feed.items[0].title).toBe('Release Dispatch')
    expect(feed.items[0].tags).toEqual(['macOS', 'Open Source'])
    expect(feed.items[0].image).toBe('https://example.app/images/overview.png')
    expect(feed.items[0].content_html).toContain('<strong>first</strong>')
  })

  it('keeps frontmatter out of feed content and serves the same post at its URL', async () => {
    const path = join(root, 'content/blog/boundary.md')
    writeFileSync(path, '\uFEFF--- \ntitle: Notes #1\ndate: 2025-04-01\ncustom: internal\n--- \nBody text')
    try {
      const feed = await renderBlogFeed(new Request('http://localhost/blog/feed.json'))
      const data = await feed!.json() as { items: { title: string, content_html: string }[] }
      const item = data.items.find(post => post.title === 'Notes #1')
      expect(item?.content_html).toContain('Body text')
      expect(item?.content_html).not.toContain('internal')
      const page = await renderBlog(new Request('http://localhost/blog/boundary'))
      expect(page?.status).toBe(200)
      expect(await page!.text()).toContain('<h1>Notes #1</h1>')
    }
    finally {
      rmSync(path)
    }
  })

  it('injects RSS and JSON Feed auto-discovery links into built blog pages and writes feed.json', async () => {
    const outDir = join(root, 'dist/blog')
    await buildBlog({ outDir, baseUrl: 'https://example.app' })
    const indexHtml = readFileSync(join(outDir, 'index.html'), 'utf8')
    const postHtml = readFileSync(join(outDir, 'release-dispatch/index.html'), 'utf8')
    expect(indexHtml).toContain('<link rel="alternate" type="application/rss+xml" title="Example Blog" href="https://example.app/blog/feed.xml">')
    expect(indexHtml).toContain('<link rel="alternate" type="application/feed+json" title="Example Blog (JSON)" href="https://example.app/blog/feed.json">')
    expect(postHtml).toContain('<link rel="alternate" type="application/rss+xml" title="Example Blog" href="https://example.app/blog/feed.xml">')
    const jsonFeed = JSON.parse(readFileSync(join(outDir, 'feed.json'), 'utf8'))
    expect(jsonFeed.items[0].url).toBe('https://example.app/blog/release-dispatch')
    const dynamicJson = await renderBlog(new Request('https://example.app/blog/feed.json'))
    expect(dynamicJson?.status).toBe(200)
  })
})
