import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Action } from '../src/action'
import { parseMakeApiKeyArgs, parseRevokeApiKeyArgs } from '../src/auth/api-key-options'
import { parseAuthClientArgs } from '../src/auth/client-options'
import { discoverPackages } from '../src/discover-packages'
import { parseStxComponentMeta } from '../src/helpers/component-meta'
import { DEFAULT_STX_LINT_CONFIG, runStxLint } from '../src/lint/stx-gate'
import {
  appStoreLocales,
  fitNotes,
  NO_VISIBLE_CHANGES,
  resolveNotes,
  testerNotes,
  writeWhatToTest,
} from '../src/release-notes'
import {
  buildRobotsTxt,
  createSiteSeoHandler,
  declaresNoindex,
  isDisallowedByRobots,
  isDynamicPath,
  isErrorViewPath,
  isNonPagePath,
  locPath,
  pathMatchesExclude,
  pathsMissingFromSitemap,
  requiresAuth,
  resolveSeoOrigin,
  sitemapLocs,
} from '../src/seo'
import {
  applyBunPinChanges,
  parseExactBunVersion,
  planBunPinChanges,
  resolveDependencyUpgradePlan,
  resolveLatestStableBunVersion,
} from '../src/upgrade/bun-pins'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Action class edge cases', () => {
  it('lazily resolves, caches, partially overrides, and resets dependencies', () => {
    let factoryCalls = 0
    const action = new Action({
      name: 'CreateOrder',
      model: { name: 'Order', table: 'orders' } as unknown as string,
      dependencies: () => {
        factoryCalls++
        return { db: `db-${factoryCalls}`, mailer: 'real-mailer' }
      },
      handle() {
        return { ok: true }
      },
    })

    expect(action.model).toBe('Order')
    expect(factoryCalls).toBe(0)
    expect(action.deps).toEqual({ db: 'db-1', mailer: 'real-mailer' })
    expect(action.deps).toEqual({ db: 'db-1', mailer: 'real-mailer' })
    expect(factoryCalls).toBe(1)

    action.overrideDependencies({ mailer: 'fake-mailer' })
    expect(action.deps).toEqual({ db: 'db-1', mailer: 'fake-mailer' })
    expect(factoryCalls).toBe(1)

    action.overrideDependencies({ cache: 'fake-cache' })
    expect(action.deps).toEqual({ db: 'db-1', mailer: 'fake-mailer', cache: 'fake-cache' })

    action.resetDependencies()
    expect(action.deps).toEqual({ db: 'db-2', mailer: 'real-mailer' })
    expect(factoryCalls).toBe(2)
  })

  it('returns an empty object for deps when no factory is declared', () => {
    const action = new Action({
      model: 'User',
      handle() {
        return null
      },
    })
    expect(action.model).toBe('User')
    expect(action.deps).toEqual({})
  })
})

