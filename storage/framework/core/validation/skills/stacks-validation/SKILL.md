---
name: stacks-validation
description: Use for runtime type guards, numeric checks, model schema builder, and request validation.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Validation

Schema builder (`schema`), request/model/file validation, custom validators (`app/Validators/`), dependency-free boundary parsers (`@stacksjs/validation/input`), and runtime type guards.

## Key Paths & Entrypoints

- Core package: `storage/framework/core/validation/src/` (`index.ts`, `runtime.ts`, `schema.ts`, `request-validator.ts`, `conditional.ts`, `file-validator.ts`, `validator.ts`, `reporter.ts`, `rules.ts`, `is.ts`)
- `@stacksjs/validation` - root exports (`schema`, `v`, `validate`, `validateField`, `customValidate`, `defineValidator`, `Rule`, `reportError`, `getErrors`, `withValidationContext`, type guards)
- `@stacksjs/validation/runtime` - narrow schema entry for model/config definitions
- `@stacksjs/validation/input` - dependency-free custom action parsers (`readJsonObject`, `parsePositiveId`, `parseTextInput`, `parseNumberInput`, `parseBooleanInput`, `parseEnumInput`, `parseEnumListInput`, `parseObjectInput`, `parseArrayInput`, `parsePositiveIdListInput`, `positiveIdOrNull`, `storedBoolean`, `validateModelInput`)

## Tested Boundary Contracts

- **Model defaults vs supplied input:** `validateField(modelFile, params)` applies custom messages without executing predicates again or replacing the shared provider; an optional default excuses absence, never a supplied invalid value.
- **Async-local error scope:** validation operations start an async-local latest-error scope before their first await (`withValidationContext()`, `getErrors()` returns an independent snapshot).
- **Async DB rules:** `unique()`, `exists()`, `registerRule()`, and `validateFieldAsync()` propagate query failures instead of approving unchecked values; still enforce durable `UNIQUE` indexes at write time.
- **File uploads:** chain in execution order `schema.file().maxBytes(n).mime(['image/png']).clean()` so sync checks run before magic-byte sniffing (`mime()`) and malware scanning (`clean()`).
- **Custom validators:** place in `app/Validators/<Name>.ts` (`./buddy make:validator <Name>`), alias in `app/Validators.ts` via `defineValidators(...)`; built-ins are `Unique`, `Exists`, `UniqueEmail`, `Slug`, `SafeUrl`, `Timezone`, `CurrencyCode`, `Uuid`, `MinorUnits`, `E164Phone`, `Domain`, `IpAddress`, `IsoDate`, `HexColor`, `Handle`. Sync rules run before async `validate()`/`transform()`; uncaught DB errors return 500, not 422.
- Evidence tests under `core/validation/tests/`: `conditional-boundaries.test.ts`, `input-contracts.test.ts`, `boundary-e2e.test.ts`, `async-rules.test.ts`, `conditional.test.ts`, `file-validator.test.ts`, `runtime-entry.test.ts`, `type-inference.test-d.ts`.

## When to Read References

- [references/rules-and-schemas.md](references/rules-and-schemas.md) - `validate()`, `validateField()`, `customValidate()`, `FieldContext`/`ErrorReporterContract`, conditional `when()`, file `mime()`/`clean()`, full `@stacksjs/validation/input` parser specs, and `app/Validators/` details.
- [references/guards-and-schema-api.md](references/guards-and-schema-api.md) - `is*` type guards, numeric helpers, schema builder rules, and TypeScript types.

## Gotchas

- `isNumber()` returns `false` for `NaN`; `isObject()` excludes arrays and `null`; `isPrimitive()` includes `null` and `undefined`.
- `schema` is Stacks' proxy over `@stacksjs/ts-validation` (adds typed object/array/enum inference, file rules, and `when()` conditionals) - it is not identical to raw `v`.
- Schema validators also drive database column types (`schema.integer()` -> integer column, `schema.string()` -> varchar). Custom validators can use `schema.custom<T>(fn, message)`.
- `validateField` converts attribute names to snake_case via `snakeCase()` and validates supplied values even when defaults exist; `customValidate` uses `schema.object().shape()` while `validateField` uses `schema.object(ruleObject)`.
- Numeric classification helpers (`isEvenOrOdd`, etc.) return string defaults for non-numbers instead of throwing. Local `is.ts` helpers are not all re-exported from root.
- Always use the cleaned payload returned by `validate()` / `request.getValidated()` / `request.safe()` at boundaries instead of raw `request.all()`.
