import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { PickierClient } from '../../storage/framework/defaults/ide/vscode/src/pickier'

const ROOT = resolve(import.meta.dir, '../..')

describe('wave 2 VS Code IDE, Forum, JSON-LD, and STX hygiene (#178, #179, #193, #198, #200)', () => {
  test('#178 & #193: VS Code extension passes env secrets over stdin, sanitizes execFile errors, and disposes terminal endListener', () => {
    const extSrc = readFileSync(resolve(ROOT, 'storage/framework/defaults/ide/vscode/src/extension.ts'), 'utf8')
    expect(extSrc).toContain('child.stdin.end(stdin)')
    expect(extSrc).toContain('child.stdin.on(\'error\', () => {})')
    expect(extSrc).toContain('lines.close()')
    expect(extSrc).toContain('child.kill(\'SIGKILL\')')

    const stacksSrc = readFileSync(resolve(ROOT, 'storage/framework/defaults/ide/vscode/src/stacks.ts'), 'utf8')
    expect(stacksSrc).toContain('endListener?: vscode.Disposable')
    expect(stacksSrc).toContain('devRun?.endListener?.dispose()')
  })

  test('#179: PickierClient resolves waiting readyWaiters on dispose() and enforces per-request timeout', async () => {
    let killed = false
    const client = new PickierClient(
      '/tmp/fake',
      () => ({
        write: () => {},
        onLine: () => {},
        onExit: () => {},
        kill: () => { killed = true },
      }),
      () => {},
    )
    const pendingReq = client.request('lint', '/tmp/fake/a.ts', 'const x = 1', 500)
    client.dispose()
    expect(killed).toBe(true)
    expect(await pendingReq).toBeUndefined()

    // Also test timeout when worker is ready but never responds to a request
    let lineHandler: ((line: string) => void) | undefined
    const client2 = new PickierClient(
      '/tmp/fake',
      () => ({
        write: () => {},
        onLine: (cb) => { lineHandler = cb },
        onExit: () => {},
        kill: () => {},
      }),
      () => {},
    )
    const timedReq = client2.request('lint', '/tmp/fake/b.ts', 'const y = 2', 30)
    lineHandler?.(JSON.stringify({ ready: true, version: '1.0.0' }))
    expect(await timedReq).toBeUndefined()
    client2.dispose()
  })

  test('#198: Forum components remove href=# stubs and add type=button; JSON-LD escapes <, >, &', () => {
    const forumLayout = readFileSync(resolve(ROOT, 'storage/framework/defaults/resources/components/Forum/ForumLayout.stx'), 'utf8')
    expect(forumLayout).toContain('href="/login"')
    expect(forumLayout).not.toContain('href="#"')

    const forumPagination = readFileSync(resolve(ROOT, 'storage/framework/defaults/resources/components/Forum/ForumPagination.stx'), 'utf8')
    expect(forumPagination).not.toContain('href="#"')
    expect(forumPagination).toContain('aria-label="Pagination"')

    const forumPost = readFileSync(resolve(ROOT, 'storage/framework/defaults/resources/components/Forum/ForumPost.stx'), 'utf8')
    expect(forumPost).not.toMatch(/<button(?![^>]*\btype=)/)

    const marketingHead = readFileSync(resolve(ROOT, 'resources/partials/marketing-head.stx'), 'utf8')
    expect(marketingHead).toContain('\\u003c')
    const blogSlug = readFileSync(resolve(ROOT, 'resources/views/blog/[slug].stx'), 'utf8')
    expect(blogSlug).toContain('\\u003c')
  })

  test('#200: target="_blank" anchors carry rel="noopener noreferrer" and CMS rich-text/columns blocks sanitize HTML', () => {
    const files = [
      'storage/framework/defaults/resources/components/Docs/Demo/Hero.stx',
      'storage/framework/defaults/resources/components/Dashboard/Ci/CiRunHistoryDrawer.stx',
      'storage/framework/defaults/resources/components/Dashboard/Ci/CiDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Content/BlogDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Content/PostsDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Library/PackagesDashboard.stx',
      'storage/framework/defaults/resources/components/Marketing/MarketingFooter.stx',
    ]
    for (const relPath of files) {
      const content = readFileSync(resolve(ROOT, relPath), 'utf8')
      const blankMatches = content.match(/target="_blank"[\s\S]{0,120}/g) ?? []
      expect(blankMatches.length).toBeGreaterThan(0)
      for (const snippet of blankMatches) {
        expect(snippet).toContain('noopener noreferrer')
      }
    }

    const richText = readFileSync(resolve(ROOT, 'storage/framework/defaults/resources/views/cms/blocks/rich-text.stx'), 'utf8')
    expect(richText).toContain('sanitizeRichText')
    const columns = readFileSync(resolve(ROOT, 'storage/framework/defaults/resources/views/cms/blocks/columns.stx'), 'utf8')
    expect(columns).toContain('sanitizeRichText')
  })
})
