import type { TranslationMessages } from '../src/client'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { effect } from '@stacksjs/stx'
import { publishCatalogs } from '../src'
import { createI18n, fetchMessages, matchLocale } from '../src/client'
import { useI18n } from '../src/stx'

const en = { title: 'Harbour', only: 'English only' }

describe('loadLocale', () => {
  test('shares one request, falls back until it arrives and updates bindings when it does', async () => {
    let calls = 0
    let arrive = (_: TranslationMessages) => {}
    const i18n = useI18n({
      messages: { en },
      warnMissing: false,
      loadMessages: () => {
        calls++
        return new Promise(resolve => { arrive = resolve })
      },
    })
    const seen: string[] = []
    const stop = effect(() => { seen.push(i18n.t('title')) })

    try {
      i18n.setLocale('de')
      const both = [i18n.loadLocale('de'), i18n.loadLocale('de')]
      expect(i18n.t('title')).toBe('Harbour')
      arrive({ title: 'Hafen' })
      expect(await Promise.all(both)).toEqual([true, true])
      await Bun.sleep(0)
      expect(seen.at(-1)).toBe('Hafen')
      expect(i18n.t('only')).toBe('English only')
      expect(await i18n.loadLocale('de')).toBe(true)
      expect(calls).toBe(1)
    }
    finally { stop() }
  })

  test('never requests a bundled catalog, and reports a language there is no way to load', async () => {
    const requested: string[] = []
    const i18n = createI18n({ messages: { en }, loadMessages: async (locale) => { requested.push(locale); return undefined } })
    expect(await i18n.loadLocale('en')).toBe(true)
    expect(await i18n.loadLocale('xx')).toBe(false)
    expect(await i18n.loadLocale('__proto__')).toBe(false)
    expect(requested).toEqual(['xx'])
    expect(await createI18n({ messages: { en } }).loadLocale('de')).toBe(false)
  })

  test('a string added by hand does not stand in for the catalog', async () => {
    const i18n = createI18n({ messages: { en }, loadMessages: async () => ({ title: 'Hafen' }) })
    i18n.addTranslations('de', { extra: 'Mehr' })
    expect(await i18n.loadLocale('de')).toBe(true)
    expect(i18n.t('title', undefined, 'de')).toBe('Hafen')
    expect(i18n.t('extra', undefined, 'de')).toBe('Mehr')
  })

  test('a failed load keeps the fallback and can be tried again', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    let online = false
    const i18n = createI18n({
      messages: { en },
      loadMessages: async () => {
        if (!online) throw new Error('offline')
        return { title: 'Hafen' }
      },
    })

    try {
      expect(await i18n.loadLocale('de')).toBe(false)
      expect(warn).toHaveBeenCalledTimes(1)
      online = true
      expect(await i18n.loadLocale('de')).toBe(true)
      expect(i18n.t('title', undefined, 'de')).toBe('Hafen')
    }
    finally { warn.mockRestore() }
  })
})

test('fetchMessages reads served catalogs and tells an absent language from a broken answer', async () => {
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname === '/locales/de.json') return Response.json({ title: 'Hafen' })
      if (pathname === '/locales/fr.json') return new Response('down', { status: 503 })
      if (pathname === '/locales/pl.json') return Response.json(['not', 'a', 'catalog'])
      return new Response('missing', { status: 404 })
    },
  })
  const load = fetchMessages(`${server.url}locales/{locale}.json`)

  try {
    expect(await load('de')).toEqual({ title: 'Hafen' })
    expect(await load('es')).toBeUndefined()
    expect(load('fr')).rejects.toThrow('503')
    expect(load('pl')).rejects.toThrow('not a translation catalog')
    expect(await load('../secret')).toBeUndefined()
  }
  finally { await server.stop(true) }
})

test('matchLocale is available to browser code', () => {
  expect(matchLocale('de-AT', ['en', 'de'])).toBe('de')
  expect(matchLocale('es', ['en', 'de'])).toBeNull()
})

describe('publishCatalogs', () => {
  const root = mkdtempSync(join(tmpdir(), 'stacks-i18n-publish-'))
  const directory = join(root, 'locales')
  const outDir = join(root, 'public/locales')
  const read = (locale: string) => JSON.parse(readFileSync(join(outDir, `${locale}.json`), 'utf8'))

  for (const [locale, title] of [['en', 'Harbour'], ['de', 'Hafen']] as const) {
    mkdirSync(join(directory, locale), { recursive: true })
    writeFileSync(join(directory, `${locale}.yml`), 'email:\n  secret: Staff only\n')
    writeFileSync(join(directory, locale, 'game.yml'), `title: ${title}\ntitle.help: "{n} ships"\n`)
  }

  afterEach(() => rmSync(outDir, { recursive: true, force: true }))
  process.on('exit', () => rmSync(root, { recursive: true, force: true }))

  test('writes only the chosen namespace, readable without its prefix', () => {
    const written = publishCatalogs({ directory, outDir, namespace: 'game' })
    expect(written.map(({ locale, changed }) => [locale, changed])).toEqual([['de', true], ['en', true]])
    expect(read('de')).toEqual({ title: 'Hafen', 'title.help': '{n} ships' })
    const i18n = createI18n({ locale: 'de', messages: { de: read('de') } })
    expect(i18n.t('title.help', { n: 3 })).toBe('3 ships')
  })

  test('publishes everything without a namespace', () => {
    publishCatalogs({ directory, outDir })
    expect(read('en')).toEqual({ email: { secret: 'Staff only' }, game: { title: 'Harbour', 'title.help': '{n} ships' } })
  })

  test('check reports stale files without touching them, and rewriting is stable', () => {
    expect(publishCatalogs({ directory, outDir, namespace: 'game', check: true }).every(c => c.changed)).toBe(true)
    expect(() => read('en')).toThrow()
    publishCatalogs({ directory, outDir, namespace: 'game' })
    expect(publishCatalogs({ directory, outDir, namespace: 'game', check: true }).some(c => c.changed)).toBe(false)
  })

  test('an unknown namespace is an error, not an empty catalog', () => {
    expect(() => publishCatalogs({ directory, outDir, namespace: 'gmae' })).toThrow('"gmae"')
  })
})
