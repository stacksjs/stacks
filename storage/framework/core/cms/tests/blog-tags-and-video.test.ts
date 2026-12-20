import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  adjacentPosts,
  collectTagCounts,
  filterPostsByTag,
  loadPost,
  loadPosts,
  normalizeTag,
  parseFrontmatter,
  renderPostBody,
  tagsOf,
  tagSlug,
} from '../src/blog'
import { renderSafeMarkdown } from '../src/markdown'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeBlogDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-blog-tags-'))
  tempDirs.push(dir)
  for (const [name, content] of Object.entries(files))
    writeFileSync(join(dir, name), content, 'utf8')
  return dir
}

describe('blog tags and navigation helpers', () => {
  it('parses inline, bracketed, and YAML block list tags without duplicates', () => {
    const blockYaml = `---
title: Santa Barbara
date: 2026-12-12
tags:
  - Trail Running
  - "Personal"
  - trail running
category: Running
---
Body text.`

    const parsed = parseFrontmatter(blockYaml)
    expect(parsed.data.tags).toBe('Trail Running, Personal, trail running')
    expect(tagsOf(parsed.data)).toEqual(['Trail Running', 'Personal', 'Running'])
    expect(tagsOf({ tags: '["Stacks", "TypeScript", "stacks"]' })).toEqual(['Stacks', 'TypeScript'])
    expect(tagsOf({ tags: ['Bun', 'bun', 'CLI'] })).toEqual(['Bun', 'CLI'])
    expect(normalizeTag('  Trail   Running ')).toBe('trail running')
    expect(tagSlug('Trail Running!')).toBe('trail-running')
  })

  it('slugs accented and non-Latin tags without collisions or empty slugs', () => {
    expect(tagSlug('Café')).toBe('cafe')
    expect(tagSlug('Café')).not.toBe(tagSlug('Caf'))
    expect(tagSlug('日本語')).toBe('日本語')
    expect(tagSlug('Привет мир')).toBe('привет-мир')
    // ASCII tags keep the slugs they had, so existing tag URLs still resolve.
    expect(tagSlug('Node.js')).toBe('node-js')
    expect(tagSlug("Don't Stop")).toBe('don-t-stop')
  })

  it('loads tags on posts, aggregates tag counts, filters by label or slug, and resolves neighbours', () => {
    const dir = makeBlogDir({
      'newest.md': `---
title: Newest Run
date: 2026-12-12
tags:
  - Trail Running
  - Personal
---
Hello coast.`,
      'middle.md': `---
title: Stacks CLI
date: 2026-11-01
tags: [Stacks, Engineering]
---
Hello Stacks.`,
      'oldest.md': `---
title: Early Notes
date: 2026-10-01
tags: trail running, Stacks
---
Hello mountains.`,
    })

    const posts = loadPosts({ dir })
    expect(posts.map(p => p.slug)).toEqual(['newest', 'middle', 'oldest'])
    expect(posts[0]?.tags).toEqual(['Trail Running', 'Personal'])

    const single = loadPost('newest', { dir })
    expect(single?.tags).toEqual(['Trail Running', 'Personal'])

    expect(collectTagCounts(posts)).toEqual([
      { tag: 'Stacks', slug: 'stacks', count: 2 },
      { tag: 'Trail Running', slug: 'trail-running', count: 2 },
      { tag: 'Engineering', slug: 'engineering', count: 1 },
      { tag: 'Personal', slug: 'personal', count: 1 },
    ])

    expect(filterPostsByTag(posts, 'trail-running').map(p => p.slug)).toEqual(['newest', 'oldest'])
    expect(filterPostsByTag(posts, 'Trail Running').map(p => p.slug)).toEqual(['newest', 'oldest'])
    expect(filterPostsByTag(posts, '').map(p => p.slug)).toEqual(['newest', 'middle', 'oldest'])

    expect(adjacentPosts(posts, 'middle')).toEqual({
      previous: posts[2]!,
      next: posts[0]!,
    })
    expect(adjacentPosts(posts, 'newest')).toEqual({
      previous: posts[1]!,
      next: null,
    })
    expect(adjacentPosts(posts, 'missing')).toEqual({ previous: null, next: null })
  })
})

describe('safe embedded video figures in markdown', () => {
  it('reconstructs allowlisted video figures when allowVideos is enabled', () => {
    const md = `Before the clip.

<figure class="post-video" onclick="alert(1)">
  <video controls poster="/images/poster.webp" onerror="alert(2)">
    <source src="/videos/clip.mp4" type="video/mp4">
  </video>
  <figcaption>Sunset clip <script>alert(3)</script></figcaption>
</figure>

After the clip.`

    const defaultHtml = renderSafeMarkdown(md)
    expect(defaultHtml).toContain('&lt;figure')
    expect(defaultHtml).not.toContain('<video')

    const videoHtml = renderSafeMarkdown(md, { allowVideos: true })
    expect(videoHtml).toContain('<figure class="post-video"><video controls playsinline preload="metadata" poster="/images/poster.webp"><source src="/videos/clip.mp4" type="video/mp4"></video><figcaption>Sunset clip alert(3)</figcaption></figure>')
    expect(videoHtml).not.toContain('onclick')
    expect(videoHtml).not.toContain('onerror')
    expect(videoHtml).not.toContain('<script>')

    const postHtml = renderPostBody(md)
    expect(postHtml).toContain('<figure class="post-video">')
    expect(postHtml).toContain('<source src="/videos/clip.mp4" type="video/mp4">')
  })

  it('rejects unsafe video URLs and never unescapes video figures inside fenced code blocks', () => {
    const md = `<figure class="post-video">
  <video><source src="javascript:alert(1)" type="video/mp4"></video>
</figure>

\`\`\`html
<figure class="post-video">
  <video><source src="/videos/example.mp4" type="video/mp4"></video>
</figure>
\`\`\``

    const html = renderSafeMarkdown(md, { allowVideos: true })
    expect(html).not.toContain('<video')
    expect(html).not.toContain('javascript:alert(1)"')
    expect(html).toContain('&lt;figure class=&quot;post-video&quot;&gt;')
  })
})
