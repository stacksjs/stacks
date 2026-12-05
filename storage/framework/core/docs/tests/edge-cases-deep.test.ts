import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openBrowserFilm, serveFilmStudio } from '../src/browser-film'
import { captureMaskCss } from '../src/capture-masks'
import { githubusercontentRegex, pwaFontsRegex, pwaFontStylesRegex } from '../src/meta'
import { discoverScreenshotModels, planScreenshotModels, screenshotFixturePath } from '../src/screenshot-models'
import { generatedScreensPage, renderScreensPage, validateScreenshotPublishing, writeScreensPage } from '../src/screenshot-publish'
import { discoverViews, screensFromViews } from '../src/screenshot-views'
import { validateScreenshotConfig } from '../src/screenshots'
import { portablePath, storyReportFailed } from '../src/stories'
import { browserStory, nativeStory } from '../src/story-drivers'
import { generateStyleGuide, styleGuideCssTokens } from '../src/style-guide'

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

describe('docs meta regex safety', () => {
  it('escapes literal dots so spoofed lookalike domains never match PWA regexes', () => {
    expect(pwaFontsRegex.test('https://fonts.googleapis.com/css2?family=Inter')).toBe(true)
    expect(pwaFontsRegex.test('https://fontsXgoogleapisXcom/css2')).toBe(false)
    expect(pwaFontStylesRegex.test('https://fonts.gstatic.com/s/a.woff2')).toBe(true)
    expect(pwaFontStylesRegex.test('https://fontsXgstaticXcom/s/a.woff2')).toBe(false)
    expect(githubusercontentRegex.test('https://raw.githubusercontent.com/org/repo/main/a.png')).toBe(true)
    expect(githubusercontentRegex.test('https://i.ibb.co/abc/img.png')).toBe(true)
    expect(githubusercontentRegex.test('https://iXibbXco/abc/img.png')).toBe(false)
    expect(githubusercontentRegex.test('https://rawXgithubusercontentXcom/org/a.png')).toBe(false)
  })
})

describe('capture-masks edge cases', () => {
  it('always masks password inputs even with empty selectors and includes custom selectors', () => {
    const emptyCss = captureMaskCss([])
    expect(emptyCss).toContain('input[type="password"]')
    expect(emptyCss).toContain('color: transparent !important')

    const customCss = captureMaskCss(['[data-secret]', '.api-key'])
    expect(customCss).toContain('input[type="password"],[data-secret],.api-key')
  })
})

describe('screenshot-models edge cases', () => {
  it('detects self-cycles, mutual cycles, blocked dependants, and external parents accurately', () => {
    const plan = planScreenshotModels({
      Root: { name: 'Root', attributes: { name: { required: true } } },
      SelfLoop: { name: 'SelfLoop', belongsTo: ['SelfLoop'] },
      A: { name: 'A', belongsTo: [{ model: 'B' }, 'ExternalGhost'] },
      B: { name: 'B', belongsTo: [{ name: 'A' }] },
      ChildOfCycle: { name: 'ChildOfCycle', belongsTo: ['A', 'Root'] },
    })

    expect(plan.creationOrder).toEqual(['Root'])
    expect(plan.cycles).toEqual(['A', 'B', 'SelfLoop'])
    expect(plan.blocked).toEqual(['ChildOfCycle'])
    expect(plan.externalParents).toEqual(['ExternalGhost'])
  })

  it('refuses sensitive route parameters, NaN/Infinity/empty fixtures, and ambiguous model routes', () => {
    const plan = planScreenshotModels({
      User: {
        name: 'User',
        primaryKey: 'uuid',
        traits: { useApi: { uri: '/users', routes: ['show'] } },
        attributes: {
          uuid: { required: true },
          email: { required: true },
          slug: { required: true },
          api_token: { required: true },
        },
      },
      Team: {
        name: 'Team',
        traits: { useApi: { uri: '/users' } },
        attributes: { id: { required: true } },
      },
    })

    // Ambiguous API URI without explicit model
    expect(() => screenshotFixturePath('/users/[id]', undefined, { User: { uuid: 'u1' } }, plan)).toThrow('explicit model')

    // Explicit model resolves custom primaryKey & URL-encodes Unicode/special chars
    expect(screenshotFixturePath('/users/[id]/[slug]', 'User', { User: { uuid: 'u/1?a=b', slug: 'café 🚀' } }, plan))
      .toBe('/users/u%2F1%3Fa%3Db/caf%C3%A9%20%F0%9F%9A%80')

    // Sensitive fields and token/secret/password parameter names are blocked
    expect(() => screenshotFixturePath('/users/[email]', 'User', { User: { email: 'a@b.com' } }, plan)).toThrow('sensitive route parameter')
    expect(() => screenshotFixturePath('/reset/:resetToken', 'User', { User: { resetToken: 'tok' } }, plan)).toThrow('sensitive route parameter')

    // Non-finite numbers and empty strings rejected
    expect(() => screenshotFixturePath('/users/[slug]', 'User', { User: { slug: Number.NaN } }, plan)).toThrow('has no slug')
    expect(() => screenshotFixturePath('/users/[slug]', 'User', { User: { slug: Number.POSITIVE_INFINITY } }, plan)).toThrow('has no slug')
    expect(() => screenshotFixturePath('/users/[slug]', 'User', { User: { slug: '' } }, plan)).toThrow('has no slug')

    // Static paths pass through untouched
    expect(screenshotFixturePath('/about', undefined, {}, plan)).toBe('/about')
  })

  it('rejects empty and escaping model directories in discoverScreenshotModels', async () => {
    const root = makeTempDir('models-')
    expect((await discoverScreenshotModels(root, false)).models).toEqual([])
    await expect(discoverScreenshotModels(root, { directory: '   ' })).rejects.toThrow('must not be empty')
    await expect(discoverScreenshotModels(root, { directory: '../outside' })).rejects.toThrow('inside the project')
    await expect(discoverScreenshotModels(root, { directory: '/etc' })).rejects.toThrow('inside the project')
  })
})

