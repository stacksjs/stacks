import { describe, expect, it } from 'bun:test'
import { generateAtomFeed, generateRssFeed } from '../feeds'

describe('CMS feeds XML control-char stripping & HTML sanitization', () => {
  it('strips invalid XML 1.0 control characters in CDATA and sanitizes dangerous HTML in RSS and Atom', () => {
    const dirtyHtml = '<p>Hello\x00\x0B\x0C world</p><script>alert(1)</script><img src="https://example.com/a.png" onerror="alert(2)">'
    const rss = generateRssFeed({
      title: 'Blog',
      link: 'https://example.com',
      description: 'Posts',
      items: [{
        title: 'Post 1',
        link: 'https://example.com/posts/1',
        description: 'Summary',
        content: dirtyHtml,
      }],
    })
    expect(rss).not.toMatch(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/)
    expect(rss).not.toContain('<script>')
    expect(rss).not.toContain('onerror')
    expect(rss).toContain('<p>Hello world</p>')

    const atom = generateAtomFeed({
      title: 'Blog',
      link: 'https://example.com',
      items: [{
        title: 'Post 1',
        link: 'https://example.com/posts/1',
        content: dirtyHtml,
      }],
    })
    expect(atom).not.toMatch(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/)
    expect(atom).not.toContain('&lt;script&gt;')
    expect(atom).not.toContain('onerror')
  })
})
