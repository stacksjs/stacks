import { describe, expect, test } from 'bun:test'
import {
  createI18n,
  createLocaleSwitchResponse,
  localizePath,
  stripLocalePrefix,
} from '../src'

describe('@stacksjs/i18n security & translation edge cases', () => {
  test('prototype keys (__proto__, constructor, toString) cannot leak or pollute translations or interpolation', () => {
    const i18n = createI18n({
      locale: 'en',
      fallbackLocale: 'en',
      warnMissing: false,
      escapeValues: true,
      messages: {
        en: {
          greeting: 'Hello, {name}! {toString}',
        },
      },
    })

    // Inherited Object.prototype properties must never resolve as translation keys
    expect(i18n.te('toString')).toBe(false)
    expect(i18n.te('constructor')).toBe(false)
    expect(i18n.te('__proto__')).toBe(false)
    expect(i18n.tm('constructor')).toBeUndefined()
    expect(i18n.t('toString')).toBe('toString')

    // Interpolation ignores inherited properties and escapes HTML when escapeValues=true
    expect(i18n.t('greeting', { name: '<script>alert(1)</script>' })).toBe(
      'Hello, &lt;script&gt;alert(1)&lt;/script&gt;! {toString}',
    )

    // addTranslations with malicious JSON payload must not pollute Object.prototype
    const poisoned = JSON.parse('{"__proto__":{"i18nPolluted":true},"constructor":{"prototype":{"i18nCtorPolluted":true}},"ok":"yes"}') as Record<string, string>
    i18n.addTranslations('en', poisoned)
    expect(({} as Record<string, unknown>).i18nPolluted).toBeUndefined()
    expect(({} as Record<string, unknown>).i18nCtorPolluted).toBeUndefined()
    expect(i18n.t('ok')).toBe('yes')
  })

  test('BCP-47 regional fallback checks language-only catalog before global fallback locale', () => {
    const i18n = createI18n({
      locale: 'es-MX',
      fallbackLocale: 'en',
      warnMissing: false,
      messages: {
        'en': { hello: 'Hello', farewell: 'Goodbye' },
        'es': { hello: 'Hola', farewell: 'Adiós' },
        'es-MX': { hello: 'Qué onda' },
      },
    })

    expect(i18n.t('hello')).toBe('Qué onda')
    expect(i18n.t('farewell')).toBe('Adiós')
  })

  test('createLocaleSwitchResponse blocks open redirects via cross-origin, protocol-relative, and backslash referers', () => {
    const cfg = { locales: ['en', 'fr', 'es'], defaultLocale: 'en' }

    // Cross-origin referer must fall back to '/'
    const crossOrigin = createLocaleSwitchResponse(
      new Request('https://app.example.com/locale/fr', {
        headers: { referer: 'https://evil.example.net/phish' },
      }),
      'fr',
      cfg,
    )
    expect(crossOrigin.headers.get('location')).toBe('https://app.example.com/fr/')
    expect(crossOrigin.headers.get('set-cookie')).toContain('locale=fr')
    expect(crossOrigin.headers.get('set-cookie')).toContain('Secure')

    // Protocol-relative referer path after stripping locale prefix must fall back to '/'
    const protoRelative = createLocaleSwitchResponse(
      new Request('https://app.example.com/locale/en', {
        headers: { referer: 'https://app.example.com/fr//evil.com/steal' },
      }),
      'en',
      cfg,
    )
    expect(protoRelative.headers.get('location')).toBe('https://app.example.com/')

    // Unknown locale redirects safely to root without setting cookie
    const badLocale = createLocaleSwitchResponse(
      new Request('https://app.example.com/locale/zz'),
      'zz; Path=/; Evil=1',
      cfg,
    )
    expect(badLocale.headers.get('location')).toBe('https://app.example.com/')
    expect(badLocale.headers.get('set-cookie')).toBeNull()

    expect(stripLocalePrefix('/fr/docs/intro', ['en', 'fr'])).toEqual({ locale: 'fr', path: '/docs/intro' })
    expect(localizePath('/docs/intro', 'en', 'en')).toBe('/docs/intro')
    expect(localizePath('/docs/intro', 'fr', 'en')).toBe('/fr/docs/intro')
  })
})
