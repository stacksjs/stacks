import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'bun:test'
import { androidIconTable, findMissingAndroidBundleSymbols, findMissingAndroidSymbols, writeAndroidIconTable } from '../src/build/android-icons'

let root = ''
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true })
  root = ''
})

function app(icons: Record<string, { body: string }>, aliases: Record<string, { parent: string }> = {}, collection = 'lucide'): string {
  root = mkdtempSync(join(tmpdir(), 'stacks-android-icons-'))
  writeFileSync(join(root, 'package.json'), '{"name":"app"}')
  const iconPackage = `@iconify-json/${collection}`
  const directory = join(root, 'node_modules', iconPackage)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: iconPackage, exports: { './icons.json': './icons.json' } }))
  writeFileSync(join(directory, 'icons.json'), JSON.stringify({ prefix: collection, width: 24, height: 24, icons, aliases }))
  return root
}

describe('Android icon table', () => {
  it('keys the web\'s Lucide icons by name and by the SF Symbol stx maps them to', () => {
    const dir = app({ 'sun': { body: '<circle cx="12" cy="12" r="4"/>' }, 'calendar': { body: '<rect width="18" height="18" x="3" y="4" rx="2"/>' } }, { 'calendar-days': { parent: 'calendar' } })
    const table = androidIconTable(dir, { 'sun': 'sun.max', 'calendar': 'calendar', 'calendar-days': 'calendar', 'missing': 'questionmark' })!
    expect(table.viewBox).toBe(24)
    expect(table.icons.sun).toContain('circle')
    expect(table.icons['sun.max']).toBe(table.icons.sun)
    // An alias draws its parent; the first icon for a symbol stands for it.
    expect(table.icons['calendar-days']).toBe(table.icons.calendar)
    expect(table.icons.calendar).toContain('rect')
    expect(table.icons.missing).toBeUndefined()
    expect(table.icons.questionmark).toBeUndefined()
    const file = writeAndroidIconTable(dir, dir, { sun: 'sun.max' })!
    expect(JSON.parse(readFileSync(file, 'utf8')).icons['sun.max']).toContain('circle')
  })

  it('has no table for an app without Lucide', () => {
    root = mkdtempSync(join(tmpdir(), 'stacks-android-icons-'))
    writeFileSync(join(root, 'package.json'), '{"name":"app"}')
    expect(androidIconTable(root, { sun: 'sun.max' })).toBeNull()
    expect(writeAndroidIconTable(root, root, { sun: 'sun.max' })).toBeNull()
  })

  it('writes configured Hugeicons vectors under tab symbols and qualified icon names', () => {
    const house = '<path d="M2 12l10-10l10 10v10H2z"/>'
    const heart = '<path d="M2 4l10 16L22 4z"/>'
    const dir = app({ 'home-01': { body: house }, favourite: { body: heart } }, { home: { parent: 'home-01' } }, 'hugeicons')
    const file = writeAndroidIconTable(dir, dir, {}, {
      collection: 'hugeicons',
      symbols: { house: 'home-01', 'house.fill': 'home', 'heart.fill': 'favourite' },
      strokeWidth: 1.5,
    })!
    const table = JSON.parse(readFileSync(file, 'utf8'))
    expect(table).toMatchObject({ viewBox: 24, strokeWidth: 1.5 })
    expect(table.icons).toMatchObject({
      'house': house,
      'house.fill': house,
      'i-hugeicons-home-01': house,
      'hugeicons:home': house,
      'heart.fill': heart,
    })
  })

  it('reports a missing configured collection or icon rather than accepting glyph fallbacks', () => {
    const dir = app({ favourite: { body: '<circle cx="12" cy="12" r="4"/>' } }, {}, 'hugeicons')
    expect(() => androidIconTable(dir, {}, { collection: 'unknown', symbols: { 'heart.fill': 'favourite' } })).toThrow('@iconify-json/unknown')
    expect(() => androidIconTable(dir, {}, { collection: 'hugeicons', symbols: { 'heart.fill': 'missing' } })).toThrow('hugeicons:missing')
  })

  it('merges default lucide fallbacks when custom nativeIcons is configured and detects missing symbols', () => {
    const sun = '<circle cx="12" cy="12" r="4"/>'
    const star = '<polygon points="12,2 15,9 22,9"/>'
    const dir = app({ sun: { body: sun }, star: { body: star } }, {}, 'lucide')
    const table = androidIconTable(dir, { sun: 'sun.max' }, {
      collection: 'lucide',
      symbols: { 'star.fill': 'star' },
    })!
    expect(table.icons['sun.max']).toBe(sun)
    expect(table.icons['star.fill']).toBe(star)

    const compiled = 'h("Icon", { symbol: "sun.max" }); <Icon symbol="star.fill" /><Icon symbol="bolt.slash" />'
    expect(findMissingAndroidSymbols(compiled, table)).toEqual(['bolt.slash'])
  })

  it('checks literal outcomes of native bindings without treating lookups or conditions as icons', () => {
    const source = `screen([
      { props: { symbol: "questionmark.square.dashed" }, bindings: { symbol: "item.symbol" } },
      { bindings: { class: "ui.icon", symbol: "kind === 'pickup' ? 'bag' : ready ? 'bike' : item.symbol" } },
      { "bindings": { "symbol": "current || 'circle'" } },
      { bindings: { symbol: "lookup('category')" } },
      { symbol: "person.2" }
    ])`
    const table = { viewBox: 24, strokeWidth: 2, icons: { bag: '<path/>' } }
    expect(findMissingAndroidSymbols(source, table)).toEqual(['bike', 'circle', 'person.2', 'questionmark.square.dashed'])
  })

  it('checks both native bundle layouts, including the shared runtime and app files', () => {
    const dir = app({})
    const bundle = join(dir, 'native-screens.js')
    writeFileSync(bundle, 'icon({ symbol: "bolt.slash" })')
    expect(findMissingAndroidBundleSymbols(bundle, null)).toEqual(['bolt.slash'])

    const routes = join(dir, 'native-screens')
    mkdirSync(join(routes, '__messages'), { recursive: true })
    writeFileSync(join(routes, 'Home.js'), 'icon({ symbol: "bolt.slash" })')
    writeFileSync(join(routes, 'Account.js'), 'icon({ symbol: "bolt.slash" }); icon({ symbol: "person" })')
    writeFileSync(join(routes, '__runtime.js'), 'icon({ symbol: "location.fill" })')
    writeFileSync(join(routes, '__app.js'), 'icon({ symbol: "paperplane" })')
    writeFileSync(join(routes, '__messages', 'en.json'), 'symbol: "not-an-icon"')
    expect(findMissingAndroidBundleSymbols(routes, { viewBox: 24, strokeWidth: 2, icons: { person: '<circle/>' } }))
      .toEqual(['bolt.slash', 'location.fill', 'paperplane'])
  })
})
