/**
 * Regression contract for the Rex-style marketing home page:
 * server-side CLI and diff syntax highlighting, synchronized hero/scripting
 * scenes, reduced-motion guardrails, scroll-nav observer safety, and zero
 * em-dash / en-dash copy across all home sections.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { escapeHtml, formatInlineCode, highlightCli, highlightDiff } from '../../resources/data/highlight'
import { adminShowcase, corePillars, dxPrimitives, heroInstallers, heroScene, roadToV1, workflowHighlights } from '../../resources/data/home'
import { hubJsonLd } from '../../resources/data/schema'
import { themeBootScript } from '../../resources/data/theme'

const root = join(import.meta.dir, '../..')
const homeTemplate = readFileSync(join(root, 'resources/views/index.stx'), 'utf8')
const navPartial = readFileSync(join(root, 'resources/partials/marketing-nav.stx'), 'utf8')
const headPartial = readFileSync(join(root, 'resources/partials/marketing-head.stx'), 'utf8')
const homeCss = readFileSync(join(root, 'public/assets/styles/home.css'), 'utf8')
const marketingCss = readFileSync(join(root, 'public/assets/styles/marketing.css'), 'utf8')

describe('CLI and diff syntax highlighting', () => {
  test('highlightCli escapes HTML and wraps binaries, subcommands, flags, and operators', () => {
    const html = highlightCli('buddy security:scan --fail-on high && buddy deploy')

    expect(html).toContain('<span class="tok-cmd">buddy</span>')
    expect(html).toContain('<span class="tok-fn">security:scan</span>')
    expect(html).toContain('<span class="tok-flag">--fail-on</span>')
    expect(html).toContain('<span class="tok-op">&amp;&amp;</span>')
    expect(escapeHtml('<script>alert(1)</script>')).toBe('&lt;script&gt;alert(1)&lt;/script&gt;')
  })

  test('formatInlineCode wraps commands, flags, paths, routes, backticks, and escapes HTML', () => {
    const woo = formatInlineCode(
      'buddy commerce:import https://your-store.com --from woocommerce brings the catalog across, and --customers --orders bring customers. Run it with --dry-run first.',
    )

    expect(woo).toContain('<code class="inline-code">buddy commerce:import https://your-store.com <span class="inline-code-seg">--from</span> woocommerce</code> brings')
    expect(woo).toContain('<code class="inline-code inline-code--nowrap">--customers</code> <code class="inline-code inline-code--nowrap">--orders</code>')
    expect(woo).toContain('<code class="inline-code inline-code--nowrap">--dry-run</code> first.')

    const routesAndPaths = formatInlineCode(
      'Redirect /product/ and /product-category/ while keeping config/cloud.ts. Call defineModel() with useApi and `cd my-app && buddy dev`.',
    )
    expect(routesAndPaths).toContain('<code class="inline-code inline-code--nowrap">/product/</code>')
    expect(routesAndPaths).toContain('<code class="inline-code inline-code--nowrap">/product-category/</code>')
    expect(routesAndPaths).toContain('<code class="inline-code inline-code--nowrap">config/cloud.ts</code>.')
    expect(routesAndPaths).toContain('<code class="inline-code inline-code--nowrap">defineModel()</code>')
    expect(routesAndPaths).toContain('<code class="inline-code inline-code--nowrap">useApi</code>')
    expect(routesAndPaths).toContain('<code class="inline-code">cd my-app &amp;&amp; buddy dev</code>.')

    const noFalsePositives = formatInlineCode('buddy new gives you an app, buddy make:* writes files, and <script>x</script> stays escaped.')
    expect(noFalsePositives).toContain('<code class="inline-code inline-code--nowrap">buddy new</code> gives')
    expect(noFalsePositives).toContain('<code class="inline-code inline-code--nowrap">buddy make:*</code> writes')
    expect(noFalsePositives).toContain('&lt;script&gt;x&lt;/script&gt;')
    expect(noFalsePositives).not.toContain('<script>')
  })

  test('marketing views wire formatInlineCode and command-strip scopes its $ prompt', () => {
    const themeCss = readFileSync(join(root, 'public/assets/styles/theme.css'), 'utf8')
    const viewPaths = [
      'resources/views/index.stx',
      'resources/views/compare/index.stx',
      'resources/views/compare/[slug].stx',
      'resources/views/features/index.stx',
      'resources/views/features/[slug].stx',
      'resources/views/use-cases/index.stx',
      'resources/views/use-cases/[slug].stx',
    ]

    for (const rel of viewPaths) {
      const src = readFileSync(join(root, rel), 'utf8')
      expect(src).toContain('formatInlineCode')
    }

    expect(themeCss).toContain('.inline-code {')
    expect(themeCss).toContain('.inline-code--nowrap')
    expect(marketingCss).toContain('.command-strip .command-line > span:first-child::before')
    expect(marketingCss).not.toContain('.command-strip span::before')
  })

  test('highlightDiff renders line numbers, +/- markers, and highlighted code inside rows', () => {
    const html = highlightDiff([
      { line: 18, kind: 'ctx', code: 'async handle() {' },
      { line: 19, kind: 'del', code: '  return false' },
      { line: 20, kind: 'add', code: '  return true' },
    ])

    expect(html).toContain('diff-row--ctx')
    expect(html).toContain('diff-row--del')
    expect(html).toContain('diff-row--add')
    expect(html).toContain('<span class="diff-num">19</span><span class="diff-sign">-</span>')
    expect(html).toContain('<span class="diff-num">20</span><span class="diff-sign">+</span>')
    expect(html).toContain('<span class="tok-key">return</span> <span class="tok-bool">true</span>')
  })
})

describe('Rex-style home scene data and template contracts', () => {
  test('defines synchronized hero events, 3 workflow cards, 6 scripting steps, and 8 pillars', () => {
    expect(heroScene.agentEvents.some(event => event.kind === 'prompt')).toBe(true)
    expect(heroScene.agentEvents.some(event => event.kind === 'diff' && (event.diff?.length ?? 0) > 0)).toBe(true)
    expect(heroScene.devPane.length).toBeGreaterThanOrEqual(4)
    expect(heroScene.deployPane.length).toBeGreaterThanOrEqual(3)
    expect(heroScene.phoneEvents.length).toBeGreaterThanOrEqual(4)
    expect(workflowHighlights).toHaveLength(3)
    expect(dxPrimitives).toHaveLength(6)
    expect(corePillars).toHaveLength(8)
  })

  test('contains zero em-dashes or en-dashes in user-visible home copy and template', () => {
    const visibleStrings = [
      ...heroScene.agentEvents.flatMap(event => [event.text ?? '', event.label ?? '', event.detail ?? '']),
      ...heroScene.devPane.map(line => line.text),
      ...heroScene.deployPane.map(line => line.text),
      ...heroScene.phoneEvents.flatMap(event => [event.label ?? '', event.detail]),
      ...heroInstallers.flatMap(item => [item.label, item.command, item.note]),
      ...workflowHighlights.flatMap(card => [card.title, card.body, card.command]),
      ...dxPrimitives.flatMap(step => [step.title, step.command, step.paneTitle, ...step.lines.map(line => `${line.text} ${line.meta ?? ''}`)]),
      ...corePillars.flatMap(pillar => [pillar.title, pillar.text]),
      adminShowcase.title,
      adminShowcase.subtitle,
      adminShowcase.themeNote,
      adminShowcase.lightAlt,
      adminShowcase.darkAlt,
      ...adminShowcase.highlights.flatMap(item => [item.title, item.text]),
      roadToV1.badge,
      roadToV1.title,
      roadToV1.subtitle,
      ...roadToV1.milestones.flatMap(item => [item.status, item.title, item.text]),
      homeTemplate,
      navPartial,
    ].join('\n')

    expect(visibleStrings).not.toMatch(/[\u2013\u2014]/)
  })

  test('clearly communicates pre-release status, 1.0 roadmap, and accurate hero APIs', () => {
    expect(navPartial).toContain('Pre-release')
    expect(homeTemplate).toContain('Pre-release')
    expect(homeTemplate).toContain('1.0 coming soon')
    expect(homeTemplate).toContain('/blog/the-road-to-v1')
    expect(homeTemplate).toContain('id="roadmap"')
    expect(roadToV1.milestones).toHaveLength(4)

    const heroAgentText = JSON.stringify(heroScene.agentEvents)
    expect(heroAgentText).toContain('config/payment.ts')
    expect(heroAgentText).toContain('paymentDriver()')
    expect(heroAgentText).toContain('orders.placeOrder')
    expect(homeTemplate).toContain('450+ skills')
  })

  test('ships real light and dark Stacks Admin Panel screenshots and zero-JS theme switcher', () => {
    expect(existsSync(join(root, 'public', adminShowcase.lightImage))).toBe(true)
    expect(existsSync(join(root, 'public', adminShowcase.darkImage))).toBe(true)
    expect(adminShowcase.width).toBeGreaterThan(0)
    expect(adminShowcase.height).toBeGreaterThan(0)
    expect(adminShowcase.highlights).toHaveLength(4)

    expect(homeTemplate).toContain('id="admin-panel"')
    expect(homeTemplate).toContain('name="admin-theme"')
    expect(homeTemplate).toContain('id="admin-theme-light"')
    expect(homeTemplate).toContain('id="admin-theme-dark"')
  })

  test('keeps dark-gradient bento copy readable by ordering gradient text overrides after base .bento-cell p', () => {
    const baseParagraph = homeCss.indexOf('.bento-cell p {')
    const gradientParagraph = homeCss.indexOf('.bento-cell.bento-cell--gradient p {')

    expect(baseParagraph).toBeGreaterThan(-1)
    expect(gradientParagraph).toBeGreaterThan(baseParagraph)
  })

  test('highlights all-in-one tagline and exposes bunx, npx, and panx installers above the fold', () => {
    expect(homeTemplate).toContain('<mark class="hero-highlight">all-in-one</mark>')
    expect(heroInstallers.map(item => item.label)).toEqual(['bunx', 'npx', 'panx'])
    expect(heroInstallers.find(item => item.label === 'bunx')?.command).toBe('bunx @stacksjs/buddy new my-app')
    expect(heroInstallers.find(item => item.label === 'npx')?.command).toBe('npx @stacksjs/buddy new my-app')
    expect(heroInstallers.find(item => item.label === 'npx')?.note).toContain('Pantry')
    expect(homeTemplate).toContain('name="hero-install-runner"')
  })

  test('preserves Lighthouse accessibility invariants and responsive admin srcset', () => {
    expect(homeTemplate).not.toMatch(/<label[^>]*aria-label=/)
    expect(homeTemplate).not.toContain('role="tablist"')
    expect(existsSync(join(root, 'public/images/screenshots/admin-studio-light-680.webp'))).toBe(true)
    expect(existsSync(join(root, 'public/images/screenshots/admin-studio-dark-680.webp'))).toBe(true)
    expect(homeTemplate).toContain('admin-studio-light-680.webp 680w')
    expect(homeTemplate).toContain('admin-studio-dark-680.webp 680w')
  })

  test('ships a 1200x630 Open Graph PNG and complete OG and Twitter metadata', () => {
    const png = readFileSync(join(root, 'public/images/og-image.png'))
    expect(png.readUInt32BE(16)).toBe(1200)
    expect(png.readUInt32BE(20)).toBe(630)

    expect(headPartial).toContain('assetUrl(\'/images/og-image.png\')')
    expect(headPartial).toContain('og:locale')
    expect(headPartial).toContain('og:image:secure_url')
    expect(headPartial).toContain('og:image:type')
    expect(headPartial).toContain('content="630"')
    expect(headPartial).toContain('twitter:image:alt')
    expect(headPartial).toContain('/site.webmanifest')

    const manifest = JSON.parse(readFileSync(join(root, 'public/site.webmanifest'), 'utf8'))
    expect(manifest.name).toBe('Stacks')
    expect(manifest.icons.length).toBeGreaterThanOrEqual(2)
  })

  test('ships zero-JS category filters on /compare, hub ItemList JSON-LD, and dashboard feature preview', () => {
    const compareView = readFileSync(join(root, 'resources/views/compare/index.stx'), 'utf8')
    const dashboardFeatureView = readFileSync(join(root, 'resources/views/features/[slug].stx'), 'utf8')
    const installSwitcher = readFileSync(join(root, 'resources/partials/marketing-install-switcher.stx'), 'utf8')

    expect(compareView).toContain('name="compare-filter"')
    expect(compareView).toContain('data-group=')
    expect(compareView).toContain('All-in-one framework (Pre-release)')
    expect(compareView).toContain('hubJsonLd(')
    expect(dashboardFeatureView).toContain('feature.slug === \'dashboard\'')
    expect(dashboardFeatureView).toContain('adminShowcase.lightImage')
    expect(installSwitcher).toContain('name="cta-install-runner"')

    const hub = JSON.parse(hubJsonLd([{ name: 'Compare', path: '/compare' }], 'Stacks framework comparisons', [{ name: 'Stacks vs Laravel', path: '/compare/laravel' }]))
    expect(hub['@graph'].map((node: { '@type': string }) => node['@type'])).toEqual(['BreadcrumbList', 'ItemList'])
  })

  test('wires zero-JS interactive controls and reduced-motion guardrails', () => {
    expect(homeTemplate).toContain('data-home-bento="true"')
    expect(homeTemplate).toContain('id="hero-pause"')
    expect(homeTemplate).toContain('name="code-tab"')
    expect(homeTemplate).toContain('name="target-tab"')
    expect(homeTemplate).toContain('name="dx-step"')

    expect(homeCss).toContain('@media (prefers-reduced-motion: reduce)')
    expect(homeCss).toContain('.term-type')
    expect(homeCss).toContain('.term-line')
    expect(homeCss).toContain('animation-play-state: paused')
    expect(marketingCss).toContain('.diff-row--add')
    expect(marketingCss).toContain('.tok-cmd')
  })

  test('themeBootScript toggles home nav visibility via IntersectionObserver', () => {
    const body = themeBootScript.slice('<script stx-inline>'.length, -'</script>'.length)
    const attributes: Record<string, string> = {}
    let observerCallback: ((entries: Array<{ isIntersecting: boolean }>) => void) | undefined
    const heroNode = { nodeName: 'SECTION' }

    class MockIntersectionObserver {
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
        observerCallback = cb
      }

      observe(target: unknown): void {
        expect(target).toBe(heroNode)
      }
    }

    const document = {
      readyState: 'complete',
      body: { getAttribute: (name: string) => (name === 'data-home-bento' ? 'true' : null) },
      documentElement: {
        setAttribute: (name: string, value: string) => { attributes[name] = value },
        getAttribute: (name: string) => attributes[name] ?? null,
      },
      querySelector: (selector: string) => (selector === '.home-hero' ? heroNode : null),
      querySelectorAll: () => [],
      addEventListener: () => {},
    }

    // eslint-disable-next-line no-new-func
    new Function('window', 'document', 'location', 'localStorage', 'matchMedia', 'IntersectionObserver', body)(
      {},
      document,
      { search: '' },
      { getItem: () => null, setItem: () => {} },
      () => ({ matches: true }),
      MockIntersectionObserver,
    )

    expect(attributes['data-home-nav']).toBe('ready')
    expect(attributes['data-home-nav-visible']).toBe('false')

    observerCallback?.([{ isIntersecting: false }])
    expect(attributes['data-home-nav-visible']).toBe('true')

    observerCallback?.([{ isIntersecting: true }])
    expect(attributes['data-home-nav-visible']).toBe('false')
  })
})