describe('screenshot-publish and screenshots validation edge cases', () => {
  it('blocks protocol-relative base URLs and parent traversal while allowing in-project ..name.md files', () => {
    const root = makeTempDir('pub-')
    const viewports = [{ name: 'desktop', width: 1440, height: 900 }]

    // Protocol-relative URL must be rejected
    expect(() => validateScreenshotPublishing(undefined, { page: 'docs/screens.md', base: '//evil.com' }, root, viewports)).toThrow('docs.base')
    expect(() => validateScreenshotPublishing(undefined, { page: 'docs/screens.md', base: '/screens/../evil' }, root, viewports)).toThrow('docs.base')
    expect(() => validateScreenshotPublishing(undefined, { page: '../escape.md', base: '/screens' }, root, viewports)).toThrow('docs.page')
    expect(() => validateScreenshotPublishing(undefined, { page: 'docs/screens.txt', base: '/screens' }, root, viewports)).toThrow('docs.page')

    // Valid in-project filename starting with '..' must be accepted
    expect(() => validateScreenshotPublishing(undefined, { page: '..screens.md', base: '/v1..2/screens' }, root, viewports)).not.toThrow()

    // Film bounds validation
    expect(() => validateScreenshotPublishing({ secondsPerScreen: 0.1 }, undefined, root, viewports)).toThrow('secondsPerScreen')
    expect(() => validateScreenshotPublishing({ secondsPerScreen: Number.NaN }, undefined, root, viewports)).toThrow('secondsPerScreen')
    expect(() => validateScreenshotPublishing({ fps: 0 }, undefined, root, viewports)).toThrow('film.fps')
    expect(() => validateScreenshotPublishing({ fps: 12.5 }, undefined, root, viewports)).toThrow('film.fps')
    expect(() => validateScreenshotPublishing({ viewports: ['unknown'] }, undefined, root, viewports)).toThrow('Unknown film viewport')
  })

  it('escapes HTML and markdown metacharacters in renderScreensPage and refuses to overwrite hand-written files', async () => {
    const root = makeTempDir('screens-page-')
    const report = {
      generatorVersion: '1.0.0',
      inventory: [
        { id: 'home', title: 'Home <script> & *bold*', path: '/', sources: [] },
        { id: 'skipped', title: 'Secret | Admin', path: '/admin/[id]', sources: [], skip: 'Needs [seed]' },
      ],
      results: [
        {
          id: 'home',
          profile: 'admin<1>',
          viewport: { name: 'desktop', width: 1440, height: 900 },
          title: 'Home <script> & *bold*',
          description: 'Line 1\nLine 2 [link]',
          path: '/',
          status: 'captured' as const,
          file: 'home/admin-desktop.png',
        },
      ],
      films: [{ viewport: 'desktop', file: 'film-desktop.mp4', sha256: 'abc', screens: 1, seconds: 2 }],
    }

    const md = renderScreensPage(report, { page: 'docs/screens.md', base: '/screens/', title: 'App <Screens>' })
    expect(md).toContain(generatedScreensPage)
    expect(md).toContain('# App &lt;Screens&gt;')
    expect(md).toContain('signed in as admin&lt;1&gt;')
    expect(md).toContain('Line 1 Line 2 \\[link\\]')
    expect(md).toContain('src="/screens/film-desktop.mp4"')
    expect(md).toContain('## Not pictured')

    // Refuses to overwrite hand-written file
    const pagePath = join(root, 'docs/screens.md')
    mkdirSync(join(root, 'docs'), { recursive: true })
    writeFileSync(pagePath, '# Hand written page\n')
    await expect(writeScreensPage(root, report, { page: 'docs/screens.md', base: '/screens' })).rejects.toThrow('hand-written')

    // Refuses to overwrite symlink
    rmSync(pagePath)
    const target = join(root, 'target.md')
    writeFileSync(target, `${generatedScreensPage}\n`)
    symlinkSync(target, pagePath)
    await expect(writeScreensPage(root, report, { page: 'docs/screens.md', base: '/screens' })).rejects.toThrow('hand-written')
  })

  it('validates Windows reserved screen IDs, credentials in baseUrl, and boundary dimensions in validateScreenshotConfig', async () => {
    const root = makeTempDir('sc-cfg-')
    const basePage = { id: 'home', title: 'Home', path: '/', description: 'Home screen', waitFor: 'body' }

    await expect(validateScreenshotConfig({ baseUrl: 'http://user:pass@localhost:3000', outDir: 'out', pages: [basePage] }, root)).rejects.toThrow('baseUrl')
    await expect(validateScreenshotConfig({ baseUrl: 'ftp://localhost:3000', outDir: 'out', pages: [basePage] }, root)).rejects.toThrow('baseUrl')
    await expect(validateScreenshotConfig({ baseUrl: 'http://localhost:3000', outDir: 'out', pages: [{ ...basePage, id: 'CON' }] }, root)).rejects.toThrow('invalid screen id')
    await expect(validateScreenshotConfig({ baseUrl: 'http://localhost:3000', outDir: 'out', pages: [{ ...basePage, id: 'home.' }] }, root)).rejects.toThrow('invalid screen id')
    await expect(validateScreenshotConfig({ baseUrl: 'http://localhost:3000', outDir: 'out', pages: [{ ...basePage, path: 'https://evil.example/x' }] }, root)).rejects.toThrow('origin')
    await expect(validateScreenshotConfig({ baseUrl: 'http://localhost:3000', outDir: 'out', pages: [basePage], viewports: [{ name: 'tiny', width: 199, height: 800 }] }, root)).rejects.toThrow('Viewports')
    await expect(validateScreenshotConfig({ baseUrl: 'http://localhost:3000', outDir: 'out', pages: [basePage], retries: 4 }, root)).rejects.toThrow('retries')
    await expect(validateScreenshotConfig({ baseUrl: 'http://localhost:3000', outDir: 'out', pages: [basePage], timeoutMs: 50 }, root)).rejects.toThrow('timeoutMs')

    // In-project source starting with '..' must be allowed while '../outside' is rejected
    writeFileSync(join(root, '..valid.stx'), '<div>ok</div>')
    await expect(validateScreenshotConfig({
      baseUrl: 'http://localhost:3000',
      outDir: 'out',
      pages: [{ ...basePage, sources: ['..valid.stx'] }],
    }, root)).resolves.toBeUndefined()

    await expect(validateScreenshotConfig({
      baseUrl: 'http://localhost:3000',
      outDir: 'out',
      pages: [{ ...basePage, sources: ['../outside.stx'] }],
    }, root)).rejects.toThrow('inside the project')
  })
})

