import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { CSSGenerator, defaultConfig } from '@stacksjs/ts-css/engine'
import {
  INTERACTION_CSS,
  INTERACTION_SHORTCUTS,
  INTERACTIVE,
  interactionPreflight,
  interactionShortcuts,
} from '../../storage/framework/defaults/styles/interaction'
import cssConfig from '../../config/css'

describe('shared interaction preflight and link shortcuts (#3788)', () => {
  test('declares --t-interactive on html (never :root) and uses zero-specificity :where() transitions', () => {
    expect(INTERACTION_CSS).toContain('html { --t-interactive: 150ms ease-in-out; }')
    expect(INTERACTION_CSS).not.toContain(':root')
    expect(INTERACTION_CSS).toContain(`:where(${INTERACTIVE}) {`)
    expect(INTERACTION_CSS).toContain('transition-duration: 150ms;')
    expect(INTERACTION_CSS).toContain('transition-timing-function: ease-in-out;')

    // Only paint and transform-composition properties may transition - never layout properties or all.
    const propMatch = INTERACTION_CSS.match(/transition-property:\s*([^;]+);/)
    expect(propMatch?.[1]).toBeDefined()
    const props = propMatch![1]!.split(',').map(p => p.trim())
    expect(props).not.toContain('width')
    expect(props).not.toContain('height')
    expect(props).not.toContain('all')
    expect(props).toContain('color')
    expect(props).toContain('background-color')
    expect(props).toContain('translate')
    expect(props).toContain('scale')
  })

  test('guards arrow nudge behind prefers-reduced-motion: no-preference while keeping colour fades under reduce', () => {
    const noPrefBlock = INTERACTION_CSS.match(/@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{([\s\S]*?)\n\}/)
    expect(noPrefBlock?.[1]).toContain('translate: 2px 0;')
    expect(noPrefBlock?.[1]).toContain('i-hugeicons-arrow-right')
    expect(noPrefBlock?.[1]).toContain('i-hugeicons-arrow-up-right')
    expect(noPrefBlock?.[1]).toContain('i-hugeicons-link-forward')

    // Ensure translate: 2px 0 does not appear outside the no-preference media block.
    const outsideNoPref = INTERACTION_CSS.replace(noPrefBlock![0], '')
    expect(outsideNoPref).not.toContain('translate: 2px 0')

    const reduceBlock = INTERACTION_CSS.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n\}/)
    expect(reduceBlock?.[1]).toContain('transition-property: color, background-color, border-color, opacity, box-shadow, text-decoration-color;')
    expect(reduceBlock?.[1]).not.toContain('translate')
    expect(reduceBlock?.[1]).not.toContain('scale')
  })

  test('provides default :focus-visible ring with --focus-ring override and disabled guards', () => {
    expect(INTERACTION_CSS).toContain(`:where(${INTERACTIVE}, input, select, textarea):focus-visible`)
    expect(INTERACTION_CSS).toContain('outline: 2px solid var(--focus-ring, var(--accent, currentColor));')
    expect(INTERACTION_CSS).toContain('outline-offset: 2px;')
    expect(INTERACTION_CSS).toContain(':is(:disabled, [aria-disabled="true"]) { cursor: not-allowed; }')
    expect(INTERACTION_CSS).toContain('translate: none !important;')
    expect(INTERACTION_CSS).toContain('scale: none !important;')
    expect(INTERACTION_CSS).toContain('filter: none !important;')
    expect(interactionPreflight.getCSS()).toBe(INTERACTION_CSS)
  })

  test('exports link-underline, link-quiet, and link-fade shortcuts and compiles through ts-css CSSGenerator', () => {
    expect(interactionShortcuts).toBe(INTERACTION_SHORTCUTS)
    expect(Object.keys(INTERACTION_SHORTCUTS).sort()).toEqual(['link-fade', 'link-quiet', 'link-underline'])

    // Verify config/css.ts registers both interactionPreflight and INTERACTION_SHORTCUTS out of the box.
    expect(cssConfig.preflights).toContain(interactionPreflight)
    expect(cssConfig.shortcuts).toMatchObject(INTERACTION_SHORTCUTS)

    const generator = new CSSGenerator({
      ...defaultConfig,
      preflights: cssConfig.preflights,
      shortcuts: cssConfig.shortcuts,
    })
    generator.generateBatch(['link-underline', 'link-quiet', 'link-fade'])
    const css = generator.toCSS(true, false)

    expect(css).toContain('--t-interactive: 150ms ease-in-out')
    expect(css).toContain('prefers-reduced-motion: no-preference')
    expect(css).toContain('prefers-reduced-motion: reduce')
    expect(css).toContain('.link-underline')
    expect(css).toContain('.link-quiet')
    expect(css).toContain('.link-fade')
  })

  test('@stacksjs/defaults exports ./styles/interaction with and without .ts extension', () => {
    const manifest = JSON.parse(readFileSync(resolve('storage/framework/core/defaults/package.json'), 'utf8')) as {
      exports: Record<string, string>
    }
    expect(manifest.exports['./styles/interaction']).toBe('./styles/interaction.ts')
    expect(manifest.exports['./styles/interaction.ts']).toBe('./styles/interaction.ts')
  })
})
