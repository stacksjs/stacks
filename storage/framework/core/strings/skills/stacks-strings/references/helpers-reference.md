# Strings Helpers, Pluralization, Slugs, Validators, Indentation, and Str Facade Reference

## Contents
- [Case conversion and word splitting](#case-conversion-and-word-splitting)
- [Pluralization engine](#pluralization-engine)
- [Slug generation and locale maps](#slug-generation-and-locale-maps)
- [Utilities, newline/indent detection, and CSV (`@stacksjs/strings/csv`)](#utilities-newlineindent-detection-and-csv-stacksjsstringscsv)
- [Native string validators](#native-string-validators)
- [`Str` facade, constants, and types](#str-facade-constants-and-types)

## Case conversion and word splitting

All case functions accept `(input: string, options?: CaseOptions)` with Unicode word boundaries (`\p{Ll}`, `\p{Lu}`):
- `camelCase`, `pascalCase` (`PascalCaseOptions`: `mergeAmbiguousCharacters?`), `snakeCase`, `kebabCase`, `paramCase` (alias for `kebabCase`), `constantCase`, `trainCase`, `dotCase`, `pathCase`, `sentenceCase`, `capitalCase`, `noCase`, `pascalSnakeCase`.
- Special cases: `spongeCase(str, locale?)`, `swapCase(str, locale?)`, `titleCase(str, TitleCaseOptions?)` (handles URLs, emails, acronyms like `"U.S.A."`, camelCase like `"iPhone"`, hyphenated compounds, and `{ sentenceCase: true }`).
- Word splitting: `split('HTTPSRequest')` -> `['HTTPS', 'Request']`; `splitSeparateNumbers('test123')` -> `['test', '123']`.

## Pluralization engine

```typescript
import { plural, pluralize, singular } from '@stacksjs/strings'

plural('person')                                // 'people'
plural('person', 1)                             // 'person'
singular('people')                              // 'person'
pluralize('mouse', { count: 5, inclusive: true }) // '5 mice'
pluralize.isPlural('dogs')                      // true
pluralize.isSingular('dog')                     // true
pluralize.addPluralRule(/gex$/i, 'gices')
pluralize.addSingularRule(/gices$/i, 'gex')
pluralize.addIrregularRule('person', 'people')
pluralize.addUncountableRule('sheep')
```
Includes 48 irregular pairs, 74 uncountable words + regex patterns, and preserves input casing (`PERSON` -> `PEOPLE`, `Person` -> `People`).

## Slug generation and locale maps

- `slug(str, options?)`: defaults to `{ lower: true, strict: true }` (ASCII only; suits cloud/resource IDs). For multilingual content URLs keeping non-Latin scripts (`日本茶`), use `slugify`/`uniqueSlug` from `@stacksjs/slug`.
- `slugify(str, options?)`: defaults to `{ lower: false, strict: false, replacement: '-', trim: true, remove?: RegExp, locale?: string }`.
- Extensive built-in transliteration map (Latin extended, Greek, Cyrillic, Armenian, Arabic, Georgian, Vietnamese, currency/special symbols; any dash separates words). Locale maps: `bg`, `de`, `es`, `fr`, `pt`, `uk`, `vi`, `da`, `nb`, `it`, `nl`, `sv`. Extend via `extendCharMap({ EUR: 'EUR' })`.

## Utilities, newline/indent detection, and CSV (`@stacksjs/strings/csv`)

```typescript
capitalize('hello world')                       // 'Hello world'
lowercase('HELLO')                              // 'hello'
slash('path\\to\\file')                         // 'path/to/file'
ensurePrefix('https://', 'google.com')          // 'https://google.com'
ensureSuffix('.ts', 'file')                     // 'file.ts'
template('Hello {0}! {1}.', 'Buddy', 'Chris')   // 'Hello Buddy! Chris.'
truncate('long text here', 10, '...')           // 'long te...' (code-point aware)
random(21, customAlphabet?)                     // default 16 chars from urlAlphabet (crypto.getRandomValues)
mask(value, '*', index, length?)                // code-point aware; negative index ok; safe-integer bounds
toString(value)                                 // Object.prototype.toString (not string coercion)

detectNewline(text)                             // '\r\n' | '\n' | undefined
detectNewlineGraceful(text)                     // '\r\n' | '\n'
detectIndent(text)                              // { amount, type: 'space' | 'tab' | undefined, indent }
```

- **CSV (`@stacksjs/strings/csv`):** `csvCell` and `toCsv(headers, rows, { bom?: true, spreadsheetSafe?: boolean })` produce RFC 4180 CRLF output, escaping quotes/commas/newlines and prefixing spreadsheet formula characters with `'` by default (numbers, including negatives, stay unprefixed; `{ spreadsheetSafe: false }` disables formula escaping).

## Native string validators

Not exposed on `Str` facade - import directly from `@stacksjs/strings`:
- **Core:** `isEmail`, `isStrongPassword` (>=8 chars, upper, lower, digit, symbol), `isAlphanumeric`, `isAlpha`, `isNumeric` (`/^\d+$/` unsigned digits only), `isURL` (`http:`/`https:` only).
- **Format:** `isHexColor`, `isHexadecimal`, `isBase64`, `isBase32`, `isAscii`, `isJSON`, `isHSL`, `isMimeType`, `isDataURI` (RFC 2397), `isJWT` (shape only, not signature).
- **Network:** `isIP` (v4/v6), `isIPRange` (CIDR), `isMACAddress`, `isFQDN`.
- **Financial:** `isCreditCard` (Luhn 13-19 digits), `isISBN` (10/13), `isCurrency`, `isIBAN` (mod 97), `isISIN` (Luhn), `isISSN` (mod 11).
- **Geo:** `isLatLong`, `isLatitude`, `isLongitude`, `isPostalCode`.
- **Identity/Date/Width:** `isMobilePhone`, `isUUID` (RFC 9562 v1-8, nil, max), `isISO8601` (valid calendar day), `isIdentityCard`, `isISRC`, `isISO31661Alpha2`, `isISO31661Alpha3`, `validateUsername` (alias for `isAlphanumeric`), `isHash(str, algo)`, `isByteLength(str, { min, max })`, `isFullWidth`, `isHalfWidth`.

## `Str` facade, constants, and types

- `Str` / `str`: exposes case conversions (`camelCase`, `pascalCase`, `snakeCase`, `kebabCase`, `constantCase`, `dotCase`, `noCase`, `paramCase`, `pathCase`, `sentenceCase`, `capitalCase`, `titleCase`), utilities (`capitalize`, `slug`, `random`, `template`, `truncate`, `slash`, `ensurePrefix`, `ensureSuffix`, `detectIndent`, `detectNewline`), and pluralization (`plural`, `singular`, `isPlural`, `isSingular`, `addPluralRule`, `addSingularRule`, `addIrregularRule`, `addUncountableRule`).
- Constants: `urlAlphabet`, `WORD_SEPARATORS`, `SENTENCE_TERMINATORS`, `TITLE_TERMINATORS`, `SMALL_WORDS`.
- Types: `Locale`, `CaseOptions`, `PascalCaseOptions`, `TitleCaseOptions`, `SlugifyOptions`, `PluralizeOptions`.
