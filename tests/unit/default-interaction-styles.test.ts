import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { CSSGenerator, defaultConfig } from '@stacksjs/ts-css/engine'
import { buttonVariantClasses } from '../../storage/framework/defaults/functions/dashboard-button'

const read = (path: string) => readFileSync(resolve(path), 'utf8')

// Class sorting can move utilities around. They must still apply to the same element.
function hasInteractionClasses(source: string, transition?: string): boolean {
  const required = ['duration-150', 'ease-in-out', 'motion-reduce:transition-none']
  if (transition)
    required.push(transition)

  return Array.from(source.matchAll(/\sclass="([^"]*)"/g)).some(([, value = '']) => {
    const classes = new Set(value.split(/\s+/))
    return required.every(token => classes.has(token))
  })
}

describe('default 150ms button, link, tab, and nav micro-interaction contracts', () => {
  test('design-tokens.css defines 150ms ease-in-out interaction tokens with reduced-motion and disabled guards', () => {
    const css = read('storage/framework/defaults/styles/design-tokens.css')
    expect(css).toContain('--transition-interaction: 150ms;')
    expect(css).toContain('--ease-interaction: ease-in-out;')
    expect(css).toContain('transition-duration: var(--transition-interaction);')
    expect(css).toContain('transition-timing-function: var(--ease-interaction);')
    expect(css).toContain('.active-scale:not(:disabled, [aria-disabled="true"]):active')
    expect(css).toContain('@media (prefers-reduced-motion: reduce)')
    expect(css).toContain('--transition-interaction: 0ms;')
  })

  test('dashboard-theme.css applies 150ms ease-in-out interactions, tactile active press, disabled suppression, and reduced motion', () => {
    const css = read('storage/framework/defaults/styles/dashboard-theme.css')
    expect(css).toContain('--dashboard-motion-interaction: 150ms;')
    expect(css).toContain('--dashboard-motion-ease-in-out: ease-in-out;')
    expect(css).toContain('transition-duration: var(--dashboard-motion-interaction);')
    expect(css).toContain('transition-timing-function: var(--dashboard-motion-ease-in-out);')
    expect(css).toContain('[role="tab"]')
    expect(css).toContain('[data-dashboard-button]:not(:disabled, [aria-disabled="true"], [data-dashboard-button="bare"]):active')
    expect(css).toContain('cursor: not-allowed !important;')
    expect(css).toContain('transform: none !important;')
    expect(css).toContain(':not(:disabled, [aria-disabled="true"]):hover')
    expect(css).toContain('--dashboard-motion-interaction: 0s;')
  })

  test('canonical Button, Tabs, DropdownItem, QuickLinks, and AuthCard keep smooth 150ms ease-in-out and tactile states', () => {
    const button = read('storage/framework/defaults/resources/components/Dashboard/UI/Button.stx')
    expect(button).toContain('duration-150 ease-in-out motion-reduce:transition-none')
    expect(button).toContain('disabled:active:scale-100 aria-disabled:active:scale-100 motion-reduce:active:scale-100')
    expect(button).toContain('focus-visible:ring-2')

    // Ghost and outline buttons must provide real surface tint + foreground feedback (never bare border-only snaps).
    expect(buttonVariantClasses.ghost).toContain('hover:text-neutral-900')
    expect(buttonVariantClasses.ghost).toContain('hover:bg-black/6')
    expect(buttonVariantClasses.ghost).toContain('active:bg-black/12')
    expect(buttonVariantClasses.outline).toContain('hover:bg-black/5')
    expect(buttonVariantClasses.outline).toContain('hover:text-neutral-900')
    expect(buttonVariantClasses.secondary).toContain('hover:bg-white')
    expect(buttonVariantClasses.secondary).toContain('active:shadow-none')
    expect(buttonVariantClasses.primary).toContain('hover:shadow-md')

    const tabs = read('storage/framework/defaults/resources/components/Dashboard/UI/Tabs.stx')
    expect(tabs).toContain('duration-150 ease-in-out motion-reduce:transition-none')
    expect(tabs).toContain('focus-visible:ring-2')
    expect(tabs).toContain('active:scale-[0.98]')

    const dropdown = read('storage/framework/defaults/resources/components/Dashboard/UI/DropdownItem.stx')
    expect(dropdown).toContain('transition-colors duration-150 ease-in-out motion-reduce:transition-none')

    const quickLinks = read('storage/framework/defaults/resources/components/Dashboard/UI/QuickLinks.stx')
    expect(hasInteractionClasses(quickLinks, 'transition-all')).toBe(true)

    const authCard = read('storage/framework/defaults/resources/components/Dashboard/Auth/AuthCard.stx')
    expect(authCard).toContain('transition: color 150ms ease-in-out, opacity 150ms ease-in-out;')
    expect(authCard).toContain(':hover:not(:disabled, [aria-disabled="true"])')
    expect(authCard).toContain(':active:not(:disabled, [aria-disabled="true"])')
    expect(authCard).toContain('@media (prefers-reduced-motion: reduce)')
  })

  test('newly scaffolded starter layout and marketing/storefront defaults include 150ms ease-in-out rules', () => {
    const layout = read('storage/framework/defaults/scaffold/resources/views/layouts/default.stx')
    expect(layout).toContain('--stx-interaction-duration: 150ms;')
    expect(layout).toContain('--stx-interaction-ease: ease-in-out;')
    expect(layout).toContain(':where(a, button, [role="button"], [role="tab"])')
    expect(layout).toContain(':focus-visible')
    expect(layout).toContain(':not(:disabled, [aria-disabled="true"]):active')
    expect(layout).toContain('@media (prefers-reduced-motion: reduce)')

    const starterIndex = read('storage/framework/defaults/scaffold/resources/views/index.stx')
    expect(hasInteractionClasses(starterIndex)).toBe(true)

    for (const file of [
      'storage/framework/defaults/resources/components/Marketing/NavLink.stx',
      'storage/framework/defaults/resources/components/Marketing/MarketingHeader.stx',
      'storage/framework/defaults/resources/components/Marketing/MarketingHero.stx',
      'storage/framework/defaults/resources/components/Marketing/CallToAction.stx',
      'storage/framework/defaults/resources/components/Marketing/MarketingFooter.stx',
      'storage/framework/defaults/resources/components/Storefront/Header.stx',
      'storage/framework/defaults/resources/components/Storefront/Footer.stx',
    ]) {
      const source = read(file)
      expect(hasInteractionClasses(source), file).toBe(true)
      expect(source, file).toContain('focus-visible:')
    }

    // Secondary hero button has surface tint hover, not bare border-only snap.
    const hero = read('storage/framework/defaults/resources/components/Marketing/MarketingHero.stx')
    expect(hero).toContain('hover:bg-slate-100')
    expect(hero).toContain('active:scale-[0.98]')
  })

  test('disabled dashboard buttons do not deepen shadow or apply hover/active surfaces (stacksjs/stacks#3793)', () => {
    const gen = new CSSGenerator(defaultConfig)
    const allVariantTokens = Object.values(buttonVariantClasses)
      .flatMap(list => list.split(/\s+/))
      .filter(Boolean)
    gen.generateBatch(allVariantTokens)
    const generatedCss = gen.toCSS(false, false)

    // Primary hover shadow compiles with both :not(:disabled) and :not([aria-disabled="true"]).
    expect(generatedCss).toContain(':not(:disabled):not([aria-disabled="true"]):hover')
    expect(generatedCss).toContain(':not(:disabled):not([aria-disabled="true"]):active')

    // Every emitted :hover or :active selector from button variants must exclude disabled states.
    const selectorLines = generatedCss
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.endsWith('{') && (line.includes(':hover') || line.includes(':active')))
    expect(selectorLines.length).toBeGreaterThan(0)

    for (const selector of selectorLines) {
      expect(selector).toContain(':not(:disabled):not([aria-disabled="true"])')
    }

    // Dashboard theme button hover/active rules also guard against disabled states.
    const themeCss = read('storage/framework/defaults/styles/dashboard-theme.css')
    expect(themeCss).toContain('html [data-dashboard-button="primary"]:not(:disabled, [aria-disabled="true"]):hover')
    expect(themeCss).toContain('html [data-dashboard-button="primary"]:not(:disabled, [aria-disabled="true"]):active')
    expect(themeCss).not.toContain('html [data-dashboard-button="primary"]:hover')
    expect(themeCss).not.toContain('html [data-dashboard-button="primary"]:active')
    expect(themeCss).not.toContain('[data-dashboard-button="secondary"]:hover')
    expect(themeCss).not.toContain('[data-dashboard-button="ghost"]:hover')
    expect(themeCss).not.toContain('[data-dashboard-button="outline"]:hover')
  })
})