describe('screenshot-views edge cases', () => {
  it('parses attributed <title> tags, layouts, dynamic skips, strict mode, and unknown route rules', () => {
    const root = makeTempDir('views-')
    mkdirSync(join(root, 'resources/views/users'), { recursive: true })
    writeFileSync(join(root, 'resources/views/index.stx'), '@extends(\'layouts/app\')\n<title lang="en">Welcome Home</title><h1>Hi</h1>')
    writeFileSync(join(root, 'resources/views/users/[id].stx'), '<main>User</main>')

    const views = discoverViews({ root })
    expect(views.map(v => v.route)).toEqual(['/', '/users/[id]'])
    expect(views[0]?.title).toBe('Welcome Home')
    expect(views[0]?.layout).toBe('layouts/app')
    expect(views[1]?.dynamic).toBe(true)
    expect(views[1]?.title).toBe('Users / by id')

    // Default marks dynamic route as skipped with explanation
    const pages = screensFromViews({ root })
    expect(pages.find(p => p.id === 'users-id')?.skip).toContain('Needs a seeded example')

    // Strict mode throws on unresolved dynamic route
    expect(() => screensFromViews({ root, strict: true })).toThrow('Dynamic view needs a concrete path')

    // Unknown route in routes rule throws
    expect(() => screensFromViews({ root, routes: { '/does-not-exist': false } })).toThrow('view that does not exist')
  })
})

