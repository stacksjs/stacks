# Validation API, Request/File/Input Parsers, and Custom Validators Reference

## Contents
- [Architecture and root exports](#architecture-and-root-exports)
- [Model and custom validation (`validator.ts`)](#model-and-custom-validation-validatorts)
- [Error reporter (`reporter.ts`) and contracts (`rules.ts`)](#error-reporter-reporterts-and-contracts-rulests)
- [Request, conditional, file, and async DB validation](#request-conditional-file-and-async-db-validation)
- [Dependency-free input parsers (`@stacksjs/validation/input`)](#dependency-free-input-parsers-stacksjsvalidationinput)
- [Custom validators (`app/Validators/`)](#custom-validators-appvalidators)

## Architecture and root exports

`storage/framework/core/validation/src/index.ts` re-exports:
- Everything from `@stacksjs/ts-validation`: `v`, `schema`, `validator`, `MessageProvider`, `setCustomMessages`, and validator types (`ValidatorType`, `StringValidatorType`, `NumberValidatorType`, etc.).
- Local modules: `./reporter`, `./validator`, `{ schema } from './schema'`.
- Type guards defined directly in `index.ts`: `isString`, `isNumber`, `isBoolean`, `isObject`, `isArray`, `isFunction`, `isUndefined`, `isNull`, `isNullOrUndefined`.
- Additional guards live in `is.ts` (not automatically re-exported from root).
- Narrow schema-only entry: `@stacksjs/validation/runtime`.

## Model and custom validation (`validator.ts`)

```typescript
import { customValidate, isObjectNotEmpty, validateField } from '@stacksjs/validation'

// Validates request data against a model's attributes
const result = await validateField('User', { name: 'John', email: 'john@example.com' })

// Validates against ad-hoc attribute rules (uses schema.object().shape())
const custom = await customValidate({
  email: { rule: schema.string().email(), message: { email: 'Invalid email' } },
  age: { rule: schema.number().min(18), message: { min: 'Must be at least 18' } },
}, requestData)

isObjectNotEmpty({ a: 1 }) // true; {} and undefined -> false
```

`validateField(modelFile, params)` behavior:
1. Resolves exact model filenames or qualified paths recursively, preferring `app/Models/` overrides (ambiguous bare names require a qualified path).
2. Extracts attribute rules, accepting both attribute names and snake_case column names (via `snakeCase()` from `@stacksjs/strings`), preferring attribute spelling when both are passed.
3. Applies custom messages without executing predicates again or replacing the shared provider.
4. Validates through the context-aware object schema; an optional default excuses absence, never a supplied invalid value. Declared fields and conditional siblings inspect own properties only.
5. Throws `HttpError(422)` with error JSON on validation failure, or `HttpError(404)` if the model is not found.

## Error reporter (`reporter.ts`) and contracts (`rules.ts`)

```typescript
import { getErrors, reportError, withValidationContext } from '@stacksjs/validation'

withValidationContext(() => {
  reportError([{ message: 'Invalid', value: '', field: 'email' }])
  const errors = getErrors() // independent MessageObject[] snapshot: { message, value, field }
})
```

VineJS-inspired pipeline contracts in `rules.ts`:
```typescript
interface FieldContext {
  value: unknown
  data: any
  meta: Record<string, any>
  mutate: (newValue: any, field: FieldContext) => void
  report: ErrorReporterContract['report']
  isValid: boolean
  isDefined: boolean
  wildCardPath: string
  parent: any
  name: string | number
  isArrayMember: boolean
}

interface ErrorReporterContract {
  hasErrors: boolean
  createError: () => Error
  report: (message: string, rule: string, field: FieldContext, args?: Record<string, any>) => any
}
```

## Request, conditional, file, and async DB validation

- **Root `validate(requestOrRecord, rules, options?)`:** async, returns cleaned payload containing only declared supplied fields recursively through object shapes and `array.each()` elements (opaque validators retain accepted values), and throws `HttpError(422)` on failure. Rules are validators or `{ rule, message? }`.
  - Reads native `Request` bodies and enhanced `request.all()`, plus `jsonBody`/`formBody` adapters. Use `{ source: 'request' }` for URL/query/params-only adapters or `{ source: 'data' }` to force plain-record interpretation. Use the cleaned payload at boundaries (`getValidated()` / `safe()`).
- **Conditionals:** `schema` adds typed object/array/enum inference and `when(sibling, literalOrPredicate, refine)` across `objectWithContext`, action validations, model writes, and `validateModelInput`. Model contexts resolve attribute/column aliases; creates apply defaults; partial updates validate supplied fields/siblings without loading stored rows. Read `object-with-context.ts` for `sometimes` optional/empty semantics.
- **File uploads:** `schema.file().required().image().mimeTypes([...]).maxBytes(n).minBytes(n).extensions([...]).custom(fn)` validates `FileLike` (`UploadedFile` instances; plain JSON objects are refused).
  - `image()`, `mimeTypes()`, and `extensions()` trust client claims.
  - `mime([...])` checks both the claimed MIME and magic bytes (`detectMimeFromMagicBytes`; container families like `.docx`->zip and `.mov`->mp4 match; unsniffable text/CSV fall back to claim).
  - `clean()` runs `@stacksjs/malware` (`stacks-malware`), quarantining detections and failing closed when `failClosed` is on; verdict is cached on the `File` so `Storage.put()` skips rescanning.
  - Chain in execution order: `.maxBytes(n).mime([...]).clean()`. The router runs sync rules first, then `validateAsync` (`mime` before `clean`) so oversized or mislabeled uploads are never scanned.
- **Async DB rules:** `registerRule` / `getCustomRule`, `unique(table, column, exceptId?)`, `exists(table, column)`, and `validateFieldAsync` propagate query failures instead of approving unchecked values. Still enforce durable `UNIQUE` constraints at write time.
- **HTML form refusals:** API/script clients get 422 JSON; browser HTML forms redirect back with `requestContext.error(field)` and `requestContext.old(field)` (`stacksjs/stacks#3309`; see `stacks-actions`).

## Dependency-free input parsers (`@stacksjs/validation/input`)

```ts
import {
  parseArrayInput, parseBooleanInput, parseEnumInput, parseEnumListInput,
  parseNumberInput, parseObjectInput, parsePositiveId, parsePositiveIdListInput,
  parseTextInput, positiveIdOrNull, readJsonObject, storedBoolean, validateModelInput,
} from '@stacksjs/validation/input'

const body = await readJsonObject(request)
const id = parsePositiveId(request.params.id)
const title = parseTextInput(body.title, 'title', true, 120)
const amount = parseNumberInput(body.amount, 'amount', 0, 100000, true)
const enabled = parseBooleanInput(body.enabled, 'enabled')
validateModelInput(MyModel, { title })
```

- Failures throw `InputValidationError` (`status: 422`, shared constructor between root and `/input`).
- `readJsonObject` requires a JSON object; `parseObjectInput(value, field)` accepts plain/null-prototype records and rejects arrays/class instances.
- `parseTextInput(value, field, required?, maxLength?)` never coerces objects or silently truncates (`maxLength` counts characters, not UTF-16 units; invalid config throws `RangeError`); optional returns `null`.
- `parseNumberInput` rejects booleans, non-finite values, unsafe integers, and non-decimal notation (`0x10`); bounds reject `NaN`/inverted intervals (`-Infinity`/`Infinity` mean unbounded); optional returns `null`.
- `parsePositiveId` / `positiveIdOrNull` accept safe decimal positive integers only.
- `parseBooleanInput` accepts JSON booleans, `true`/`false`/`1`/`0` (and string forms), and checkbox `on`/`off`; absent returns `undefined`. `storedBoolean(value, fallback)` decodes stored SQL/form booleans with an explicit fallback.
- `parseEnumInput(value, field, choices)` requires exact string membership.
- `parseArrayInput(value, field, minItems = 0, maxItems = 100)`, `parseEnumListInput(value, field, choices, minItems = 1, maxItems = 100)`, and `parsePositiveIdListInput(value, field, minItems = 1, maxItems = 100)` apply bounds before deduplicating, reject any invalid entry, and return unique entries in input order (pass `minItems = 0` for optional empty lists).
- `validateModelInput` checks only supplied fields using `getDefinition()` rules (accepts attribute and snake_case column names); action still selects writable fields and wraps atomic writes in `tx`.

## Custom validators (`app/Validators/`)

Scaffold with `./buddy make:validator <Name>` (`app/Validators/` overrides `storage/framework/defaults/app/Validators/`). Register short aliases in `app/Validators.ts` via `defineValidators(...)` (merges over defaults).

```ts
// app/Validators/UniqueUserEmail.ts
import { defineValidator, Rule } from '@stacksjs/validation'

export default defineValidator({
  name: 'UniqueUserEmail',
  rule: schema => schema.string().email().required(),
  transform: value => value.trim().toLowerCase(),
  async validate(value, { request }) {
    const rule = Rule.unique('users', 'email')
    const currentUser = typeof request?.user === 'function' ? await request.user() : request?.user
    if (currentUser && typeof currentUser === 'object' && 'id' in currentUser && currentUser.id != null)
      rule.ignore(currentUser.id)
    const result = await rule.validateAsync(value, 'email')
    return result.valid ? true : 'An account with this email already exists.'
  },
})
```

- Built-in validators:
  - DB-backed: `Unique` (`'Unique:table,column[,self|auth|param:<key>|<id>][,idColumn]'` or tuple), `Exists` (`'Exists:table,column'`), `UniqueEmail` (aliases: `unique`, `exists`, `unique-email`).
  - Domain primitives: `Slug` (`'Slug[:min,max]'`), `SafeUrl` (`'SafeUrl[:https][,public]'` blocks non-HTTP(S) schemes and optionally localhost/private IPs), `Timezone` (IANA timezone via `Intl.DateTimeFormat`), `CurrencyCode` (`'CurrencyCode[:USD,EUR,...]'` ISO 4217 uppercase), `Uuid` (`'Uuid[:version]'` RFC 4122/9562), `MinorUnits` (`'MinorUnits[:positive|signed|min,max]'` safe integer cents, never floats), `E164Phone` (`'E164Phone[:1,44,...]'` canonical ITU-T E.164), `Domain` (`'Domain[:public][,wildcard]'` RFC 1035/1123 DNS hostname), `IpAddress` (`'IpAddress[:v4|v6][,public]'` strict IPv4/IPv6), `IsoDate` (`'IsoDate[:past|future|not-past|not-future|min,max]'` calendar-checked `YYYY-MM-DD`), `HexColor` (`'HexColor[:6|long][,alpha]'` CSS hex color), `Handle` (`'Handle[:min,max]'` URL-safe username handle). Aliases: `slug`, `safe-url`, `timezone`, `currency-code`, `uuid`, `minor-units`, `e164-phone`, `domain`, `ip-address`, `iso-date`, `hex-color`, `handle`.
- Semantics: sync `schema` rules run across all fields before any custom `validate()`/`transform()`; omitted PATCH fields skip `validate()` unless required or `runWhenEmpty: true`; return `true`/`void` to pass or `string`/`string[]`/`false` to fail; normalize explicitly via `transform(value, ctx)`; uncaught DB/runtime errors propagate as 500 (never 422); async DB validators never replace durable `UNIQUE`/FK constraints.
- Codegen: `buddy generate` writes `storage/framework/auto-imports/validators.ts` and augments `StacksValidatorTypeRegistry` in `storage/framework/types/registries.d.ts`.
- Non-HTTP actions: `validateActionPayload(data, validations)` from `@stacksjs/router` runs the same two-phase pipeline with `ctx.request === undefined`.
