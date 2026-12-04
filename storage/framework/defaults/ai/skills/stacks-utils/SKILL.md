---
name: stacks-utils
description: Use for utility helpers - arrays, collections, objects, strings, slugs, datetime, path, shell, enums, faker, calendar, whois, merge, YAML. Covers @stacksjs/utils.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Utilities

Umbrella package providing utility functions plus re-exports from specialized packages.

## Key Paths
- Core package: `storage/framework/core/utils/src/`
- Package: `@stacksjs/utils`

## Architecture

The `index.ts` re-exports from these local modules:
- `clean.ts` - project cleanup (`cleanProject()`)
- `config.ts` - config builder re-exports from `@stacksjs/config`
- `equal.ts` - deep equality
- `export-size.ts` - re-exports from `size.ts`
- `find.ts` - find Stacks projects on filesystem
- `git.ts` - git status check
- `hash.ts` - path hashing for cloud deploy
- `helpers.ts` - project helpers (env, YAML, version, npm scripts, etc.)
- `macroable.ts` - dynamic method registration on classes
- `versions.ts` - semver comparison via `Bun.semver`
- `merge.ts` - deep object merge (defu replacement)
- `detect.ts` - indentation and newline detection
- `debounce.ts` - debounce, throttle, delay
- `bytes.ts` - byte formatting and parsing
- `colors.ts` - ANSI terminal color output
- `markdown.ts` - markdown table generation
- `size.ts` - file/export size calculation
- `observer.ts` - ResizeObserver polyfill
- `pipeline.ts` - Pipeline class for data transformation chains

Also re-exports from `@stacksjs/browser`:
```typescript
export * as browserUtils from '@stacksjs/browser'
export { clamp, notNullish, retry, useOnline } from '@stacksjs/browser'
```

## Glob boundary

```typescript
import { glob } from '@stacksjs/storage'
```

Glob belongs to `@stacksjs/storage`; it is not re-exported from the utils root.

## Safe serialization and typed composition

`safeJsonParse(text, fallback?)` and `safeJsonParseResult` make parse failure
behavior explicit. A parse generic result type is a caller annotation, not
validation of untrusted JSON.
Validate decoded objects at the request boundary before treating them as a
model, config, or provider payload.

`safeJsonStringify` returns `string | undefined`, matching JSON for unsupported
roots (undefined, functions and symbols). Shared non-cyclic objects serialize
at every occurrence; only ancestor cycles become `[Circular]`. BigInts become
decimal strings. User getters and `toJSON` methods can still throw.

`pipe(value, ...steps)` applies ordinary typed unary functions left to right.
`piped(...steps)` returns the composed function and `tap(effect)` returns a
pass-through step. These differ from middleware-style `Pipeline`, whose pipes
receive a next function. Choose the simple function seam for data transforms.

`isDeepEqual` now compares Date, RegExp, Map, Set, typed arrays and ArrayBuffers
by value and tracks active circular pairs. Cycle topology/sharing need not
match when fields are structurally equal. Objects require matching own
enumerable string keys. Arrays distinguish a hole from an own undefined slot;
two corresponding holes compare equal. Host objects and Errors remain identity
comparisons. Read retained equal tests for a non-plain object rather than
assuming every object with similar printable fields is equal.

`retry` (re-exported from the browser package) validates a finite non-negative
safe-integer retry count before work starts. It runs once plus that retry budget.
Delay and factor must be finite non-negative numbers. `calculateDelay` saturates
exponential/jitter output at 2147483647 ms, preventing platform timeout overflow
from turning long backoffs into rapid retries.

`setEnvValue` preserves literal dollar replacement sequences for existing and
appended keys. Unknown-error helpers guard accessors/proxies and return safe
fallbacks instead of replacing the original error during extraction.

## Disclosed References

Load these reference files only when the task touches their scope:

- [Stacks Utils Module Reference](references/module-catalog.md) - API details for deep merge, debounce/throttle, colors, bytes, size, Pipeline, markdown tables, YAML, Macroable, ResizeObserver, deep equality, versions, detection, project/git/clean helpers, config builders, and hashes.

## Gotchas
- `merge()` concatenates arrays instead of replacing them -- this differs from spread/Object.assign behavior
- `mergeDefaults()`/`defu()` gives precedence to the FIRST argument (the object), not the defaults
- Color functions only work in terminal environments -- check `supportsColor()` first
- `debounce` does NOT support `maxWait`; choose throttle when the desired
  behavior is a bounded invocation rate, not a guaranteed execution deadline.
- `throttle.cancel()` exists but there is no `throttle.flush()`
- Pipeline uses `reduceRight` internally so pipes execute in array order, not reverse
- YAML operations use `Bun.YAML` -- `dumpYaml` falls back to `JSON.stringify` if `Bun.YAML.stringify` is unavailable
- `detectIndent` in utils (`detect.ts`) is a different, simpler implementation than the one in strings (`detect-indent.ts`)
- `isDeepEqual` uses `getTypeName` from `@stacksjs/types` for type checking
- Version comparison uses `Bun.semver.order()` which returns -1, 0, or 1
- `cleanProject()` removes lock files and generated artifacts using native filesystem
  operations, including nested framework `dist` and `node_modules` directories.
  Symlink entries may be unlinked as artifacts, but aliased parents and external
  targets are never traversed.

## Related Skills

Load the dedicated utility skill when working directly on one of these modules:
- [stacks-arrays](../stacks-arrays/SKILL.md), [stacks-collections](../stacks-collections/SKILL.md), [stacks-objects](../stacks-objects/SKILL.md), [stacks-strings](../stacks-strings/SKILL.md), [stacks-slug](../stacks-slug/SKILL.md)
- [stacks-datetime](../stacks-datetime/SKILL.md), [stacks-path](../stacks-path/SKILL.md), [stacks-shell](../stacks-shell/SKILL.md), [stacks-enums](../stacks-enums/SKILL.md), [stacks-faker](../stacks-faker/SKILL.md), [stacks-calendar](../stacks-calendar/SKILL.md), [stacks-whois](../stacks-whois/SKILL.md)
