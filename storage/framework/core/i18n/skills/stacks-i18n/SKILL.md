---
name: stacks-i18n
description: Use for translations, locale switching, pluralization, and date/number/currency formatting. Covers locales/.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks i18n

Translation engine, runtime `Intl.PluralRules` pluralization, locale-aware date/number/currency/list formatting, YAML/JSON/TS loaders, and reactive STX/browser composables (`@stacksjs/i18n`).

## Key Paths & Entrypoints

- Core package: `storage/framework/core/i18n/src/` (`index.ts`, `types.ts`, `translator.ts`, `formatter.ts`, `loader.ts`, `pluralization.ts`)
- Locale files: `locales/` (`en.yml`, `de.yml`, parsed via `Bun.YAML`)
- `@stacksjs/i18n` - full server/root API (`t`, `tc`, `te`, `tm`, `trans`, `createI18n`, `useI18n`, `format*`, loaders, request helpers, codegen)
- `@stacksjs/i18n/client` - browser-safe `createI18n` (no fs/config imports)
- `@stacksjs/i18n/stx` - reactive `useI18n` composable for STX/native screens

## Quick Usage

```typescript
import { createI18n, formatCurrency, t, tc } from '@stacksjs/i18n'

// Global singleton
t('greeting', { name: 'World' })
tc('items', 5, { count: 5 })         // pipe-separated: 'no items | one item | {count} items'
formatCurrency(29.99, 'EUR', {}, 'de')

// Isolated instance (required when concurrent requests need different locales)
const i18n = createI18n({ locale: 'en', fallbackLocale: 'en', messages: { en: { hi: 'Hi, {name}!' } } })
```

## When to Read References

- Open [references/formatting-and-loaders.md](references/formatting-and-loaders.md) for `I18nConfig`, `Intl.PluralRules` helpers, full `formatDate`/`formatNumber`/`formatCurrency`/`formatList`/`sortStrings`/`isRTL` APIs, `loadFromDirectory`/`createLoader`, `resolveRequestLocale`/`createLocaleSwitchResponse`, ts-i18n type codegen, and reactive `@stacksjs/i18n/stx` screen patterns.

## Gotchas

- **Global `setLocale()` is singleton state:** it is not concurrent-request-isolated; use `createI18n()` when independent async operations need different locales.
- **Missing keys return the key string** (not an error or empty string); HTML escaping is opt-in (`escapeValues: true`).
- **Pluralization uses `|` pipe syntax** with runtime `Intl.PluralRules`, not ICU MessageFormat.
- **YAML files parse with `Bun.YAML`** (no external YAML library); formatting delegates to native `Intl.*` APIs.
- **Do not branch on the locale in code:** `locale === 'de' ? … : …` silently drops every other language. Put the strings in `locales/` and use `translatorFor(user.locale)` in jobs, listeners and emails.
- **Do not hand-roll lazy catalogs:** use `loadMessages` + `loadLocale()` with files from `buddy lang:publish`.
- **Codegen vs runtime merge:** `loadTranslationsFromDisk` / `generateI18nTypes` are disk codegen utilities, distinct from runtime `loadTranslations(messages)`.
- **In-place STX language switches:** `@stacksjs/i18n/stx` updates only reactive bindings (not static SSR text) and does not navigate, refetch HTML, or persist cookies/`<html lang>` for you; use `createLocaleSwitchResponse()` only for full server-navigation switches.
