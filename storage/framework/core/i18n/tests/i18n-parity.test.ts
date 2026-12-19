import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import {
  addTranslations,
  configure,
  createI18n,
  parseExplicitPluralRule,
  selectPluralMessage,
  setFallbackLocale,
  setLocale,
  t,
  tc,
  te,
  tm,
} from '../src'

afterEach(() => {
  configure({
    locale: 'en',
    fallbackLocale: 'en',
    warnMissing: true,
    missingHandler: undefined,
    escapeValues: false,
  })
  setLocale('en')
  setFallbackLocale('en')
})

describe('Global t() and tc() parity with I18n class', () => {
  test('global t() and tc() follow BCP-47 fallback chain (en-GB -> en -> fallbackLocale)', () => {
    addTranslations('es', {
      bcp_only_fallback: 'Solo español',
      bcp_plural_fallback: '{count} elemento | {count} elementos',
    })
    addTranslations('en', {
      bcp_shared: 'Shared English',
      bcp_plural: '{count} color | {count} colors',
    })
    addTranslations('en-GB', {
      bcp_local: 'British English',
    })

    configure({ locale: 'en-GB', fallbackLocale: 'es', warnMissing: false })

    // Exact locale hit
    expect(t('bcp_local')).toBe('British English')
    // Falls back to language-only `en` before `fallbackLocale` (`es`)
    expect(t('bcp_shared')).toBe('Shared English')
    expect(tc('bcp_plural', 1)).toBe('1 color')
    expect(tc('bcp_plural', 3)).toBe('3 colors')
    // Falls back to `fallbackLocale` (`es`) when neither `en-GB` nor `en` has it
    expect(t('bcp_only_fallback')).toBe('Solo español')
    expect(tc('bcp_plural_fallback', 2)).toBe('2 elementos')
  })

  test('plural fallback uses the grammar of the fallback language', () => {
    const options = {
      locale: 'ja',
      fallbackLocale: 'en',
      messages: { en: { fallback_book: '{count} book | {count} books' } },
    }
    configure(options)
    expect(tc('fallback_book', 1)).toBe('1 book')
    expect(createI18n(options).tc('fallback_book', 1)).toBe('1 book')
  })

  test('blank YAML branches do not mask fallback messages or crash nested lookups', () => {
    const options = {
      locale: 'it',
      fallbackLocale: 'en',
      messages: {
        it: JSON.parse('{"blank_group":null,"blank_label":null}'),
        en: { blank_group: { title: 'Title' }, blank_label: 'Label' },
      },
    }
    configure(options)
    const instance = createI18n(options)
    expect(t('blank_group.title')).toBe('Title')
    expect(t('blank_label')).toBe('Label')
    expect(instance.t('blank_group.title')).toBe('Title')
    expect(instance.t('blank_label')).toBe('Label')
  })

  test('regional fallback walks its parent and honors regional plural rules for underscore tags', () => {
    const options = {
      locale: 'ja',
      fallbackLocale: 'pt_PT',
      messages: { pt: { fallback_files: '{count} ficheiro | {count} ficheiros' } },
    }
    configure(options)
    const instance = createI18n(options)
    expect(tc('fallback_files', 0)).toBe('0 ficheiros')
    expect(instance.tc('fallback_files', 0)).toBe('0 ficheiros')
    expect(instance.tc('fallback_files', 1, {}, 'pt_PT')).toBe('1 ficheiro')
    expect(instance.tc('fallback_files', 0, {}, 'pt_BR')).toBe('0 ficheiro')
  })

  test('an optional message respects locale and handler fallback without suppressing unrelated warnings', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      addTranslations('es', { optional_title: 'Pedidos' })
      configure({ fallbackLocale: 'es', warnMissing: true, missingHandler: (_, key) => key === 'custom_title' ? 'Custom' : undefined })
      expect(t('optional_title', undefined, 'nl', 'Orders')).toBe('Pedidos')
      expect(t('custom_title', undefined, 'nl', 'Orders')).toBe('Custom')
      expect(t('no_title', undefined, 'nl', 'Orders')).toBe('Orders')
      expect(t('no_title', undefined, 'nl', '')).toBe('')
      expect(warn).not.toHaveBeenCalled()
      expect(t('no_title', undefined, 'nl')).toBe('no_title')
      expect(warn).toHaveBeenCalledTimes(1)
    }
    finally {
      warn.mockRestore()
    }
  })

  test('global t() and tc() invoke missingHandler and respect warnMissing', () => {
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {})
    const missingCalls: Array<{ locale: string, key: string }> = []

    try {
      configure({
        locale: 'fr',
        fallbackLocale: 'en',
        warnMissing: false,
        missingHandler: (locale, key) => {
          missingCalls.push({ locale, key })
          return `[[${locale}:${key}]]`
        },
      })

      expect(t('totally.missing.key')).toBe('[[fr:totally.missing.key]]')
      expect(tc('totally.missing.plural', 4)).toBe('[[fr:totally.missing.plural]]')
      expect(missingCalls).toEqual([
        { locale: 'fr', key: 'totally.missing.key' },
        { locale: 'fr', key: 'totally.missing.plural' },
      ])
      expect(warnSpy).not.toHaveBeenCalled()

      // Enable warnMissing and verify both t() and tc() emit warnings
      configure({ warnMissing: true, missingHandler: undefined })
      expect(t('still.missing.key')).toBe('still.missing.key')
      expect(tc('still.missing.plural', 2)).toBe('still.missing.plural')
      expect(warnSpy).toHaveBeenCalledTimes(2)
    }
    finally {
      warnSpy.mockRestore()
    }
  })
})

