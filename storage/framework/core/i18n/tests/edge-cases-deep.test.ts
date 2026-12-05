import { describe, expect, it } from 'bun:test'
import {
  createI18n,
  getPluralCategory,
  parseExplicitPluralRule,
  parsePluralForms,
  selectPluralMessage,
} from '../src/index'

describe('i18n — nested/flat key interpolation, HTML escaping & prototype safety', () => {
  it('supports flat dotted sentence keys alongside nested keys and prevents double interpolation & prototype leaks', () => {
    const i18n = createI18n({
      locale: 'en',
      warnMissing: false,
      messages: {
        en: {
          'Welcome back.': 'Welcome back, {name}!',
          'auth': {
            greeting: 'Hello :Name (:NAME) — {role}',
          },
        },
      },
    })

    // Direct flat key with dot wins over nested traversal
    expect(i18n.t('Welcome back.', { name: 'Ada' })).toBe('Welcome back, Ada!')
    // Laravel :Name capitalization and :NAME uppercasing + {role}
    expect(i18n.t('auth.greeting', { name: 'ada', role: 'admin' })).toBe('Hello Ada (ADA) — admin')
    // Single-pass interpolation: a value containing `{role}` must NOT be interpolated a second time
    expect(i18n.t('auth.greeting', { name: '{role}', role: 'secret' })).toBe('Hello {role} ({ROLE}) — secret')
    // Prototype keys like toString / constructor must NOT resolve from Object.prototype
    expect(i18n.t('auth.greeting', { name: 'x' })).toBe('Hello X (X) — {role}')
    expect(i18n.t('toString')).toBe('toString')
    expect(i18n.t('auth.constructor')).toBe('auth.constructor')
    // Object node (non-leaf) returns key path
    expect(i18n.t('auth')).toBe('auth')

    // Prototype pollution blocked in addTranslations
    i18n.addTranslations('en', JSON.parse('{"__proto__":{"polluted":"yes"},"safe":"ok"}'))
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(i18n.t('safe')).toBe('ok')
  })

  it('escapes HTML values when escapeValues=true and supports missingHandler fallback', () => {
    const i18n = createI18n({
      locale: 'en',
      warnMissing: false,
      escapeValues: true,
      missingHandler: (loc, key) => `[missing:${loc}:${key}]`,
      messages: {
        en: {
          msg: 'Hi {user}!',
        },
      },
    })

    expect(i18n.t('msg', { user: '<script>alert("x")</script>' }))
      .toBe('Hi &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;!')
    expect(i18n.t('does.not.exist')).toBe('[missing:en:does.not.exist]')
    expect(i18n.tc('does.not.exist', 3)).toBe('[missing:en:does.not.exist]')
  })
})

describe('i18n — BCP-47 locale fallback chain & pluralization edge cases', () => {
  it('walks full BCP-47 subtag chain (zh-Hans-HK -> zh-Hans -> zh -> fallbackLocale)', () => {
    const i18n = createI18n({
      locale: 'zh-Hans-HK',
      fallbackLocale: 'en',
      warnMissing: false,
      messages: {
        'zh-Hans-HK': { onlyHk: 'HK' },
        'zh-Hans': { onlyHans: 'Hans' },
        'zh': { onlyZh: 'Zh' },
        'en': { onlyEn: 'En' },
      },
    })

    expect(i18n.t('onlyHk')).toBe('HK')
    expect(i18n.t('onlyHans')).toBe('Hans')
    expect(i18n.t('onlyZh')).toBe('Zh')
    expect(i18n.t('onlyEn')).toBe('En')
    expect(i18n.t('missing')).toBe('missing')
  })

  it('handles pluralization for 0, 1, 2, negative, fractional, explicit ranges & Slavic/Arabic CLDR rules', () => {
    const i18n = createI18n({
      locale: 'en',
      warnMissing: false,
      messages: {
        en: {
          apples: 'no apples | one apple | {count} apples',
          twoPart: '1 item | {count} items',
          ranges: '[*,-1] negative ({count}) | {0} none | [1,1.5] small ({count}) | [2,*] many ({count})',
        },
      },
    })

    // 3-part string uses explicit zero form for count=0 even in English
    expect(i18n.tc('apples', 0)).toBe('no apples')
    expect(i18n.tc('apples', 1)).toBe('one apple')
    expect(i18n.tc('apples', 2)).toBe('2 apples')
    expect(i18n.tc('apples', 1.5)).toBe('1.5 apples')
    expect(i18n.tc('apples', -1)).toBe('one apple') // CLDR English treats |n| === 1 as 'one'
    expect(i18n.tc('apples', -2)).toBe('-2 apples')

    // 2-part string
    expect(i18n.tc('twoPart', 0)).toBe('0 items')
    expect(i18n.tc('twoPart', 1)).toBe('1 item')
    expect(i18n.tc('twoPart', 2)).toBe('2 items')

    // Explicit Laravel range rules (negative, 0, fractional, unbounded)
    expect(i18n.tc('ranges', -5)).toBe('negative (-5)')
    expect(i18n.tc('ranges', 0)).toBe('none')
    expect(i18n.tc('ranges', 1.25)).toBe('small (1.25)')
    expect(i18n.tc('ranges', 100)).toBe('many (100)')

    // CLDR categories for Russian (one/few/many) and Arabic (zero/one/two/few/many/other) and unknown locale
    expect(getPluralCategory(1, 'ru')).toBe('one')
    expect(getPluralCategory(2, 'ru')).toBe('few')
    expect(getPluralCategory(5, 'ru')).toBe('many')
    expect(getPluralCategory(0, 'ar')).toBe('zero')
    expect(getPluralCategory(2, 'ar')).toBe('two')
    expect(getPluralCategory(1, 'zz-NONEXISTENT-LOCALE')).toBe('other')

    // parsePluralForms single-form and empty fallback
    expect(parsePluralForms('always').get('other')).toBe('always')
    expect(parseExplicitPluralRule('plain text')).toBeNull()
    expect(selectPluralMessage('{1} only one | {2} only two', 99, 'en')).toBe('only two')
  })
})
