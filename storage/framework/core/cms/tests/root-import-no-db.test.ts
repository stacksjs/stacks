import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

const repoRoot = join(import.meta.dir, '../../../../..')
const cmsSrcRoot = join(import.meta.dir, '../src')

describe('@stacksjs/cms root import does not eagerly initialize the database (#3710)', () => {
  it('contains no static value imports of @stacksjs/database, @stacksjs/orm, @stacksjs/sites, or @stacksjs/slug', () => {
    const transpiler = new Bun.Transpiler({ loader: 'ts' })
    const forbidden = new Set([
      '@stacksjs/database',
      '@stacksjs/database/runtime',
      '@stacksjs/orm',
      '@stacksjs/sites',
      '@stacksjs/slug',
    ])

    const violations: string[] = []
    for (const file of new Bun.Glob('**/*.ts').scanSync({ cwd: cmsSrcRoot })) {
      if (file.startsWith('tests/'))
        continue
      const source = readFileSync(join(cmsSrcRoot, file), 'utf8')
      for (const dep of transpiler.scanImports(source)) {
        if (dep.kind === 'import-statement' && forbidden.has(dep.path))
          violations.push(`${file}: static import "${dep.path}"`)
      }
    }

    expect(violations).toEqual([])
  })

  it('loads zero database/orm modules and executes pure exports in a clean subprocess', async () => {
    const script = `
      const cms = await import('@stacksjs/cms')
      const before = Object.keys(require.cache)
      const forbidden = before.filter(k => /\\/core\\/(database|orm|sites|slug)\\//.test(k) || /bun-query-builder/.test(k))

      // Exercise pure exports from the root barrel without any DB configuration.
      cms.registerDefaultBlocks()
      const valid = await cms.validateBlocks([{ type: 'hero', props: { heading: 'Hello' } }])
      const html = cms.renderSafeMarkdown('# Title\\n\\n[link](https://example.com)')
      const safe = cms.sanitizeRichText('<p>ok</p><script>alert(1)</script>')
      const rss = cms.generateRssFeed({
        title: 'Blog',
        link: 'https://example.com',
        description: 'Demo',
        items: [{ title: 'One', link: 'https://example.com/one' }],
      })
      const path = cms.normalizePath('//about/')
      const prefixed = cms.cmsTable('posts', { tablePrefix: 'cms_' })
      const pagesEnabled = cms.cmsSubsystem('pages', { enabled: true, posts: false })
      const postsEnabled = cms.cmsSubsystem('posts', { enabled: true, posts: false })

      const after = Object.keys(require.cache)
      const forbiddenAfter = after.filter(k => /\\/core\\/(database|orm|sites|slug)\\//.test(k) || /bun-query-builder/.test(k))

      console.log(JSON.stringify({
        forbidden,
        forbiddenAfter,
        validOk: valid.ok,
        hasHeading: html.includes('<h1'),
        strippedScript: !safe.includes('<script'),
        hasRss: rss.includes('<rss'),
        path,
        prefixed,
        pagesEnabled,
        postsEnabled,
      }))
    `

    const proc = Bun.spawn([process.execPath, '--no-env-file', '-e', script], {
      cwd: repoRoot,
      env: {
        ...process.env,
        // Intentionally point at an unreachable postgres host to prove nothing connects.
        DB_CONNECTION: 'postgres',
        DB_HOST: '127.0.0.1',
        DB_PORT: '1',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])

    expect(exitCode, stderr).toBe(0)
    const jsonLine = stdout.trim().split('\n').at(-1) ?? ''
    const payload = JSON.parse(jsonLine) as Record<string, unknown>

    expect(payload.forbidden).toEqual([])
    expect(payload.forbiddenAfter).toEqual([])
    expect(payload.validOk).toBe(true)
    expect(payload.hasHeading).toBe(true)
    expect(payload.strippedScript).toBe(true)
    expect(payload.hasRss).toBe(true)
    expect(payload.path).toBe('/about')
    expect(payload.prefixed).toBe('cms_posts')
    expect(payload.pagesEnabled).toBe(true)
    expect(payload.postsEnabled).toBe(false)
  }, 30_000)
})
