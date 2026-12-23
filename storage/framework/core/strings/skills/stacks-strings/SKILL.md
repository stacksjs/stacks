---
name: stacks-strings
description: Use for string helpers - case conversion, pluralization, email/URL/UUID checks, random/template helpers, Str facade.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Strings

Zero-dependency TypeScript string helpers: Unicode-aware case conversion, English pluralization, transliterated slugs, native format/network/financial validators, newline/indent detection, RFC 4180 CSV export, and the `Str` facade (`@stacksjs/strings`).

## Key Paths & Entrypoints

- Core package: `storage/framework/core/strings/src/` (`index.ts`, `string.ts`, `case.ts`, `pluralize.ts`, `slug.ts`, `utils.ts`, `macro.ts`, `validators.ts`, `is.ts`, `helpers.ts`, `sponge-case.ts`, `swap-case.ts`, `title-case.ts`, `detect-newline.ts`, `detect-indent.ts`)
- `@stacksjs/strings` - all named exports + `Str` / `str` facades + `string` namespace
- `@stacksjs/strings/csv` - `csvCell`, `toCsv` (RFC 4180 + spreadsheet formula protection)

## Quick Usage

```typescript
import { camelCase, isEmail, kebabCase, plural, random, slug, Str, truncate } from '@stacksjs/strings'
import { toCsv } from '@stacksjs/strings/csv'

camelCase('hello world')                 // 'helloWorld'
kebabCase('नमस्ते दुनिया')                // 'नमस्ते-दुनिया'
plural('person')                         // 'people'
slug('Hello World')                      // 'hello-world'
truncate('long text here', 10, '...')    // 'long te...'
random(21)                               // 21-char crypto.getRandomValues URL-safe ID
isEmail('user@example.com')              // true
Str.titleCase('the quick brown fox')     // 'The Quick Brown Fox'
toCsv(['Name', 'Amount'], [['Ada', -5]], { bom: true })
```

## When to Read References

- Open [references/helpers-reference.md](references/helpers-reference.md) for all 15 case functions, `TitleCaseOptions`, `pluralize` rules/options, `slug` vs `slugify` + locale maps, `mask`/`template`/`detectIndent`/`detectNewline`, all 35+ native validators, `Str` facade methods, exported constants, and types.

## Gotchas

- `Str` / `str` does **not** include validators (`isEmail`, `isUUID`, etc.) - import validators directly.
- `slug()` defaults to `{ lower: true, strict: true }` (ASCII-only); `slugify()` defaults to `{ lower: false, strict: false }`. For Unicode content URLs (`日本茶`), use `@stacksjs/slug`.
- `truncate()` and `mask()` count Unicode code points so emojis are never split; `mask()` throws `RangeError` for non-safe-integer bounds.
- `isNumeric()` matches unsigned digits only (`/^\d+$/`), not floats; `isURL()` requires `http:` or `https:`; `isJWT()` checks shape only, not signature.
- `random()` requires `crypto.getRandomValues` and is a string helper, not a full token storage/expiry workflow.
- `helpers.ts` exports `toString()` (`Object.prototype.toString`, not ordinary string coercion).
- `toCsv()` escapes spreadsheet formula prefixes (`=`, `+`, `-`, `@`) on text by default while leaving numbers (including negatives) numeric; pass `{ spreadsheetSafe: false }` for machine exports.