describe('release-notes edge cases', () => {
  it('handles zero, negative, and 1-char limits in fitNotes and drops orphaned markdown headings', () => {
    expect(fitNotes('Features\n- One', 0)).toBe('')
    expect(fitNotes('Features\n- One', -10)).toBe('')
    expect(fitNotes('Features\n- One', Number.NaN)).toBe('')
    expect(fitNotes('Features\n- One', 1)).toBe('…')

    // Markdown mode has a blank line between heading and items; orphan **Fixes** heading must be dropped
    const md = [
      '**Features**',
      '',
      '- Add dark mode',
      '',
      '**Fixes**',
      '',
      '- Fix crash on startup when offline',
      '- Fix memory leak during sync',
    ].join('\n')

    // Pick a limit large enough to fit **Fixes** + blank line + suffix, but not the first Fix item
    const prefixUpToFixes = '**Features**\n\n- Add dark mode\n\n**Fixes**\n'
    const limit = prefixUpToFixes.length + '\n…and 2 more'.length + 2
    const fitted = fitNotes(md, limit)
    expect(fitted.length).toBeLessThanOrEqual(limit)
    expect(fitted).not.toContain('**Fixes**')
    expect(fitted).toContain('- Add dark mode')
    expect(fitted).toContain('…and 2 more')
  })

  it('normalizes breaking bang commits, deduplicates case-insensitively, and guards Object.prototype keys', () => {
    const notes = testerNotes([
      {
        hash: '1',
        shortHash: '1',
        message: 'feat(auth)!: require passkeys (#42)',
        type: 'misc',
        description: 'require passkeys',
        body: '',
        author: { name: 'Dev', email: 'd@e.com' },
        date: '2026-01-01',
        references: [],
        breaking: false,
      },
      {
        hash: '2',
        shortHash: '2',
        message: 'feat(auth): Require passkeys',
        type: 'feat',
        scope: 'auth',
        description: 'Require passkeys',
        body: '',
        author: { name: 'Dev', email: 'd@e.com' },
        date: '2026-01-01',
        references: [],
        breaking: false,
      },
      {
        hash: '3',
        shortHash: '3',
        message: 'constructor: initialize cache safely',
        type: 'constructor',
        description: 'initialize cache safely',
        body: '',
        author: { name: 'Dev', email: 'd@e.com' },
        date: '2026-01-01',
        references: [],
        breaking: false,
      },
    ], { types: ['feat', 'constructor', 'misc'] })

    expect(notes).toContain('Features\n- Require passkeys (auth)')
    expect(notes.match(/Require passkeys/gi)?.length).toBe(1)
    expect(notes).toContain('Misc\n- Initialize cache safely')
  })

  it('enforces priority order, mutual exclusion, locale mapping, and traversal protection', () => {
    const dir = makeTempDir('rn-')
    writeFileSync(join(dir, 'notes.txt'), '  From file  ')

    expect(() => resolveNotes({
      cwd: dir,
      flags: { notes: 'inline', notesFile: 'notes.txt' },
      generate: () => '',
    })).toThrow('not both')

    expect(() => resolveNotes({
      cwd: dir,
      flags: { notesFile: 'missing.txt' },
      generate: () => '',
    })).toThrow('does not exist')

    expect(resolveNotes({
      cwd: dir,
      flags: { notesFile: 'notes.txt' },
      env: { RELEASE_NOTES: 'from env' },
      generate: () => 'generated',
    })).toEqual({ text: 'From file', source: 'flag' })

    expect(resolveNotes({
      cwd: dir,
      env: {},
      generate: () => '   ',
    })).toEqual({ text: NO_VISIBLE_CHANGES, source: 'generated' })

    expect(appStoreLocales(['de', 'pt_BR', 'toString', 'EN'])).toEqual(['en-US', 'de-DE', 'pt-BR', 'tostring'])
    expect(() => writeWhatToTest(dir, 'ios', 'Hello', ['../../escape'])).toThrow('Invalid TestFlight locale')
  })
})

