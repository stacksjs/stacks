import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLoader, loadFile, parsePluralForms, selectPluralForm } from '../src'

describe('@stacksjs/i18n Round 5+6 security & pluralization hardening', () => {
  let rootDir: string
  let outsideDir: string

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'stacks-i18n-root-'))
    outsideDir = mkdtempSync(join(tmpdir(), 'stacks-i18n-outside-'))
    writeFileSync(join(rootDir, 'en.json'), JSON.stringify({ hello: 'Hello' }))
    mkdirSync(join(rootDir, 'nested'), { recursive: true })
    writeFileSync(join(rootDir, 'nested', 'de.yml'), 'hello: Hallo\n')
    writeFileSync(join(outsideDir, 'secret.json'), JSON.stringify({ leaked: 'yes' }))
    writeFileSync(join(rootDir, 'script.js'), 'export default { pwned: true }\n')
  })

  afterEach(() => {
    for (const dir of [rootDir, outsideDir]) {
      try {
        rmSync(dir, { recursive: true, force: true })
      }
      catch {
        // ignore cleanup failures
      }
    }
  })

  describe('loader path traversal & arbitrary JS/TS execution protection', () => {
    test('rejects .. traversal, absolute paths, null bytes, and symlink escapes in createLoader().loadLocale()', async () => {
      const loader = createLoader(rootDir)

      await expect(loader.loadLocale('en', '../secret.json')).rejects.toThrow(/traversal/i)
      await expect(loader.loadLocale('en', `../${outsideDir.split('/').pop()}/secret.json`)).rejects.toThrow(/traversal/i)
      await expect(loader.loadLocale('en', join(outsideDir, 'secret.json'))).rejects.toThrow(/traversal|absolute/i)
      await expect(loader.loadLocale('en', 'en.json\0.txt')).rejects.toThrow(/null/i)
      await expect(loader.loadLocale('en', '')).rejects.toThrow()

      // Symlink inside rootDir pointing outside rootDir must be rejected
      const linkPath = join(rootDir, 'escape.json')
      symlinkSync(join(outsideDir, 'secret.json'), linkPath)
      await expect(loader.loadLocale('en', 'escape.json')).rejects.toThrow(/traversal|symlink/i)

      // Valid in-root files load cleanly
      expect(await loader.loadLocale('en', 'en.json')).toEqual({ hello: 'Hello' })
      expect(await loader.loadLocale('de', 'nested/de.yml')).toEqual({ hello: 'Hallo' })
    })

    test('honors the code execution opt-out at every directory depth', async () => {
      const loader = createLoader(rootDir, { allowCodeExecution: false, recursive: true, register: false })
      await expect(loader.load()).rejects.toThrow(/allowCodeExecution/i)
      rmSync(join(rootDir, 'script.js'))
      mkdirSync(join(rootDir, 'nested', 'fr'))
      writeFileSync(join(rootDir, 'nested', 'fr', 'labels.ts'), 'export default { title: "Titre" }')
      await expect(loader.load()).rejects.toThrow(/allowCodeExecution/i)
      const trusted = createLoader(rootDir, { allowCodeExecution: true, recursive: true, register: false })
      expect((await trusted.load()).fr).toBeDefined()
    })

    test('blocks arbitrary .js/.ts code execution by default in createLoader().loadLocale() and allows explicit opt-in', async () => {
      const safeLoader = createLoader(rootDir)
      await expect(safeLoader.loadLocale('en', 'script.js')).rejects.toThrow(/allowCodeExecution/i)
      await expect(loadFile(join(rootDir, 'script.js'), { allowCodeExecution: false })).rejects.toThrow(/allowCodeExecution/i)

      const optInLoader = createLoader(rootDir, { allowCodeExecution: true })
      expect(await optInLoader.loadLocale('en', 'script.js')).toEqual({ pwned: true })
    })
  })

  describe('4-, 5-, and 6-part Slavic & CLDR plural forms', () => {
    test('maps 4-part forms to one | few | many | other so Slavic locales always have other', () => {
      const forms = parsePluralForms('{n} файл | {n} файла | {n} файлов | {n} файла (other)')
      expect(forms.get('one')).toBe('{n} файл')
      expect(forms.get('few')).toBe('{n} файла')
      expect(forms.get('many')).toBe('{n} файлов')
      expect(forms.get('other')).toBe('{n} файла (other)')

      expect(selectPluralForm(forms, 1, 'ru')).toBe('{n} файл')
      expect(selectPluralForm(forms, 2, 'ru')).toBe('{n} файла')
      expect(selectPluralForm(forms, 5, 'ru')).toBe('{n} файлов')
      expect(selectPluralForm(forms, 1.5, 'ru')).toBe('{n} файла (other)')
      // English falls back to 'other' cleanly for 5 (instead of missing 'other'!)
      expect(selectPluralForm(forms, 5, 'en')).toBe('{n} файла (other)')
    })

    test('maps 5-part forms to zero | one | few | many | other', () => {
      const forms = parsePluralForms('нет | один | несколько | много | другое')
      expect(forms.get('zero')).toBe('нет')
      expect(forms.get('one')).toBe('один')
      expect(forms.get('few')).toBe('несколько')
      expect(forms.get('many')).toBe('много')
      expect(forms.get('other')).toBe('другое')

      expect(selectPluralForm(forms, 0, 'ru')).toBe('нет')
      expect(selectPluralForm(forms, 1, 'ru')).toBe('один')
      expect(selectPluralForm(forms, 3, 'ru')).toBe('несколько')
      expect(selectPluralForm(forms, 5, 'ru')).toBe('много')
      expect(selectPluralForm(forms, 2.5, 'ru')).toBe('другое')
    })

    test('maps 6-part forms to zero | one | two | few | many | other', () => {
      const forms = parsePluralForms('z | o | t | f | m | oth')
      expect([...forms.entries()]).toEqual([
        ['zero', 'z'],
        ['one', 'o'],
        ['two', 't'],
        ['few', 'f'],
        ['many', 'm'],
        ['other', 'oth'],
      ])
      expect(selectPluralForm(forms, 2, 'ar')).toBe('t')
      expect(selectPluralForm(forms, 11, 'ar')).toBe('m')
      expect(selectPluralForm(forms, 100, 'ar')).toBe('oth')
    })
  })

  describe('locales/de.yml German translation', () => {
    test('intro.desc is translated to German', async () => {
      const de = await loadFile(join(import.meta.dir, '../../../../../locales/de.yml')) as { intro: { desc: string } }
      expect(de.intro.desc).toBe('Schnelle Anwendungsentwicklung')
      expect(de.intro.desc).not.toBe('Rapid Application Development')
    })
  })
})
