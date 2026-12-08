import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { publicImageResolver } from '../src/article'
import { buildCmsRssFeed, createRedirect, resolveRedirectDetailed } from '../src/index'
import { getDb } from '../src/database'

// Minimal valid 1x1 PNG bytes
const TINY_PNG = Uint8Array.from([
  0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
  0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
  0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
  0x42, 0x60, 0x82,
])

const tempDirs: string[] = []
afterEach(async () => {
  for (const dir of tempDirs.splice(0))
    await rm(dir, { recursive: true, force: true })
})

describe('Wave 3 CMS hardening', () => {
  test('publicImageResolver blocks symlink escape outside publicDir (#207)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cms-w3-img-'))
    tempDirs.push(root)
    const publicDir = join(root, 'public')
    const secretDir = join(root, 'secret')
    await mkdir(publicDir, { recursive: true })
    await mkdir(secretDir, { recursive: true })

    await writeFile(join(publicDir, 'ok.png'), TINY_PNG)
    await writeFile(join(secretDir, 'outside.png'), TINY_PNG)
    await symlink(join(secretDir, 'outside.png'), join(publicDir, 'escape.png'))

    const resolve = publicImageResolver(publicDir)
    expect(resolve('/ok.png')).toEqual({ width: 1, height: 1 })
    expect(resolve('/escape.png')).toBeNull()
  })

  describe('database-backed CMS feed & redirect hardening', () => {
    beforeEach(async () => {
      const db = await getDb()
      try { await db.unsafe('PRAGMA foreign_keys = OFF').execute() }
      catch {}
      await db.unsafe('DROP TABLE IF EXISTS redirects').execute()
      await db.unsafe('DROP TABLE IF EXISTS posts').execute()
      await db.unsafe(`CREATE TABLE redirects (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        site_id INTEGER NOT NULL,
        from_path TEXT NOT NULL,
        to_path TEXT NOT NULL,
        status_code INTEGER DEFAULT 301,
        source TEXT DEFAULT 'manual',
        hits INTEGER DEFAULT 0,
        last_hit_at TEXT,
        created_at TEXT,
        updated_at TEXT
      )`).execute()
      await db.unsafe(`CREATE TABLE posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        site_id INTEGER,
        title TEXT NOT NULL,
        slug TEXT,
        content TEXT,
        excerpt TEXT,
        status TEXT DEFAULT 'draft',
        published_at TEXT,
        created_at TEXT,
        updated_at TEXT
      )`).execute()
    })

    test('resolveRedirectDetailed strips CR/LF from preserved query and blocks wildcard host hijacking (#221)', async () => {
      await createRedirect(1, {
        fromPath: '/old-page',
        toPath: '/new-page',
        statusCode: 301,
      })
      await createRedirect(1, {
        fromPath: '/ext/*',
        toPath: 'https://trusted.example.com/*',
        statusCode: 302,
      })

      const crlfRes = await resolveRedirectDetailed(1, '/old-page?a=1\r\nSet-Cookie: evil=1')
      expect(crlfRes).not.toBeNull()
      expect(crlfRes!.toPath).not.toContain('\r')
      expect(crlfRes!.toPath).not.toContain('\n')

      const okExt = await resolveRedirectDetailed(1, '/ext/docs/intro')
      expect(okExt?.toPath).toBe('https://trusted.example.com/docs/intro')

      const hijackExt = await resolveRedirectDetailed(1, '/ext/@evil.example/phish')
      expect(hijackExt).not.toBeNull()
      expect(new URL(hijackExt!.toPath).origin).toBe('https://trusted.example.com')
    })

    test('buildCmsRssFeed filters out future same-day SQL-formatted posts before LIMIT (#220)', async () => {
      const db = await getDb()
      const pastSql = '2025-01-01 00:00:00'
      const futureDate = new Date(Date.now() + 60 * 60 * 1000)
      const futureSql = futureDate.toISOString().replace('T', ' ').slice(0, 19)
      await db.insertInto('posts').values([
        {
          site_id: 1,
          title: 'Future Scheduled SQL Post',
          slug: 'future-post',
          excerpt: 'Not yet live',
          content: '<p>Future</p>',
          status: 'published',
          published_at: futureSql,
          created_at: pastSql,
          updated_at: pastSql,
        },
        {
          site_id: 1,
          title: 'Live Past Post',
          slug: 'live-post',
          excerpt: 'Live now',
          content: '<p>Live</p>',
          status: 'published',
          published_at: pastSql,
          created_at: pastSql,
          updated_at: pastSql,
        },
      ]).execute()

      const rss = await buildCmsRssFeed({
        siteId: 1,
        title: 'Test Feed',
        link: 'https://example.com',
        description: 'Test',
        limit: 1,
      })

      expect(rss).toContain('Live Past Post')
      expect(rss).not.toContain('Future Scheduled SQL Post')
    })
  })
})