describe('seo edge cases', () => {
  it('ignores commented-out noindex/auth directives while preserving https:// URLs', () => {
    expect(declaresNoindex('<!-- <meta name="robots" content="noindex"> -->\n<a href="https://example.com">Hi</a>')).toBe(false)
    expect(declaresNoindex('{{-- const noindex = true --}}\n/* sitemap: false */\n// robots: "noindex"')).toBe(false)
    expect(declaresNoindex('<meta name="robots" content="noindex, nofollow">')).toBe(true)
    expect(declaresNoindex('const noindex: boolean = true')).toBe(true)
    expect(declaresNoindex('definePageMeta({ sitemap: false })')).toBe(true)

    expect(requiresAuth('// definePageMeta({ middleware: ["auth"] })')).toBe(false)
    expect(requiresAuth('definePageMeta({ middleware: ["guest", "auth"] })')).toBe(true)
    expect(requiresAuth('definePageMeta({ middleware: \'auth\' })')).toBe(true)
  })

  it('classifies error, non-page, dynamic, exclude, and robots rules safely (including repeated wildcards)', () => {
    expect(isErrorViewPath('/404')).toBe(true)
    expect(isErrorViewPath('/errors/custom')).toBe(true)
    expect(isErrorViewPath('/maintenance')).toBe(true)
    expect(isErrorViewPath('/pricing')).toBe(false)

    expect(isNonPagePath('/components/Button')).toBe(true)
    expect(isNonPagePath('/layouts-guide')).toBe(false)
    expect(isNonPagePath('/_internal/debug')).toBe(true)
    expect(isNonPagePath('/.hidden/page')).toBe(true)

    expect(isDynamicPath('/posts/[slug]')).toBe(true)
    expect(isDynamicPath('/[[lang]]/docs')).toBe(true)
    expect(isDynamicPath('/static')).toBe(false)

    expect(pathMatchesExclude('/admin', '/admin/')).toBe(true)
    expect(pathMatchesExclude('/admin/users', '/admin/')).toBe(true)
    expect(pathMatchesExclude('/administrator', '/admin/')).toBe(false)
    expect(pathMatchesExclude('/blog/2026', '/blog/*')).toBe(true)
    expect(pathMatchesExclude('/blog', '')).toBe(false)

    // RFC 9309 longest rule wins, Allow wins tie
    expect(isDisallowedByRobots('/api/public', { disallow: ['/api/'], allow: ['/api/public'] })).toBe(false)
    expect(isDisallowedByRobots('/api/secret', { disallow: ['/api/'], allow: ['/'] })).toBe(true)
    expect(isDisallowedByRobots('/exact', { disallow: ['/exact$'], allow: ['/exact$'] })).toBe(false)

    // Repeated wildcards must finish instantaneously (no ReDoS)
    const start = performance.now()
    expect(isDisallowedByRobots('/aaaaaaaaaaaaaaaaaaaaaaaaaaaa!', { disallow: ['/****a****a****a****a****b$'] })).toBe(false)
    expect(performance.now() - start).toBeLessThan(100)
  })

  it('unescapes XML entities in a single pass and normalizes trailing slashes in pathsMissingFromSitemap', () => {
    const xml = '<urlset><url><loc>https://example.com/search?a=1&amp;b=2&amp;lt;tag&amp;gt;</loc></url><url><loc>https://example.com/about/</loc></url></urlset>'
    const locs = sitemapLocs(xml)
    expect(locs[0]).toBe('https://example.com/search?a=1&b=2&lt;tag&gt;')
    expect(locs[1]).toBe('https://example.com/about/')

    // Trailing slash on generated entry must match trailing slash in handwritten XML
    expect(pathsMissingFromSitemap(xml, [{ loc: '/about/' }, { loc: '/contact/' }])).toEqual(['/contact'])
    expect(locPath('about')).toBe('/about')
    expect(locPath('https://example.com/docs/intro')).toBe('/docs/intro')
  })

  it('validates X-Forwarded-Host and serves HEAD/GET/POST correctly in createSiteSeoHandler', async () => {
    const reqSafe = new Request('http://localhost:3000/robots.txt', {
      headers: { 'x-forwarded-host': 'app.example.com:8443', 'x-forwarded-proto': 'https' },
    })
    expect(resolveSeoOrigin({ request: reqSafe })).toBe('https://app.example.com:8443')

    const reqEvil = new Request('http://localhost:3000/robots.txt', {
      headers: { 'x-forwarded-host': 'evil.com/injected', 'x-forwarded-proto': 'javascript' },
    })
    expect(resolveSeoOrigin({ request: reqEvil })).toBe('http://localhost:3000')

    const root = makeTempDir('seo-site-')
    mkdirSync(join(root, 'resources/views'), { recursive: true })
    writeFileSync(join(root, 'resources/views/index.stx'), '<h1>Home</h1>')

    const handler = createSiteSeoHandler({ root, appUrl: 'https://demo.example', cacheTtlMs: 5000 })
    expect(await handler(new Request('https://demo.example/robots.txt', { method: 'POST' }))).toBeNull()

    const headRes = await handler(new Request('https://demo.example/robots.txt', { method: 'HEAD' }))
    expect(headRes?.status).toBe(200)
    expect(await headRes?.text()).toBe('')

    const getRes = await handler(new Request('https://demo.example/robots.txt'))
    const text = await getRes?.text()
    expect(text).toContain('Sitemap: https://demo.example/sitemap.xml')
    expect(buildRobotsTxt({ origin: 'https://demo.example' })).toContain('Disallow: /api/')
  })
})

