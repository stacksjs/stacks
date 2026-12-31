# i18n API, Pluralization, Formatting, Loaders, Request Locale, and STX Reactivity Reference

## Contents
- [Types and translation APIs (instance and global)](#types-and-translation-apis-instance-and-global)
- [CLDR pluralization (`Intl.PluralRules`)](#cldr-pluralization-intlpluralrules)
- [Locale-aware formatting (dates, numbers, currency, lists, collation)](#locale-aware-formatting-dates-numbers-currency-lists-collation)
- [File loaders, request helpers, and type codegen](#file-loaders-request-helpers-and-type-codegen)
- [Reactive browser and STX screens (`@stacksjs/i18n/client`, `/stx`)](#reactive-browser-and-stx-screens-stacksjsi18nclient-stx)

## Types and translation APIs (instance and global)

```typescript
type TranslationMessages = { [key: string]: string | TranslationMessages }
type Translations = { [locale: string]: TranslationMessages }
type InterpolationValues = Record<string, string | number | boolean | null | undefined>

interface I18nConfig {
  locale: string                    // default: 'en'
  fallbackLocale: string            // default: 'en'
  availableLocales?: string[]
  messages?: Translations
  missingHandler?: (locale: string, key: string) => string | undefined
  warnMissing?: boolean             // default: true
  escapeValues?: boolean            // default: false
  keySeparator?: string             // default: '.'
  pluralSeparator?: string          // default: '|'
  dateTimeFormats?: DateTimeFormats
  numberFormats?: NumberFormats
}
```

- **Instance-based (`createI18n`, `useI18n`):** `const i18n = createI18n({ locale: 'en', fallbackLocale: 'en', messages })`; `i18n.t('greeting', { name: 'World' })`; `i18n.setLocale('de')`.
- **Global singleton:** `t(key, vars?)`, `trans(key, vars?)` (alias), `tc(key, count, vars?)` (plural), `te(key)` (exists boolean), `tm(key)` (raw message object), `setLocale(locale)`, `getLocale()`, `addTranslations(locale, msgs)`, `configure(cfg)`.
- **Lookup order:** target locale -> `fallbackLocale` -> `missingHandler` -> warn -> return raw key string.

```yaml
# locales/en.yml
default:
  button:
    about: About
    back: Back
  intro:
    hi: 'Hi, {name}!'
```

## CLDR pluralization (`Intl.PluralRules`)

Pipe-separated forms (`'no items | one item | {count} items'`): `tc('items', 0|1|5)`.
- Delegates to the runtime's `Intl.PluralRules` for full locales (`pt` counts 0 as `one`, `pt-PT` does not; covers Catalan, Croatian, Serbian, Bulgarian, `nb`, Hebrew, Latvian, etc.).
- Helpers: `getPluralCategory(count, locale)`, `hasPluralRule(locale)`, `addPluralRule(locale, rule)`.

## Locale-aware formatting (dates, numbers, currency, lists, collation)

```typescript
import {
  compareStrings, formatBytes, formatCurrency, formatDate, formatDateTime,
  formatList, formatNumber, formatPercent, formatRelativeTime, formatTime,
  formatUnit, getLanguageName, getRegionName, isRTL, sortStrings,
} from '@stacksjs/i18n'

formatDate(new Date(), 'long')                     // 'March 23, 2026'
formatTime(new Date(), 'short')                    // '2:30 PM'
formatDateTime(new Date(), 'medium', 'short')
formatRelativeTime(pastDate)                       // '3 hours ago'
formatNumber(1234567, { compact: true })           // '1.2M'
formatCurrency(29.99, 'EUR', {}, 'de')             // '29,99 €'
formatPercent(0.85)                                // '85%'
formatUnit(60, 'kilometer-per-hour', 'short')      // '60 km/h'
formatBytes(1536)                                  // '1.50 KB'
formatList(['A', 'B'], 'disjunction')              // 'A or B'
getLanguageName('de')                              // 'German'
getRegionName('JP')                                // 'Japan'
isRTL('ar')                                        // true
sortStrings(['ö', 'a', 'ü'], {}, 'de')             // locale-aware collation
```

## File loaders, request helpers, and type codegen

```typescript
import {
  applyRequestLocale, createLoader, createLocaleSwitchResponse, ensureLocalesLoaded,
  loadFile, loadFromDirectory, localizePath, resolveRequestLocale, stripLocalePrefix,
} from '@stacksjs/i18n'

const translations = await loadFromDirectory({
  directory: './locales',
  extensions: ['.json', '.yaml', '.yml', '.ts', '.js'],
  recursive: false,
})
const loader = createLoader('./locales')
const all = await loader.load()
const fr = await loader.loadLocale('fr', 'messages.yml')
```

- **Request integration:** `ensureLocalesLoaded()` loads locale files once with `config.app.locale` / `fallbackLocale`. `resolveRequestLocale(request)` checks STX locale header/prefix -> query param -> cookie -> `Accept-Language` -> default. `applyRequestLocale(request)` loads and sets the global singleton.
- **Server navigation switch:** `createLocaleSwitchResponse(request, localeCode, config)` sets the locale cookie and redirects to a path on the same site using `stripLocalePrefix` / `localizePath` (default locale stays unprefixed; others get a prefix).
- **One reader's language in jobs, listeners and emails:** `const { locale, t, tc, formatNumber, formatDate } = await translatorFor(user.locale)` loads `locales/`, matches `de-AT` to `de`, falls back to `config.app.locale`, and leaves the global locale alone. `matchLocale(code, locales)` is the matching on its own (also in `/client`).
- **Browser catalogs:** `buddy lang:publish --namespace <name>` (API: `publishCatalogs({ directory, outDir, namespace, check })`) writes `public/locales/<locale>.json` from `locales/`. Without a namespace every string becomes public. `--check` fails on stale output; `buddy lang:check --strict` fails on missing strings.
- **Disk codegen (separate from runtime `loadTranslations(messages)`):** `loadTranslationsFromDisk`, `generateI18nTypes`, `generateI18nTypesFromModule`, `generateI18nSampleConfig`, `writeI18nOutputs`, `createSimpleTranslator`.
- Tests: `core/i18n/tests/{bootstrap,loader,scaffolded-locales,client-i18n}.test.ts`.

## Reactive browser and STX screens (`@stacksjs/i18n/client`, `/stx`)

- `@stacksjs/i18n/client`: browser-safe `createI18n` with zero filesystem/config imports.
- `@stacksjs/i18n/stx`: reactive `useI18n` composable for STX browser/native screens (also re-exported from root):

```ts
import { useI18n } from '@stacksjs/i18n/stx'

const words = useI18n({
  locale: 'en',
  messages: { en: { verified: 'Email verified' }, de: { verified: 'E-Mail bestätigt' } },
})
// <p :text="words.t('verified')"></p>
words.setLocale('de') // updates reactive bindings in place; mounted form state survives
const stop = words.subscribe(() => console.log(words.locale))
stop()
```

- `setLocale`, `.locale = ...`, and `addTranslations` invalidate reads (setting the current locale is a no-op; instances are isolated).
- Lazy languages: pass `loadMessages: fetchMessages('/locales/{locale}.json')` (from `/client`) and call `await words.loadLocale('de')`. It fetches once, shares concurrent calls, resolves `false` on a failed or absent catalog (retryable), and shows the fallback meanwhile. Locales in `messages` count as loaded.
- App owns cookie/account persistence and `<html lang>`; every visible label (including nav and error strings) must use a reactive binding because static SSR text does not become reactive automatically.
