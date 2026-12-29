import type {
  CurrencyCode,
  I18nConfig,
  IntlUnit,
  LocaleCode,
  TextDirection,
} from '../src/index'
import {
  createI18n,
  formatCurrency,
  formatDate,
  formatList,
  formatUnit,
  getAvailableLocales,
  getCurrencyName,
  getLanguageName,
  getLocale,
  getTextDirection,
  sortStrings,
} from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

const loc: LocaleCode = getLocale()
const avail: LocaleCode[] = getAvailableLocales()
const instance = createI18n({ locale: 'en-US', availableLocales: ['en-US', 'de'] as const })
type _InstLocale = Expect<Equal<typeof instance.locale, LocaleCode>>
type _InstFallback = Expect<Equal<typeof instance.fallbackLocale, LocaleCode>>
type _InstAvail = Expect<Equal<typeof instance.availableLocales, LocaleCode[]>>
type _ConfigAvail = Expect<Equal<I18nConfig['availableLocales'], readonly LocaleCode[] | undefined>>

const currency: CurrencyCode = 'EUR'
const unit: IntlUnit = 'kilogram'
void formatDate(new Date(), 'long', 'en-GB')
void formatCurrency(99.99, currency, {}, 'de')
void formatUnit(5, unit, 'long', 'en-US')
void getCurrencyName('JPY', 'en')
void getLanguageName('fr', 'en')

// Readonly string tuples accepted by formatList & sortStrings
const items = ['apples', 'oranges', 'pears'] as const
void formatList(items, 'conjunction', 'long', 'en')
const sorted = sortStrings(items, {}, 'en')
type _Sorted = Expect<Equal<typeof sorted, string[]>>

const dir = getTextDirection('ar')
type _Dir = Expect<Equal<typeof dir, TextDirection>>

const _all: [_InstLocale, _InstFallback, _InstAvail, _ConfigAvail, _Sorted, _Dir] = [
  true,
  true,
  true,
  true,
  true,
  true,
]
void loc
void avail
void _all
