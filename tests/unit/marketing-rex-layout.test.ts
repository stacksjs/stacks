/**
 * Regression contract for the Rex-style marketing home page:
 * server-side CLI and diff syntax highlighting, synchronized hero/scripting
 * scenes, reduced-motion guardrails, scroll-nav observer safety, and zero
 * em-dash / en-dash copy across all home sections.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { escapeHtml, highlightCli, highlightDiff } from '../../resources/data/highlight'
import { corePillars, dxPrimitives, heroScene, workflowHighlights } from '../../resources/data/home'
import { themeBootScript } from '../../resources/data/theme'

const root = join(import.meta.dir, '../..')
const homeTemplate = readFileSync(join(root, 'resources/views/index.stx'), 'utf8')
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
      ...heroScene.phoneEvents.map(event => event.detail),
      ...workflowHighlights.flatMap(card => [card.title, card.body, card.command]),
      ...dxPrimitives.flatMap(step => [step.title, step.command, step.paneTitle, ...step.lines.map(line => `${line.text} ${line.meta ?? ''}`)]),
      ...corePillars.flatMap(pillar => [pillar.title, pillar.text]),
      homeTemplate,
    ].join('\n')

    expect(visibleStrings).not.toMatch(/[\u2013\u2014]/)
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
    const body = themeBootScript.slice('<script>'.length, -'</script>'.length)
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
