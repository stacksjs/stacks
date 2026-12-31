# Stacks i18n

Translations, plural forms, and dates, numbers and currencies in the reader's own format.

Part of [Stacks](https://stacksjs.com). Every Stacks app already has it; to use it on its own:

```bash
bun add @stacksjs/i18n
```

## Usage

```ts
import { createI18n } from '@stacksjs/i18n'

const i18n = createI18n({
  locale: 'en',
  fallbackLocale: 'en',
  messages: {
    en: { greeting: 'Hello, {name}!' },
    de: { greeting: 'Hallo, {name}!' },
  },
})

i18n.t('greeting', { name: 'Ada' }) // 'Hello, Ada!'
i18n.setLocale('de')
i18n.t('greeting', { name: 'Ada' }) // 'Hallo, Ada!'
```

A Stacks app keeps its translations in `locales/`, one file per language.
Locales may be written `de-AT` or `de_AT`. `buddy lang:publish` turns them into JSON
that a browser loads one language at a time.

## Learn more

- [Guide](https://stacksjs.com/docs/skills/domain/i18n)
- [Releases](https://github.com/stacksjs/stacks/releases)

## License

The MIT License. See [LICENSE](https://github.com/stacksjs/stacks/blob/main/LICENSE.md).