describe('stories, story-drivers, and browser-film edge cases', () => {
  it('handles portablePath with ..filename inside root vs ../outside and storyReportFailed filters', () => {
    const root = '/tmp/project-root'
    expect(portablePath(root, '/tmp/project-root/docs/stories')).toBe('docs/stories')
    expect(portablePath(root, '/tmp/project-root/..stories')).toBe('..stories')
    expect(portablePath(root, '/tmp/outside/stories')).toBe('/tmp/outside/stories')
    expect(portablePath(root, root)).toBe(root)

    const report = {
      results: [
        { id: 'login', title: 'Login', platform: 'browser' as const, status: 'passed' as const, scenes: [] },
        { id: 'checkout', title: 'Checkout', platform: 'browser' as const, status: 'not-run' as const, scenes: [] },
      ],
    }
    expect(storyReportFailed(report)).toBe(true)
    expect(storyReportFailed(report, { only: ['login'] })).toBe(false)
    expect(storyReportFailed(report, { only: ['checkout'] })).toBe(true)
    expect(storyReportFailed(report, { only: ['login'], check: true })).toBe(true)
  })

  it('validates browserStory, nativeStory, openBrowserFilm, and serveFilmStudio inputs', async () => {
    expect(() => browserStory({ baseUrl: 'http://user:pass@localhost:3000' })).toThrow('without credentials')
    expect(() => browserStory({ baseUrl: 'http://localhost:3000', cursor: { color: 'red' } })).toThrow('hex color')
    expect(() => browserStory({ baseUrl: 'http://localhost:3000', cursor: { size: Number.NaN } })).toThrow('cursor size')

    expect(() => nativeStory({ platform: 'ios', device: 'not-a-uuid', input: { tap: async () => {} } })).toThrow('simulator UUID')
    expect(() => nativeStory({ platform: 'ios', device: '12345678-1234-1234-1234-1234567890ab' })).toThrow('input adapter')
    expect(() => nativeStory({ platform: 'android', device: 'bad-serial' })).toThrow('emulator serial')
    expect(() => nativeStory({ platform: 'android', device: 'emulator-5554', tapColor: '#fff' })).toThrow('hex color')

    const noopEval = async () => true
    await expect(openBrowserFilm(noopEval, { fps: 0 })).rejects.toThrow('integer from 1 to 60')
    await expect(openBrowserFilm(noopEval, { fps: 12, width: Number.NaN })).rejects.toThrow('Film width')
    await expect(openBrowserFilm(noopEval, { fps: 12, height: -10 })).rejects.toThrow('Film height')
    await expect(openBrowserFilm(noopEval, { fps: 12, bitrate: -1 })).rejects.toThrow('Film bitrate')

    const studio = serveFilmStudio({})
    try {
      const res = await fetch(`${studio.url}toString`)
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('text/html')
    }
    finally {
      studio.stop()
    }
  })
})

describe('style-guide edge cases', () => {
  it('strips CSS comments so commented-out blocks and tokens are never extracted', () => {
    const css = `
      /* :root { --fake: #000; } */
      :root {
        /* --commented-out: #ff0000; */
        --primary: #2563eb /* brand blue */;
        --radius: 8px
      }
    `
    expect(styleGuideCssTokens(css)).toEqual([
      { name: '--primary', value: '#2563eb' },
      { name: '--radius', value: '8px' },
    ])
  })

  it('extracts indented defineProps interfaces and prevents </style> breakout in preview HTML', async () => {
    const root = makeTempDir('sg-edge-')
    mkdirSync(join(root, 'resources/components'), { recursive: true })
    writeFileSync(join(root, 'resources/components/Card.stx'), `<script>
  interface Props {
    /** Card heading. */
    heading?: string
    count: number
  }
  const { heading = 'Hi' } = defineProps<Props>()
</script>
<section>{{ heading }}</section>`)
    writeFileSync(join(root, 'resources/components/Card.story.stx'), `<Story title="Card" component="app/Card">
  <Variant title="Basic"><Card heading="Test" /></Variant>
</Story>`)

    await generateStyleGuide({
      brand: {
        name: 'Acme',
        accent: '#123456',
        font: 'Inter</style><script>alert(1)</script>',
        background: '#fff;</style><script>alert(2)</script>',
      },
      sources: [{ id: 'app', directory: 'resources/components' }],
      styles: { utilities: false },
    }, { root })

    const catalog = JSON.parse(readFileSync(join(root, 'docs/public/style-guide/generated/catalog.json'), 'utf8'))
    expect(catalog.components[0].props).toEqual([
      { name: 'count', type: 'number', description: 'Required.' },
      { name: 'heading', type: 'string', description: 'Optional. Card heading.' },
    ])

    const foundations = readFileSync(join(root, 'docs/public/style-guide/generated/foundations.html'), 'utf8')
    expect(foundations).not.toContain('<script>alert(')
    expect(foundations).not.toContain('</style><script>')
  })
})