describe('auth CLI option parsers edge cases', () => {
  const now = new Date('2026-06-01T00:00:00Z')

  it('rejects 0 days, overflowing day counts, past dates, and publishable keys without origins', () => {
    expect(() => parseMakeApiKeyArgs(['--owner', 'Team:1', '--name', 'k', '--expires', '0'], now)).toThrow('at least 1 day')
    expect(() => parseMakeApiKeyArgs(['--owner', 'Team:1', '--name', 'k', '--expires', '99999999999999999'], now)).toThrow('too far')
    expect(() => parseMakeApiKeyArgs(['--owner', 'Team:1', '--name', 'k', '--expires', '2020-01-01'], now)).toThrow('in the past')
    expect(() => parseMakeApiKeyArgs(['--owner', 'Team:1', '--name', 'k', '--expires', 'not-a-date'], now)).toThrow('not "not-a-date"')
    expect(() => parseMakeApiKeyArgs(['--owner', 'Team:1', '--name', 'k', '--kind', 'publishable'], now)).toThrow('--origins')
    expect(() => parseMakeApiKeyArgs(['--owner', 'invalid', '--name', 'k'], now)).toThrow('Type:id')

    const parsed = parseMakeApiKeyArgs([
      '-o', 'User:42', '-n', 'CI key', '-k', 'publishable',
      '--origins=https://a.test, https://b.test', '-s', 'read,write', '-e', '7',
    ], now)
    expect(parsed.owner).toEqual({ type: 'User', id: '42' })
    expect(parsed.allowedOrigins).toEqual(['https://a.test', 'https://b.test'])
    expect(parsed.expiresAt?.toISOString()).toBe('2026-06-08T00:00:00.000Z')

    expect(parseRevokeApiKeyArgs(['--id=99'])).toBe(99)
    expect(parseRevokeApiKeyArgs(['17'])).toBe(17)
    expect(() => parseRevokeApiKeyArgs(['0'])).toThrow('numeric id')
    expect(() => parseRevokeApiKeyArgs(['--id', 'abc'])).toThrow('numeric id')
  })

  it('parses auth client flags with invalid owner and comma-separated lists', () => {
    const res = parseAuthClientArgs(['-n', 'Mobile', '-r', 'myapp://cb, http://localhost:3000/cb', '--public', '--owner', '-5', '--scopes=a, b'])
    expect(res).toEqual({
      name: 'Mobile',
      redirects: ['myapp://cb', 'http://localhost:3000/cb'],
      personal: false,
      password: false,
      provider: false,
      ownerId: null,
      type: 'public',
      scopes: ['a', 'b'],
      resources: [],
    })
  })
})

