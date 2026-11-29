---
name: stacks-validation
description: Use when implementing validation in Stacks - type guards (isString, isNumber, isBoolean, isObject, isArray, isFunction, etc.), numeric checks (isPositive, isEven, isInteger), the schema builder for model attribute validation, or request validation. Covers @stacksjs/validation.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Validation

`parseEnumListInput(value, field, choices, minItems = 1, maxItems = 100)` from
`@stacksjs/validation/input` validates every entry and returns unique values in
input order. Invalid entries reject the whole list; optional empty lists require
an explicit zero minimum. Use it for channel, role and capability selections.

`parseObjectInput(value, field)` accepts plain JSON records, including null
prototype records, and rejects arrays and class instances. `parseArrayInput`
validates an actual array and its length (`minItems = 0`, `maxItems = 100`).
`parsePositiveIdListInput(value, field, minItems = 1, maxItems = 100)` validates
every resource ID and returns unique IDs in input order. Bounds apply before
deduplication; no malformed entry is silently removed. These dependency-free
helpers are available from `@stacksjs/validation/input` and the root export.

## Key Paths
- Core package: `storage/framework/core/validation/src/`
- Package: `@stacksjs/validation`

## Architecture

The `index.ts` re-exports from multiple sources:
```typescript
// Re-export everything from the validation library
export * from '@stacksjs/ts-validation'

// Local modules
export * from './reporter'    // error reporting
export * from './validator'   // model/custom validation
export { schema } from './schema'  // schema builder instance

// Type guard functions defined directly in index.ts
export function isString(value: unknown): value is string
export function isNumber(value: unknown): value is number
export function isBoolean(value: unknown): value is boolean
export function isObject(value: unknown): value is Record<string, unknown>
export function isArray(value: unknown): value is unknown[]
export function isFunction(value: unknown): value is Function
export function isUndefined(value: unknown): value is undefined
export function isNull(value: unknown): value is null
export function isNullOrUndefined(value: unknown): value is null | undefined
```

Additional type guards are in `is.ts` (but not directly imported by index.ts -- available via separate import).

## Type Guards (`index.ts`)

Basic type guards with TypeScript type narrowing:

```typescript
import { isString, isNumber, isBoolean, isObject, isArray, isFunction } from '@stacksjs/validation'

isString('hello')          // true   -- typeof value === 'string'
isNumber(42)               // true   -- typeof value === 'number' && !Number.isNaN(value)
isNumber(NaN)              // FALSE  -- NaN is explicitly excluded
isBoolean(true)            // true   -- typeof value === 'boolean'
isObject({})               // true   -- typeof === 'object' && !== null && !Array.isArray
isObject([])               // FALSE  -- arrays are excluded
isObject(null)             // FALSE  -- null is excluded
isArray([])                // true   -- Array.isArray()
isFunction(() => {})       // true   -- typeof value === 'function'
isUndefined(undefined)     // true
isNull(null)               // true
isNullOrUndefined(null)    // true
isNullOrUndefined(undefined) // true
```

## Extended Type Guards (`is.ts`)

Additional guards using `getTypeName()` from `@stacksjs/types` and `toString()` from `@stacksjs/strings`:

```typescript
isDef(value)                // true if typeof value !== 'undefined'
isMap(new Map())            // true  -- toString check '[object Map]'
isSet(new Set())            // true  -- toString check '[object Set]'
isPromise(Promise.resolve()) // true -- toString check '[object Promise]'
isSymbol(Symbol())          // true
isDate(new Date())          // true
isRegExp(/test/)            // true
isWindow(globalThis)        // true in browser -- toString check '[object Window]'
isPrimitive(42)             // true (string, number, boolean, null, undefined, symbol)
isPrimitive({})             // false

// Environment detection
isBrowser: boolean          // typeof window !== 'undefined'
isServer: boolean           // typeof document === 'undefined'
```

## Numeric Checks (`is.ts`)