describe('Direct flat JSON sentence keys with periods', () => {
  test('resolves flat keys containing periods alongside nested dot keys in I18n and global API', () => {
    const i18n = createI18n({
      locale: 'fr',
      fallbackLocale: 'en',
      warnMissing: false,
      messages: {
        en: {
          'Welcome back.': 'Welcome back.',
          'Hello, :name.': 'Hello, :name.',
          'auth': {
            failed: 'These credentials do not match our records.',
          },
        },
        fr: {
          'Welcome back.': 'Bon retour.',
          'Hello, :name.': 'Bonjour, :name.',
          'auth': {
            failed: 'Ces identifiants ne correspondent pas.',
          },
        },
      },
    })

    expect(i18n.t('Welcome back.')).toBe('Bon retour.')
    expect(i18n.t('Hello, :name.', { name: 'Claire' })).toBe('Bonjour, Claire.')
    expect(i18n.t('auth.failed')).toBe('Ces identifiants ne correspondent pas.')
    expect(i18n.te('Welcome back.')).toBe(true)
    expect(i18n.tm('Welcome back.')).toBe('Bon retour.')

    // Same via global API
    addTranslations('de', {
      'Welcome back.': 'Willkommen zurück.',
      'Hello, :name.': 'Hallo, :name.',
      'nested': { key: 'Verschachtelt' },
    })
    setLocale('de')
    expect(t('Welcome back.')).toBe('Willkommen zurück.')
    expect(t('Hello, :name.', { name: 'Max' })).toBe('Hallo, Max.')
    expect(t('nested.key')).toBe('Verschachtelt')
    expect(te('Welcome back.')).toBe(true)
    expect(tm('Welcome back.')).toBe('Willkommen zurück.')
  })
})