describe('upgrade bun-pins edge cases', () => {
  it('validates exact Bun semver and handles malformed release payloads', async () => {
    expect(parseExactBunVersion('v1.4.5')).toBe('1.4.5')
    expect(parseExactBunVersion('1.4.5-canary.1')).toBeNull()
    expect(parseExactBunVersion('^1.4.5')).toBeNull()
    expect(parseExactBunVersion('1.4.5; rm -rf /')).toBeNull()
    expect(parseExactBunVersion('')).toBeNull()

    await expect(resolveLatestStableBunVersion({
      fetchImpl: (async () => new Response('null', { status: 200 })) as unknown as typeof fetch,
    })).rejects.toThrow('Unexpected Bun release metadata')

    await expect(resolveLatestStableBunVersion({
      fetchImpl: (async () => new Response(JSON.stringify({ tag_name: 'bun-v1.5.0', prerelease: true }), { status: 200 })) as unknown as typeof fetch,
    })).rejects.toThrow('draft or prerelease')

    const latest = await resolveLatestStableBunVersion({
      fetchImpl: (async () => new Response(JSON.stringify({ tag_name: 'bun-v1.5.2', prerelease: false, draft: false }), { status: 200 })) as unknown as typeof fetch,
    })
    expect(latest).toBe('1.5.2')
  })

  it('plans and applies Bun pin changes while preserving prefixes and skipping malformed package.json', () => {
    const dir = makeTempDir('bun-pins-')
    writeFileSync(join(dir, '.bun-version'), '1.3.0\n')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', engines: { bun: '>=1.3.0' } }, null, 2))
    mkdirSync(join(dir, 'cloud'), { recursive: true })
    writeFileSync(join(dir, 'cloud/Dockerfile'), 'FROM oven/bun\nARG BUN_VERSION=1.3.0 # pinned\n')

    const dry = applyBunPinChanges(dir, '1.4.8', { dryRun: true })
    expect(dry).toHaveLength(3)
    expect(readFileSync(join(dir, '.bun-version'), 'utf8')).toBe('1.3.0\n')

    const applied = applyBunPinChanges(dir, '1.4.8')
    expect(applied).toHaveLength(3)
    expect(readFileSync(join(dir, '.bun-version'), 'utf8')).toBe('1.4.8\n')
    expect(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).engines.bun).toBe('>=1.4.8')
    expect(readFileSync(join(dir, 'cloud/Dockerfile'), 'utf8')).toContain('ARG BUN_VERSION=1.4.8 # pinned')
    expect(planBunPinChanges(dir, '1.4.8')).toEqual([])

    expect(resolveDependencyUpgradePlan(dir).installer).toBe('bun')
    writeFileSync(join(dir, 'pantry.lock'), '')
    expect(resolveDependencyUpgradePlan(dir).installer).toBe('pantry')
  })
})

describe('component-meta parser edge cases', () => {
  it('parses props after arrow functions, apostrophes in JSDoc, nested generics in withDefaults, and ignores commented slots', () => {
    const dir = makeTempDir('comp-meta-')
    const file = join(dir, 'Picker.stx')
    writeFileSync(file, `<script server>
interface Props {
  /** User's selection handler — don't mutate input */
  onSelect?: (item: string) => void
  /** Nested generic items */
  items: Array<string>
  /** Regular prop after arrow function */
  label?: string
  toString?: string
}
const props = withDefaults(defineProps<{ onSelect?: (item: string) => void; items: Array<string>; label?: string; toString?: string }>(), {
  label: 'Choose',
})
const emit = defineEmits<{
  'change': [value: string]
  close(reason: string): void
}>()
</script>
<div>
  <!-- <slot name="commented-out" /> -->
  <slot />
  <slot name="footer" />
</div>`)

    const meta = parseStxComponentMeta(file)
    expect(meta.props.map(p => p.name)).toEqual(['onSelect?', 'items', 'label?', 'toString?'])
    expect(meta.props.find(p => p.name === 'label?')?.default).toBe('\'Choose\'')
    expect(meta.props.find(p => p.name === 'toString?')?.default).toBe('unknown')
    expect(meta.events).toEqual([
      { name: 'change', type: 'value: string', description: '' },
      { name: 'close', type: 'reason: string', description: '' },
    ])
    expect(meta.slots.map(s => s.name)).toEqual(['default', 'footer'])
  })
})