```typescript
isInteger(42)               // true   -- Number.isInteger()
isInteger(42.0)             // true   -- 42.0 is an integer in JS
isFloat(3.14)               // true   -- isNumber && !Number.isInteger
isFloat(42)                 // false

isPositive(5)               // true   -- > 0
isNegative(-5)              // true   -- < 0
isEven(4)                   // true   -- % 2 === 0
isOdd(3)                    // true   -- % 2 !== 0

// Classification functions (return string, not boolean)
isEvenOrOdd(4)              // 'even'
isEvenOrOdd(3)              // 'odd'
isEvenOrOdd('not a number') // 'odd'  -- non-numbers default to 'odd'

isPositiveOrNegative(5)     // 'positive'
isPositiveOrNegative(-5)    // 'negative'
isPositiveOrNegative('x')   // 'negative'  -- non-numbers default to 'negative'

isIntegerOrFloat(42)        // 'integer'
isIntegerOrFloat(3.14)      // 'float'
isIntegerOrFloat('x')       // 'float'  -- non-numbers default to 'float'
```

## Schema Builder (`schema.ts`)

The `schema` object is an instance of `ValidationInstance` from `@stacksjs/ts-validation`. It provides fluent validators for model attribute definitions.

```typescript
import { schema } from '@stacksjs/validation'
```

### Available Schema Types

```typescript
// String types
schema.string()                    // StringValidatorType
schema.string().min(2)             // chain: min length
schema.string().max(100)           // chain: max length
schema.string().email()            // chain: must be email
schema.string().url()              // chain: must be URL
schema.string().matches(/pattern/) // chain: regex match
schema.string().equals('exact')    // chain: exact match
schema.string().alphanumeric()     // chain: alphanumeric only
schema.string().alpha()            // chain: letters only
schema.string().numeric()          // chain: numeric string
schema.string().custom(fn, msg)    // chain: custom validator
schema.text()                      // TextValidatorType (extends StringValidatorType)

// Number types
schema.number()                    // NumberValidatorType
schema.number().min(0).max(100)    // chain: min/max
schema.bigint()                    // BigintValidatorType
schema.integer()                   // IntegerValidatorType
schema.smallint()                  // SmallintValidatorType
schema.float()                     // FloatValidatorType
schema.double()                    // DoubleValidatorType
schema.decimal()                   // DecimalValidatorType

// Boolean
schema.boolean()                   // BooleanValidatorType

// Enum
schema.enum(['draft', 'published', 'archived'])  // EnumValidatorType

// Date/time types
schema.date()                      // DateValidatorType
schema.datetime()                  // DatetimeValidatorType
schema.timestamp()                 // TimestampValidatorType
schema.timestampTz()               // TimestampTzValidatorType (with timezone)
schema.unix()                      // UnixValidatorType
schema.time()                      // TimeValidatorType

// Binary/blob
schema.binary()                    // BinaryValidatorType
schema.blob()                      // BlobValidatorType

// JSON
schema.json()                      // JsonValidatorType

// Password
schema.password()                  // PasswordValidatorType

// Array
schema.array<T>()                  // ArrayValidatorType<T>

// Object
schema.object<T>(shapeSchema?)     // ObjectValidatorType<T>

// Custom
schema.custom<T>(validationFn, message)  // CustomValidatorType<T>
```

### Model Attribute Usage

Schema validators are used in `defineModel()` attribute validation:

```typescript
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default defineModel({
  attributes: {
    name: {
      validation: {
        rule: schema.string().min(2).max(100),
        message: {
          min: 'Name must be at least 2 characters',
          max: 'Name cannot exceed 100 characters',
        }
      }
    },

    email: {
      validation: {
        rule: schema.string().email(),
        message: {
          email: 'Please provide a valid email address',
        }
      }
    },

    price: {
      validation: {
        rule: schema.number().min(1),
        message: {
          min: 'Price must be at least 1',
        }
      }
    },

    status: {
      validation: {
        rule: schema.enum(['active', 'inactive', 'archived']),
        message: {
          enum: 'Invalid status value',
        }
      }
    },

    bio: {
      validation: {
        rule: schema.string().max(500),
        message: {
          max: 'Bio cannot exceed 500 characters',
        }
      }
    },
  }
})
```

