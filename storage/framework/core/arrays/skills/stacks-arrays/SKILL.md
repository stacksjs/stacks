---
name: stacks-arrays
description: Use for array and statistics helpers - average, median, percentile, unique, flatten, partition, sample, Arr facade.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Array Utilities

Pure array manipulation, substring containment, population statistics, typed transforms (`groupBy`, `sortBy`, `chunk`, `zip`), daily series merging, and the `Arr` facade (`@stacksjs/arrays`). For fluent chained pipelines, see `@stacksjs/collections`.

## Key Paths & Entrypoints

- Core package: `storage/framework/core/arrays/src/` (`index.ts`, `arr.ts`, `helpers.ts`, `contains.ts`, `math.ts`, `transform.ts`, `macro.ts`)
- `@stacksjs/arrays` - standalone functions, `arr` namespace, `Arr` facade
- `@stacksjs/arrays/series` - browser-safe `mergeDailySeries` and `summarizeSeries`

## Quick Usage

```typescript
import { Arr, groupBy, median, partition, percentile, sortBy, unique } from '@stacksjs/arrays'
import { mergeDailySeries, summarizeSeries } from '@stacksjs/arrays/series'

const [odds, evens] = partition([1, 2, 3, 4], n => n % 2 !== 0)
const byRole = groupBy(users, u => u.role)
const sorted = sortBy(items, { by: i => i.score, order: 'desc' })
const p95 = percentile(latencies, 95)
Arr.random(items, 3) // filters out null/undefined
```

## When to Read References

- Open [references/helpers-reference.md](references/helpers-reference.md) for all `helpers.ts`, `contains.ts`, `math.ts`, `transform.ts`, `Arr` vs `arr`, and `@stacksjs/arrays/series` signatures and edge-case rules.

## Gotchas

- `shuffle()`, `move()`, and `remove()` **mutate** the original array in place (`remove` returns boolean, not the removed item); `sample()` can return duplicates.
- `contains(needle, haystack)` does **substring** matching (`needle.includes(hay)`), not array membership.
- Statistical functions throw on empty arrays (except `sum` -> `0`, `product` -> `1`), and `variance`/`standardDeviation` compute **population** metrics (divide by `N`, not `N - 1`).
- `Arr` does **not** include advanced stats (`variance`, `standardDeviation`, `zScore`, `percentile`, `interquartileRange`, `covariance`, `product`, `min`, `max`); import those directly. Root `arr` is the module namespace (not `Arr`, and lacks `Arr.random`).
- `compact()` removes only `null`/`undefined` (preserves `false`, `0`, `''`); `minBy`/`maxBy` return the element, not the extracted value.
