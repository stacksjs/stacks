import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const defaults = resolve(import.meta.dir, '../../storage/framework/defaults')
const components = join(defaults, 'resources/components/Dashboard')
const views = join(defaults, 'views/dashboard')
const theme = readFileSync(join(defaults, 'styles/dashboard-theme.css'), 'utf8')

function templates(directory: string): Array<{ name: string, source: string }> {
  return readdirSync(directory, { recursive: true })
    .map(String)
    .filter(name => name.endsWith('.stx'))
    .map(name => ({ name, source: readFileSync(join(directory, name), 'utf8') }))
}

// Sign-in pages are drawn from the site's roles, not the panel's theme.
const panel = templates(components).filter(({ name }) => !name.startsWith('Auth/') && !name.includes('Onboarding'))
const pages = templates(views).filter(({ name }) => !name.startsWith('layouts/'))

describe('the panel looks like one panel', () => {
  test('a boxed surface is a card, so every theme can restyle it', () => {
    const offenders: string[] = []
    for (const { name, source } of panel) {
      if (/^(?:UI|FileViewer|Settings)\/|PageBuilder|GlobalSearch|DashboardLayout/.test(name))
        continue
      for (const [tag] of source.matchAll(/<(?:div|section|article)\b(?:"[^"]*"|[^">])*>/g)) {
        const classes = / class="([^"]*)"/.exec(tag)?.[1]?.split(/\s+/) ?? []
        const boxed = classes.includes('bg-white') && classes.includes('border')
          && classes.some(item => /^dark:bg-neutral-(?:800|900)(?:\/\d+)?$/.test(item))
          && classes.some(item => /^rounded-(?:lg|xl)$/.test(item))
        const floating = classes.some(item => /^(?:absolute|fixed|sticky|shadow-(?:lg|xl|2xl))$/.test(item))
        if (boxed && !floating && !tag.includes('data-dashboard-card') && !tag.includes('data-dashboard-overlay'))
          offenders.push(`${name}: ${tag.slice(0, 90)}`)
      }
    }
    expect(offenders).toEqual([])
  })

  test('pages take their gutter from PageLayout, not their own wrapper', () => {
    const offenders = pages.filter(({ source }) => /<div class="[^"]*min-h-(?:screen|\[100dvh\])/.test(source)).map(({ name }) => name)
    expect(offenders).toEqual([])
  })

  test('no text is smaller than 11px', () => {
    expect(panel.filter(({ source }) => /text-\[(?:[1-9]|10)px\]/.test(source)).map(({ name }) => name)).toEqual([])
  })

  test('visible copy does not talk about database records', () => {
    const offenders: string[] = []
    for (const { name, source } of [...panel, ...pages]) {
      for (const [, copy] of source.matchAll(/(?:description|subtitle|emptyDescription|detail)[=:] ?["']([^"']+)["']/g)) {
        if (/\b[Pp]ersisted\b|\bnative [A-Z][A-Za-z]+ records?\b/.test(copy!))
          offenders.push(`${name}: ${copy}`)
      }
    }
    expect(offenders).toEqual([])
  })
})

describe('the theme reaches hand-written utilities', () => {
  test('muted text follows the theme, so it stays readable on a tinted card', () => {
    expect(theme).toMatch(/:is\(\.text-neutral-500, \.text-gray-500, \.text-stone-500, \.text-zinc-500\)[^{]*\{\s*color: var\(--dashboard-muted\);/)
  })

  test('a scrolling table contains its screen-reader labels, so a phone page does not scroll sideways', () => {
    expect(theme).toMatch(/:is\(\.overflow-x-auto, \.overflow-auto\):not\(\.absolute, \.fixed, \.sticky\) \{\s*position: relative;/)
  })
})