describe('discover-packages and stx-gate edge cases', () => {
  it('prefers node_modules over pantry, records shadowed copy, honors dont-discover, and skips prototype-polluting names', async () => {
    const root = makeTempDir('disc-')
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      name: 'demo-app',
      dependencies: { 'pkg-a': '1.0.0', 'pkg-skip': '1.0.0' },
      stacks: { 'dont-discover': ['pkg-skip'] },
    }))
    mkdirSync(join(root, 'node_modules/pkg-a'), { recursive: true })
    writeFileSync(join(root, 'node_modules/pkg-a/package.json'), JSON.stringify({ name: 'pkg-a', stacks: { routes: ['routes.ts'] } }))
    mkdirSync(join(root, 'node_modules/pkg-skip'), { recursive: true })
    writeFileSync(join(root, 'node_modules/pkg-skip/package.json'), JSON.stringify({ name: 'pkg-skip', stacks: { routes: ['r.ts'] } }))
    mkdirSync(join(root, 'pantry/pkg-a'), { recursive: true })
    writeFileSync(join(root, 'pantry/pkg-a/package.json'), JSON.stringify({ name: 'pkg-a', stacks: { routes: ['old.ts'] } }))
    mkdirSync(join(root, 'pantry/evil'), { recursive: true })
    writeFileSync(join(root, 'pantry/evil/package.json'), JSON.stringify({ name: '__proto__', stacks: { routes: ['evil.ts'] } }))

    const manifest = await discoverPackages({ projectRoot: root, dryRun: true })
    expect(Object.keys(manifest.packages)).toEqual(['pkg-a'])
    expect(manifest.packages['pkg-a']?.root).toBe('node_modules/pkg-a')
    expect(manifest.shadowed).toEqual([{ name: 'pkg-a', used: 'node_modules/pkg-a', ignored: 'pantry/pkg-a' }])
    expect(({} as Record<string, unknown>).routes).toBeUndefined()
  })

  it('detects stx conformance violations, loosened baselines, and dist path leaks in runStxLint', async () => {
    const root = makeTempDir('stx-lint-')
    mkdirSync(join(root, 'resources/views'), { recursive: true })
    mkdirSync(join(root, 'dist/layouts'), { recursive: true })
    writeFileSync(join(root, 'resources/views/bad.stx'), [
      '<!DOCTYPE html>',
      '<style>.x { color: red }</style>',
      '<!-- <script>alert(1)</script> -->',
      '<div style="color:red"><a href="/about">About</a></div>',
      '<script>const s = "</script>"; setTimeout(() => {}, 10)</script>',
    ].join('\n'))
    writeFileSync(join(root, 'dist/index.html'), '<p>Error loading component at /Users/dev/app/foo.stx</p>')
    writeFileSync(join(root, 'dist/layouts/app.html'), '<html></html>')

    const report = await runStxLint({
      root,
      config: {
        ...DEFAULT_STX_LINT_CONFIG,
        baselines: { 'stx-config-keys': 5 },
      },
    })

    const byId = new Map(report.results.map(r => [r.id, r]))
    expect(report.distMissing).toBe(false)
    expect(byId.get('style-block')?.status).toBe('fail')
    expect(byId.get('doctype-no-nolayout')?.status).toBe('fail')
    expect(byId.get('script-tag-balance')?.status).toBe('fail')
    expect(byId.get('comment-landmine')?.status).toBe('fail')
    expect(byId.get('inline-style-attr')?.status).toBe('fail')
    expect(byId.get('plain-internal-anchor')?.status).toBe('fail')
    expect(byId.get('unmanaged-timer')?.status).toBe('fail')
    expect(byId.get('dist-component-error')?.status).toBe('fail')
    expect(byId.get('dist-path-leak')?.status).toBe('fail')
    expect(byId.get('dist-layout-published')?.status).toBe('fail')
    expect(byId.get('stx-config-keys')?.status).toBe('loosened')
  })

  it('ignores opening <script> tokens mentioned inside a script body comment', async () => {
    const root = makeTempDir('stx-gate-comment-')
    mkdirSync(join(root, 'resources/views'), { recursive: true })
    writeFileSync(join(root, 'resources/views/clean.stx'), [
      '<script client>',
      '// A plain <script> tag in a comment is inert HTML5 rawtext.',
      'const ok = true',
      '</script>',
    ].join('\n'))

    const report = await runStxLint({
      root,
      config: { ...DEFAULT_STX_LINT_CONFIG },
    })

    const byId = new Map(report.results.map(r => [r.id, r]))
    expect(byId.get('script-tag-balance')?.status).toBe('pass')
    expect(byId.get('script-tag-balance')?.count).toBe(0)
  })
})
