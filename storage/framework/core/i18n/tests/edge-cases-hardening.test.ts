import { describe, expect, it } from 'bun:test'
import {
  createI18n,
  createLocaleSwitchResponse,
  formatBytes,
  formatCurrency,
  formatDate,
  formatList,
  formatNumber,
  formatPercent,
  formatRelativeTime,
  getDisplayName,
  getTextDirection,
  isRTL,
  localizePath,
  selectPlural,
  selectPluralMessage,
  sortStrings,
  stripLocalePrefix,
} from '../src/index'

describe('i18n hardening — prototype pollution, locale fallback chains & XSS interpolation', () => {
  it('blocks __proto__/constructor/prototype locale keys in addTranslations and format lookups', () => {
    const i18n = createI18n({
      locale: 'en',
      warnMissing: false,
      messages: { en: { hello: 'Hello' } },
    })

    i18n.addTranslations('__proto__', { polluted: 'yes' })
    i18n.addTranslations('constructor', { polluted: 'yes' })
    i18n.addTranslations('prototype', { polluted: 'yes' })
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(i18n.availableLocales).toEqual(['en'])

    // Inherited format names like 'toString' must not throw or leak Object.prototype.toString
    expect(i18n.d(new Date('2026-06-15T12:00:00Z'), 'toString')).toBeTypeOf('string')
    expect(i18n.n(1234.5, 'toString')).toBeTypeOf('string')
  })

  it('resolves pt-BR -> pt -> en and underscore-separated pt_BR -> pt-BR -> pt -> en fallback chains', () => {
    const i18n = createI18n({
      locale: 'pt-BR',
      fallbackLocale: 'en',
      warnMissing: false,
      messages: {
        'pt-BR': { greeting: 'Oi' },
        'pt': { farewell: 'Adeus' },
        'en': { common: 'OK' },
      },
    })

    expect(i18n.t('greeting')).toBe('Oi')
    expect(i18n.t('farewell')).toBe('Adeus')
    expect(i18n.t('common')).toBe('OK')

    // Underscore locale variant falls through normalized BCP-47 parents
    expect(i18n.t('greeting', undefined, 'pt_BR')).toBe('Oi')
    expect(i18n.t('farewell', undefined, 'pt_BR')).toBe('Adeus')
    expect(i18n.t('common', undefined, 'pt_BR')).toBe('OK')

    // Missing params keep placeholders; null/undefined values keep placeholders; prototype keys in params are ignored
    const xssI18n = createI18n({
      locale: 'en',
      warnMissing: false,
      escapeValues: true,
      messages: {
        en: {
          card: 'Hello {name} & :Title ({missing}) {toString}',
        },
      },
    })
    expect(xssI18n.t('card', { name: '<b>"Eve"</b>', title: '\'admin\'', missing: undefined as never }))
      .toBe('Hello &lt;b&gt;&quot;Eve&quot;&lt;/b&gt; & &#39;admin&#39; ({missing}) {toString}')
  })
})

