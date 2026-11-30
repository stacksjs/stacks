import { Action } from '@stacksjs/actions/runtime'
import { config } from '@stacksjs/config'
import { Post } from '@stacksjs/orm'
import { response } from '@stacksjs/router'

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function escapeCdata(value: string): string {
  return value.replace(/\]\]>/g, ']]]]><![CDATA[>')
}

function safeUtcDate(raw: unknown): string {
  const d = raw ? new Date(raw as string | number | Date) : new Date()
  return Number.isNaN(d.getTime()) ? new Date().toUTCString() : d.toUTCString()
}

export default new Action({
  name: 'RSS Feed',
  description: 'Generate RSS feed for blog posts',
  method: 'GET',
  async handle() {
    const allPosts = await Post.where('status', '=', 'published')
      .orderBy('published_at', 'desc')
      .take(20)
      .get()
    const siteUrl = String(config.app.url || 'https://example.com').replace(/\/+$/, '')
    const siteName = config.app.name || 'Stacks Blog'
    const siteDescription = config.app.description || 'A blog powered by Stacks'

    const rssItems = allPosts
      .slice(0, 20) // Limit to 20 most recent
      .map((post) => {
        const pubDate = safeUtcDate(post.published_at || post.created_at)
        const postUrl = `${siteUrl}/blog/${encodeURIComponent(String(post.id))}`

        return `
    <item>
      <title><![CDATA[${escapeCdata(String(post.title ?? ''))}]]></title>
      <link>${escapeXml(postUrl)}</link>
      <guid isPermaLink="true">${escapeXml(postUrl)}</guid>
      <description><![CDATA[${escapeCdata(String(post.excerpt || post.content?.substring(0, 200) || ''))}]]></description>
      <pubDate>${pubDate}</pubDate>
    </item>`
      })
      .join('\n')

    const rssFeed = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${escapeXml(siteName)}</title>
    <link>${escapeXml(siteUrl)}</link>
    <description>${escapeXml(siteDescription)}</description>
    <language>en-us</language>
    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
    <atom:link href="${escapeXml(`${siteUrl}/blog/feed.xml`)}" rel="self" type="application/rss+xml"/>
    ${rssItems}
  </channel>
</rss>`

    // `response.xml(content, status, headers)` — bun-router's positional
    // factory API. Sets `Content-Type: application/xml` for us. The
    // previous `response.send()` call doesn't exist on either the
    // bun-router or stacks-router factory and was silently 500'ing
    // every /blog/feed.xml hit.
    return response.xml(rssFeed, 200, {
      'Cache-Control': 'public, max-age=3600',
    })
  },
})