describe('Laravel trans_choice explicit count and range syntax', () => {
  test('parseExplicitPluralRule parses exact counts and open/closed ranges', () => {
    expect(parseExplicitPluralRule('{0} None')).toEqual({ min: 0, max: 0, template: 'None' })
    expect(parseExplicitPluralRule('[1,19] Some')).toEqual({ min: 1, max: 19, template: 'Some' })
    expect(parseExplicitPluralRule('[20,*] Many')).toEqual({ min: 20, max: Number.POSITIVE_INFINITY, template: 'Many' })
    expect(parseExplicitPluralRule('[*,0] Negative')).toEqual({ min: Number.NEGATIVE_INFINITY, max: 0, template: 'Negative' })
    expect(parseExplicitPluralRule('plain text')).toBeNull()
  })

  test('supports {0} None|[1,19] Some|[20,*] Many in both I18n.tc and global tc()', () => {
    const i18n = createI18n({
      locale: 'en',
      messages: {
        en: {
          apples: '{0} None|[1,19] Some (:count)|[20,*] Many ({count})',
          signed: '[*,0] Negative or zero|{1} One|[2,*] Multiple (:count)',
        },
      },
    })

    expect(i18n.tc('apples', 0)).toBe('None')
    expect(i18n.tc('apples', 1)).toBe('Some (1)')
    expect(i18n.tc('apples', 19)).toBe('Some (19)')
    expect(i18n.tc('apples', 20)).toBe('Many (20)')
    expect(i18n.tc('apples', 500)).toBe('Many (500)')

    expect(i18n.tc('signed', -10)).toBe('Negative or zero')
    expect(i18n.tc('signed', 0)).toBe('Negative or zero')
    expect(i18n.tc('signed', 1)).toBe('One')
    expect(i18n.tc('signed', 2)).toBe('Multiple (2)')
    expect(i18n.tc('signed', 99)).toBe('Multiple (99)')

    addTranslations('en', {
      global_apples: '{0} None|[1,19] Some|[20,*] Many',
    })
    expect(tc('global_apples', 0)).toBe('None')
    expect(tc('global_apples', 5)).toBe('Some')
    expect(tc('global_apples', 25)).toBe('Many')
  })

  test('selectPluralMessage keeps CLDR pipe syntax working alongside explicit rules', () => {
    expect(selectPluralMessage('{count} item | {count} items', 1, 'en')).toBe('{count} item')
    expect(selectPluralMessage('{count} item | {count} items', 5, 'en')).toBe('{count} items')
    // Mixed explicit + CLDR fallback
    const mixed = '{0} Nothing | {count} item | {count} items'
    expect(selectPluralMessage(mixed, 0, 'en')).toBe('Nothing')
    expect(selectPluralMessage(mixed, 1, 'en')).toBe('{count} item')
    expect(selectPluralMessage(mixed, 4, 'en')).toBe('{count} items')
  })
})

describe('Laravel :name / :Name / :NAME interpolation', () => {
  test('supports :name, :Name, and :NAME alongside {name} in I18n and global t()', () => {
    const i18n = createI18n({
      locale: 'en',
      messages: {
        en: {
          laravel: 'Hello :name, welcome :Name, shout :NAME!',
          mixed: 'User {name} (:Name / :NAME) logged in at 10:30 via https://example.com',
          escape_test: 'Hi :NAME and {name}',
          single_pass: ':a and :b',
          proto_guard: 'Safe :toString and :constructor',
        },
      },
    })

    expect(i18n.t('laravel', { name: 'chris' })).toBe('Hello chris, welcome Chris, shout CHRIS!')
    expect(i18n.t('mixed', { name: 'alice' })).toBe(
      'User alice (Alice / ALICE) logged in at 10:30 via https://example.com',
    )
    // Single-pass prevents double interpolation
    expect(i18n.t('single_pass', { a: ':b', b: 'world' })).toBe(':b and world')
    // Inherited prototype properties are ignored
    expect(i18n.t('proto_guard', { name: 'x' })).toBe('Safe :toString and :constructor')

    // Escaping applies after case transformation
    const escaped = createI18n({
      locale: 'en',
      escapeValues: true,
      messages: { en: { shout: 'Hi :NAME!' } },
    })
    expect(escaped.t('shout', { name: '<b>bob</b>' })).toBe('Hi &lt;B&gt;BOB&lt;/B&gt;!')

    // Global t() matches I18n
    addTranslations('en', { global_laravel: 'Welcome :Name (:NAME), :name!' })
    expect(t('global_laravel', { name: 'taylor' })).toBe('Welcome Taylor (TAYLOR), taylor!')
  })
})