describe('i18n hardening — pluralization, formatters (currency/percent/bytes/relative-time) & locale switch security', () => {
  it('handles empty separator, NaN count, floats, negatives, and missing plural forms cleanly', () => {
    expect(selectPluralMessage('one item | {count} items', 1, 'en', '')).toBe('one item')
    expect(selectPluralMessage('one item | {count} items', Number.NaN, 'en')).toBe('{count} items')
    expect(selectPluralMessage('{0} none | [1,2] couple', Number.NaN, 'en')).toBe('couple')
    // 4-part forms map to one | few | many | other; in Arabic 5 is 'few' ('b') and 100 is 'other' ('d')
    expect(selectPluralMessage('a | b | c | d', 5, 'ar')).toBe('b')
    expect(selectPluralMessage('a | b | c | d', 100, 'ar')).toBe('d')
    expect(selectPlural(0, { other: 'many' }, 'en')).toBe('many')
    expect(selectPlural(1, { one: 'single', other: 'many' }, 'en')).toBe('single')
  })

  it('applies precision & compact options in formatCurrency/formatPercent and guards NaN in formatBytes', () => {
    expect(formatCurrency(1234.567, 'USD', { precision: 0 }, 'en-US')).toBe('$1,235')
    expect(formatCurrency(1_500_000, 'USD', { compact: true }, 'en-US')).toBe('$1.5M')
    expect(formatPercent(0.12345, { precision: 1 }, 'en-US')).toBe('12.3%')
    expect(formatNumber(1234.5, { precision: 2 }, 'en-US')).toBe('1,234.50')

    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(Number.NaN)).toBe('0 B')
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe('0 B')
    expect(formatBytes(1536, Number.NaN, 'en-US')).toBe('1.5 KB')
    expect(formatBytes(-2048, 0, 'en-US')).toBe('-2 KB')

    const base = new Date('2026-06-15T12:00:00Z')
    expect(formatRelativeTime(new Date('2026-06-15T12:00:30Z'), base, 'long', 'en')).toBe('in 30 seconds')
    expect(formatRelativeTime(new Date('2026-06-13T12:00:00Z'), base, 'long', 'en')).toBe('2 days ago')
    expect(() => formatRelativeTime(new Date('invalid'), base, 'long', 'en')).toThrow(RangeError)
    expect(formatDate(base, 'short', 'en-US')).toBeTruthy()
    expect(formatList(['a', 'b', 'c'], 'conjunction', 'long', 'en')).toBe('a, b, and c')
    expect(getDisplayName('NOT_A_VALID_CODE_XYZ', 'region', 'long', 'en')).toBeUndefined()
    expect(sortStrings(['b', 'a', 'c'], {}, 'en')).toEqual(['a', 'b', 'c'])
    expect(isRTL('ar-EG')).toBe(true)
    expect(isRTL('ar_SA')).toBe(true)
    expect(isRTL('he')).toBe(true)
    expect(getTextDirection('en-US')).toBe('ltr')
  })

  it('prevents open redirects in createLocaleSwitchResponse and handles locale path prefixes', () => {
    const cfg = { locales: ['en', 'fr', 'pt-br'], defaultLocale: 'en' }
    expect(stripLocalePrefix('/fr/docs', cfg.locales)).toEqual({ locale: 'fr', path: '/docs' })
    expect(stripLocalePrefix('/pt-br/', cfg.locales)).toEqual({ locale: 'pt-br', path: '/' })
    expect(localizePath('/docs', 'en', 'en')).toBe('/docs')
    expect(localizePath('/docs', 'fr', 'en')).toBe('/fr/docs')

    // Cross-origin referer must NOT redirect to external domain
    const crossOrigin = createLocaleSwitchResponse(
      new Request('https://app.example.com/locale/fr', {
        headers: { Referer: 'https://evil.com/phish' },
      }),
      'fr',
      cfg,
    )
    expect(crossOrigin.status).toBe(302)
    expect(crossOrigin.headers.get('location')).toBe('/fr/')
    expect(crossOrigin.headers.get('set-cookie')).toContain('locale=fr')
    expect(crossOrigin.headers.get('set-cookie')).toContain('Secure')

    // Protocol-relative referer path //evil.com is blocked
    const protoRel = createLocaleSwitchResponse(
      new Request('https://app.example.com/locale/en', {
        headers: { Referer: 'https://app.example.com//evil.com/steal' },
      }),
      'en',
      cfg,
    )
    expect(protoRel.headers.get('location')).toBe('/')

    // A page whose path starts with a second slash is still a path here
    const doubled = createLocaleSwitchResponse(
      new Request('https://app.example.com/locale/fr', { headers: { Referer: 'https://app.example.com//evil.com/steal' } }),
      'fr',
      cfg,
    )
    expect(doubled.headers.get('location')).toBe('/fr/')

    // Unknown locale falls back safely to root
    const unknown = createLocaleSwitchResponse(new Request('https://app.example.com/locale/zz'), 'zz', cfg)
    expect(unknown.headers.get('location')).toBe('/')
  })
})

describe('switching the language behind a proxy (stacksjs/stacks#3754)', () => {
  const cfg = { locales: ['en', 'de'], defaultLocale: 'en' }
  const switchTo = (code: string, headers: Record<string, string>) =>
    createLocaleSwitchResponse(new Request(`http://localhost:3008/locale/${code}`, { headers }), code, cfg)

  it('stays on the site the visitor asked, on the page they came from', () => {
    const res = switchTo('de', { 'x-forwarded-host': 'app.example.com', 'x-forwarded-proto': 'https', 'referer': 'https://app.example.com/pricing' })
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/de/pricing')
    expect(res.headers.get('set-cookie')).toBe('locale=de; Path=/; Max-Age=31536000; SameSite=Lax; Secure')
    expect(switchTo('en', { 'x-forwarded-host': 'app.example.com', 'referer': 'https://app.example.com/de/pricing' }).headers.get('location')).toBe('/pricing')
  })

  it('goes home for a page of another site, and never names the API process', () => {
    expect(switchTo('de', { 'x-forwarded-host': 'app.example.com', 'referer': 'https://evil.example/pricing' }).headers.get('location')).toBe('/de/')
    expect(switchTo('de', {}).headers.get('location')).toBe('/de/')
    expect(switchTo('zz', {}).headers.get('location')).toBe('/')
  })

  it('keeps the cookie usable on a site without https', () => {
    expect(switchTo('de', { 'x-forwarded-host': 'app.test', 'x-forwarded-proto': 'http' }).headers.get('set-cookie')).not.toContain('Secure')
  })
})

describe('formatter rounding boundaries', () => {
  it('moves to the next byte unit when rounding reaches it', () => {
    expect(formatBytes(1048575, 2, 'en-US')).toBe('1 MB')
    expect(formatBytes(1073741823, 2, 'en-US')).toBe('1 GB')
    expect(formatBytes(1023, 2, 'en-US')).toBe('1,023 B')
    expect(formatBytes(1536, 2, 'en-US')).toBe('1.5 KB')
  })

  it('rounds past and future offsets alike', () => {
    const base = new Date('2026-01-01T12:00:00Z')
    const at = (seconds: number) => new Date(base.getTime() + seconds * 1000)
    expect(formatRelativeTime(at(90), base, 'long', 'en-US')).toBe('in 2 minutes')
    expect(formatRelativeTime(at(-90), base, 'long', 'en-US')).toBe('2 minutes ago')
    expect(formatRelativeTime(at(-36 * 3600), base, 'long', 'en-US')).toBe('2 days ago')
  })
})
