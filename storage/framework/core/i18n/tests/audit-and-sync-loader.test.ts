import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'bun:test'
import { auditTranslations, loadFromDirectorySync } from '../src'

let dir = ''

afterEach(() => {
  if (dir) {
    rmSync(dir, { recursive: true, force: true })
    dir = ''
  }
})

describe('loadFromDirectorySync and auditTranslations', () => {
  it('loads JSON and YAML locales synchronously from flat files and locale directories', () => {
    dir = mkdtempSync(join(tmpdir(), 'stacks-i18n-sync-'))
    writeFileSync(join(dir, 'en.json'), JSON.stringify({
      greeting: 'Hello, {name}!',
      auth: { login: 'Sign in', logout: 'Sign out' },
    }))
    mkdirSync(join(dir, 'fr'), { recursive: true })
    writeFileSync(join(dir, 'fr', 'fr.yml'), 'greeting: "Bonjour, {name}!"\n')
    writeFileSync(join(dir, 'fr', 'auth.yaml'), 'login: "Connexion"\nlogout: "Deconnexion"\n')

    const loaded = loadFromDirectorySync({ directory: dir, register: false })
    expect(loaded.en).toEqual({
      greeting: 'Hello, {name}!',
      auth: { login: 'Sign in', logout: 'Sign out' },
    })
    expect(loaded.fr).toEqual({
      greeting: 'Bonjour, {name}!',
      auth: { login: 'Connexion', logout: 'Deconnexion' },
    })
  })

  it('audits missing keys, extra keys, empty strings, and placeholder mismatches across locales', () => {
    dir = mkdtempSync(join(tmpdir(), 'stacks-i18n-audit-'))
    writeFileSync(join(dir, 'en.json'), JSON.stringify({
      welcome: 'Welcome, {name}!',
      cart: {
        empty: 'Your cart is empty',
        total: 'Total: {amount} {currency}',
      },
    }))
    writeFileSync(join(dir, 'es.json'), JSON.stringify({
      welcome: 'Bienvenido, {usuario}!',
      cart: {
        empty: '   ',
      },
      obsolete: 'Old key',
    }))

    const report = auditTranslations(dir, { baseLocale: 'en' })
    expect(report.baseLocale).toBe('en')
    expect(report.locales).toEqual(['en', 'es'])
    expect(report.totalBaseKeys).toBe(3)
    expect(report.hasIssues).toBe(true)

    expect(report.entries.en).toEqual({
      locale: 'en',
      missing: [],
      extra: [],
      empty: [],
      placeholderMismatches: [],
    })

    expect(report.entries.es).toEqual({
      locale: 'es',
      missing: ['cart.total'],
      extra: ['obsolete'],
      empty: ['cart.empty'],
      placeholderMismatches: [
        { key: 'welcome', expected: ['name'], actual: ['usuario'] },
      ],
    })
  })

  it('reports clean parity when all locales match', () => {
    const report = auditTranslations({
      en: { hello: 'Hello {user}', count: '{n} items' },
      de: { hello: 'Hallo {user}', count: '{n} Artikel' },
    })
    expect(report.hasIssues).toBe(false)
    expect(report.entries.de.missing).toEqual([])
    expect(report.entries.de.extra).toEqual([])
    expect(report.entries.de.placeholderMismatches).toEqual([])
  })
})