### Custom messages

A rule's `message` is one string for any failure of the field, or an object keyed
by rule name: `min`, `max`, `email`, `enum`, `required` and so on. `messageKeys(rule)`
lists the keys a validator takes; `timestamp()` and `date()` take `timestamp` and
`date`. A key named after the field covers failures no rule key matched, unless the
validator has a rule of that name (`email: { email: ... }` is the email rule's).
Action `validations`, `request.validate()`, `validateField()` and model writes all
apply them through `fieldErrorMessages()` from `@stacksjs/validation/messages`, after
validation; none of them sets ts-validation's process-wide message provider.

## Model Validation (`validator.ts`)

### `validateField(modelFile, params)`

Validates request data against a model's attribute rules. Used internally by the framework for API request validation.

```typescript
import { validateField } from '@stacksjs/validation'

// Loads model file, extracts validation rules, validates params
const result = await validateField('User', { name: 'John', email: 'john@example.com' })
```

Behavior:
1. Finds exact model filenames or qualified paths recursively, preferring app overrides
2. Extracts validation rules from model attributes
3. Accepts attribute and snake-case column names, preferring the attribute spelling when both are supplied
4. Applies custom messages to reported failures without executing predicates again or replacing the shared provider
5. Validates through the context-aware object schema
6. Throws `HttpError(422)` with error JSON on validation failure
7. Throws `HttpError(404)` if model not found
8. An optional default excuses absence, never a supplied invalid value

Ambiguous bare model names require a qualified path. Declared fields and conditional
siblings use own properties; inherited values never count as submitted input.

### `customValidate(attributes, params)`

Validates request data against custom attribute rules (not tied to a model):

```typescript
import { customValidate } from '@stacksjs/validation'

const result = await customValidate({
  email: {
    rule: schema.string().email(),
    message: { email: 'Invalid email' }
  },
  age: {
    rule: schema.number().min(18),
    message: { min: 'Must be at least 18' }
  }
}, requestData)
```

Uses `schema.object().shape(ruleObject)` for validation.

### `isObjectNotEmpty(obj)`

```typescript
isObjectNotEmpty({})            // false
isObjectNotEmpty({ a: 1 })      // true
isObjectNotEmpty(undefined)     // false
```

## Error Reporter (`reporter.ts`)

Validation operations start an async-local latest-error scope before their first await.
Successful operations clear prior failures; `getErrors()` returns an independent snapshot.
Standalone adapters that report directly create a scope with `withValidationContext()`:

```typescript
import { reportError, getErrors, withValidationContext } from '@stacksjs/validation'

withValidationContext(() => {
  reportError([{ message: 'Invalid', value: '', field: 'email' }])
  const errors = getErrors() // this scope's latest MessageObject[]
})
```

Interface: `{ message: string, value: string, field: string }`

## Error Reporter Contract (from `rules.ts`)

VineJS-inspired types for the validation pipeline:

```typescript
interface FieldContext {
  value: unknown
  data: any              // top-level object under validation
  meta: Record<string, any>
  mutate: (newValue: any, field: FieldContext) => void
  report: ErrorReporterContract['report']
  isValid: boolean
  isDefined: boolean
  wildCardPath: string   // nested pointer, '*' for array members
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

## Re-exports from @stacksjs/ts-validation

The package re-exports everything from `@stacksjs/ts-validation`, which includes:

- `v` and `schema` -- the validation instance
- `validator` -- the validator library (default export from lib)
- `MessageProvider`, `setCustomMessages` -- custom message handling
- All type definitions (ValidatorType, StringValidatorType, NumberValidatorType, etc.)
- Configuration utilities

## Validation Types (`types/index.ts`)

Local type definitions:
```typescript
interface ValidationResult {
  valid: boolean
  errors?: Array<{ message: string }>
}

interface ValidationRule {
  validate: (value: unknown) => ValidationResult
}

type ValidationBoolean = ValidationRule
type ValidationEnum = ValidationRule
type ValidationNumber = ValidationRule
type ValidationString = ValidationRule
```

## Gotchas
- `isNumber()` in `index.ts` returns FALSE for `NaN` -- this differs from `typeof NaN === 'number'`
- `isObject()` in `index.ts` excludes arrays and null -- `isObject([])` is false
- `isObject()` in `is.ts` uses `toString()` check (`[object Object]`) which also excludes arrays/null but through a different mechanism
- `isPrimitive()` includes null and undefined (6 primitive types: string, number, boolean, null, undefined, symbol)
- Numeric classification functions (`isEvenOrOdd`, etc.) return string defaults for non-numbers rather than throwing
- Schema validators map to database column types -- `schema.integer()` creates an integer column, `schema.string()` creates a varchar, etc.
- `validateField` converts attribute names to snake_case using `snakeCase()` from `@stacksjs/strings`
- `validateField` validates supplied values even when their attributes declare defaults
- Validation error messages are customizable per-rule in model definitions via the `message` object
- The schema export is Stacks' proxy over the underlying validation instance, with typed object/array/enum inference, file validation and conditionals; it is not the same object as the upstream v export
- Custom validators can be added with `schema.custom<T>(fn, message)` for types not covered by built-in validators
- `customValidate` uses `schema.object().shape()` while `validateField` uses `schema.object(ruleObject)` -- slightly different API


## Request, conditional and file validation

The root validate(requestOrRecord, rules, options?) is async, returns the validated payload
and throws HttpError(422) with normalized field errors on failure. Rules are
validators or { rule, message? }. Plain records are application data, including URL,
query and params fields. Native Request bodies and enhanced request.all() are read
directly; jsonBody/formBody adapters remain supported. URL/query/params-only adapters
select { source: 'request' }; { source: 'data' } forces data interpretation.
Returned values contain declared supplied fields, recursively through object shapes
and array.each() elements. Opaque validators retain their accepted values. Use the
returned cleaned payload at the boundary, including action getValidated()/safe().

Schema declarations can use the narrow `@stacksjs/validation/runtime` entry.
The schema proxy adds typed object/array/enum inference and conditional rules:
when(sibling, literalOrPredicate, refine) applies cross-field refinements through
objectWithContext, action validations, model writes and validateModelInput.
Model contexts recognize attribute/column aliases. Creates include declared defaults;
partial updates validate supplied fields and siblings without loading stored values.
Refinements preserve reusable schemas. sometimes has the underlying optional/empty-value semantics.
Read object-with-context.ts before treating presence-only rules as stricter than
they are. Inferred object shapes are native, not a hand-written request interface.

schema.file().required().image().mimeTypes([...]).maxBytes(n).minBytes(n).
extensions([...]).custom(fn) provides FileLike validation. image(), mimeTypes() and
extensions() trust what the client claimed. Two rules read the bytes:

- `mime([...])` needs the claimed type allowed AND the first bytes to sniff as an
  allowed type (`detectMimeFromMagicBytes`), so a `.png` holding PHP is refused.
  Container families count (a .docx sniffs as zip, a .mov as mp4); types the
  sniffer cannot place (text, CSV) fall back to the claim.
- `clean()` runs `@stacksjs/malware` on the bytes (see stacks-malware): a
  detection is quarantined and refused, an unanswered scan is refused while
  `failClosed` is on. The verdict is remembered on the underlying File, so a
  later `Storage.put()` of the same upload does not scan again.

Write them in the order they run: size, then mime, then clean
(`schema.file().maxBytes(n).mime(['image/png']).clean()`). The router runs the
synchronous rules first and the byte-reading ones (`validateAsync`) only after
those pass, mime before clean, so an oversized or mislabelled file is never
scanned. Actions without such rules keep the synchronous validation path.
An upload is a class instance (the router's `UploadedFile`); a plain object, which
is what a JSON body gives for the same field name, is refused.

registerRule/getCustomRule, unique(table,column,exceptId?), exists(table,column)
and validateFieldAsync support application async validation. These helpers propagate query failures
instead of approving unchecked values. Keep operational failures separate from invalid input. Validate
uniqueness at the durable write boundary and handle a uniqueness violation there.

A refused request is answered by what the caller asked for: a script or an API
client gets the 422 body, and a browser that submitted an HTML form is sent
back to its page with the messages and what it posted, which the page reads
with `requestContext.error(field)` and `requestContext.old(field)`
(stacksjs/stacks#3309). The whole of it is in the stacks-actions skill, under
"A refused form goes back to its page".

Local is.ts helpers and legacy rules/type declarations are not
automatically all public exports from the root.

Source: `storage/framework/core/validation/src/index.ts`, runtime.ts,
schema.ts, request-validator.ts, conditional.ts, file-validator.ts and validator.ts.
Tests: conditional.test.ts, conditional-boundaries.test.ts, input-contracts.test.ts,
boundary-e2e.test.ts, file-validator.test.ts, async-rules.test.ts,
runtime-entry.test.ts and type-inference.test-d.ts under core/validation/tests.

## Custom action input

`@stacksjs/validation/input` is a dependency-free boundary for custom actions:

```ts
import { readJsonObject, parsePositiveId, parseTextInput, parseNumberInput,
  parseBooleanInput, validateModelInput } from '@stacksjs/validation/input'

const body = await readJsonObject(request)
const id = parsePositiveId(request.params.id)
const title = parseTextInput(body.title, 'title', true)
const amount = parseNumberInput(body.amount, 'amount', 0, 100000, true)
const enabled = parseBooleanInput(body.enabled, 'enabled')
validateModelInput(MyModel, { title })
```

Failures throw `InputValidationError` with `status: 422`. JSON must be an object;
text never coerces objects or silently truncates; numeric input rejects booleans,
non-finite values, unsafe whole numbers and anything but decimal notation (`0x10`
is not 16), and an identifier is decimal digits only. Optional text/number input returns
null, and absent boolean input returns undefined. Boolean input accepts JSON
booleans and the explicit form values `true`, `false`, `1`, `0` and their strings,
and a checkbox's `on` and `off`.

Numeric bounds reject NaN and inverted intervals; -Infinity and Infinity explicitly
mean an unbounded lower/upper endpoint. Text maxLength requires a nonnegative safe
integer. Invalid configuration throws RangeError even for absent optional input.
Unsafe whole numbers are rejected whether or not integer-only input was requested.

`validateModelInput` checks only supplied fields using `getDefinition()` rules.
The action still selects writable fields, requires creation fields and validates
relationships. Use the transaction callback executor for all atomic persistence.
Root and narrow input imports share the same error constructor.

## Reusable boundary and stored-value rules

`parseTextInput(value, field, required?, maxLength?)` rejects overlong text
rather than truncating it; `maxLength` counts characters, as a database column
does, not UTF-16 units. `parseEnumInput(value, field, choices)` requires
exact string membership; it never stringifies an object or boolean.
`storedBoolean(value, fallback)` decodes SQL/form 0/1, false/true and on/off; the
caller explicitly chooses the fallback for missing or corrupt stored data.
Partial model validation accepts attribute names and their snake-case column
spelling, including camel-case definitions.

`positiveIdOrNull(value)` is the nullable adapter for optional identifiers and
record serializers; it uses the same safe-integer and type rules as parsePositiveId.
