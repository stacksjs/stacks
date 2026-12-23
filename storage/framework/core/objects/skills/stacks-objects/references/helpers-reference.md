# Object Helpers, Deep Merge, Typed Keys/Entries, and Path Transforms Reference

## Contents
- [Core functions (`index.ts`)](#core-functions-indexts)
- [Typed transforms and persistent paths (`transform.ts`, `@stacksjs/objects/transform`)](#typed-transforms-and-persistent-paths-transformts-stacksjsobjectstransform)
- [Type & safety guarantees](#type--safety-guarantees)

## Core functions (`index.ts`)

- `objectMap<K, V, NK, NV>(obj, (key, value) => [NK, NV] | undefined): Partial<Record<NK, NV>>`: maps/renames/swaps entries and omits entries returning `undefined` (via `Object.fromEntries` + `notNullish` from `@stacksjs/utils`). Returns a new partial record.
- `deepMerge<T, S>(target, ...sources): DeepMerge<T, S>`: recursively merges plain objects left-to-right **mutating `target`** (returns same reference). Uses `isObject()` (`@stacksjs/validation`) + `!Array.isArray()`. Arrays, `Date`, `Map`, `Set`, and class instances are replaced atomically (not merged). Tracks source graphs per overlay so self/mutual cycles and shared nodes terminate safely. `DeepMerge<T, S>` lives in `core/types/src/utils.ts`.
- `objectPick<O, T>(obj, keys, omitUndefined = false): Pick<O, T>`: returns a new object with existing keys (`k in obj`); `omitUndefined: true` also skips `undefined` values.
- `clearUndefined<T>(obj): T`: **mutates** `obj` via `delete obj[key]` for `undefined` values only (preserves `null`, `0`, `''`, `false`); returns same reference.
- `isKeyOf<T>(obj, k): k is keyof T`: type guard using `k in obj`.
- `objectKeys<T>(obj): Array<ObjectStringKey<T>>`: stricter `Object.keys` (stringifies numeric keys, excludes symbols, template-literal key types).
- `objectEntries<T>(obj): Array<ObjectStringEntry<T>>`: stricter `Object.entries` with explicit return types for built declarations.
- `hasOwnProperty<T>(obj, v): boolean`: null-safe `Object.prototype.hasOwnProperty.call` (returns `false` for `null`/`undefined`).

## Typed transforms and persistent paths (`transform.ts`, `@stacksjs/objects/transform`)

Re-exported from root and shipped standalone at `@stacksjs/objects/transform` (tests: `core/objects/tests/transform.test.ts`):
- `omit(obj, keys)` (normalizes numeric exclusions to string keys), `pickBy(obj, pred)`, `omitBy(obj, pred)`, `mapValues(obj, fn)` (preserves optional props, omits symbols), `mapKeys(obj, fn)`, `invert(obj)`, `isEmptyObject(obj)`.
- `getPath(source, path, fallback?)`: reads nested path via an array (`['items', 0, 'name']`, not a dot-string parser). Always returns `unknown` even with a fallback - narrow before use.
- `setPath(source, path, value)`: persistent update copying containers along the path and sharing unaffected siblings. Array `length` updates follow native length semantics and reject invalid lengths. Paths are application-owned (not an authorization boundary).

## Type & safety guarantees

- **Prototype pollution safety:** `"__proto__"` is treated as ordinary data (`deepMerge` skips it and merges only own properties; transforms use `Object.fromEntries`), so untrusted input cannot mutate prototypes.
- **Path type inference:** normalizes numeric/string aliases and distributes finite union steps; broad string/number/template steps and open index-signature objects resolve to `unknown`; length changes drop fixed tuple guarantees and generic arrays allow holes; numeric-looking named keys (`-1`, `1.5`) preserve their own value types.
- **Callback arg order:** check each transform's signature (`objectMap` takes `(key, value)`, which is not universal across helpers). Use `objectPick` for key lists and `pickBy` for predicates.
