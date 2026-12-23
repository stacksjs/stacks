---
name: stacks-objects
description: Use for type-safe object helpers - deepMerge, map/transform, strict keys, typed entries/pick, and DeepMerge types.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Object Utilities

Type-safe object helpers (`objectMap`, `deepMerge`, `objectPick`, `clearUndefined`, `isKeyOf`, `objectKeys`, `objectEntries`, `hasOwnProperty`) plus immutable transforms and array-path accessors (`@stacksjs/objects`).

## Key Paths & Entrypoints

- Core package: `storage/framework/core/objects/src/` (`index.ts`, `transform.ts`)
- Dependencies: `@stacksjs/types` (`DeepMerge`), `@stacksjs/utils` (`notNullish`), `@stacksjs/validation` (`isObject`)
- `@stacksjs/objects` - all core helpers and transforms
- `@stacksjs/objects/transform` - pure standalone `omit`, `pickBy`, `omitBy`, `mapValues`, `mapKeys`, `invert`, `isEmptyObject`, `getPath`, `setPath`

## Quick Usage

```typescript
import { clearUndefined, deepMerge, getPath, objectEntries, objectKeys, objectMap, objectPick, setPath } from '@stacksjs/objects'

objectMap({ a: 1, b: 2 }, (k, v) => k === 'b' ? undefined : [k, v * 2]) // { a: 2 }
objectPick(user, ['id', 'name'], true)                                   // new object; skips undefined
const keys = objectKeys(user)                                            // ('id' | 'name')[]
const entries = objectEntries(user)                                      // strictly typed tuples
const name = getPath(data, ['items', 0, 'name'])                         // path array (returns unknown)
const next = setPath(data, ['items', 0, 'name'], 'Ada')                  // persistent copy
```

## When to Read References

- Open [references/helpers-reference.md](references/helpers-reference.md) for full signatures, cycle-safe `deepMerge` semantics, `omit`/`pickBy`/`omitBy`/`mapValues`/`mapKeys`/`invert`/`isEmptyObject`, path type inference rules, and prototype-safety details.

## Gotchas

- `deepMerge()` and `clearUndefined()` **mutate** their input/target in place and return the same reference (`objectPick`, `objectMap`, and `setPath` return new objects). `@stacksjs/utils` `merge`/`defu` is a separate non-mutating merge.
- `deepMerge()` replaces arrays, `Date`, `Map`, `Set`, and class instances atomically (never merges arrays) and ignores `"__proto__"` keys.
- `clearUndefined()` removes only `undefined` (keeps `null`, `0`, `''`, `false`); `objectPick()` keeps `undefined` keys unless `omitUndefined = true`.
- `getPath` / `setPath` take a **path array** (`['items', 0, 'name']`), not a dot-string; `getPath` returns `unknown` even with a fallback.
- `hasOwnProperty(obj, key)` is null-safe (returns `false` for `null`/`undefined`).
