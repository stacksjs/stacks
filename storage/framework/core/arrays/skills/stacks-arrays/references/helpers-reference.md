# Arrays Manipulation, Containment, Statistics, Transforms, and Series Reference

## Contents
- [Manipulation (`helpers.ts`)](#manipulation-helpersts)
- [Substring containment (`contains.ts`)](#substring-containment-containsts)
- [Statistics (`math.ts`)](#statistics-matht)
- [Typed transformations (`transform.ts`)](#typed-transformations-transformts)
- [`Arr` facade vs `arr` namespace](#arr-facade-vs-arr-namespace)
- [Daily series with provenance (`@stacksjs/arrays/series`)](#daily-series-with-provenance-stacksjsarraysseries)

## Manipulation (`helpers.ts`)

- `toArray(value)` (uses `Arrayable<T>`, `Nullable<T>` from `@stacksjs/types`): `null`/`undefined` -> `[]`, wraps scalars, passes arrays.
- `flatten(array)`: fully recursive flatten (`null` -> `[]`).
- `mergeArrayable(...items)`: merges arrays, scalars, and ignores `null`/`undefined`.
- `uniq(arr)` / `unique(arr)`: `Set`-based dedup; `uniqueBy(arr, equalFn)`: custom comparator.
- `last(arr)`, `at(arr, index)` (supports negative indexing).
- **Mutating helpers:** `remove(arr, value)` (mutates in place, returns boolean), `move(arr, from, to)` (splices in place, negative index supported), `shuffle(arr)` (Fisher-Yates in place).
- `sample(arr, count)`: independent random picks (may repeat).
- `clampArrayRange(arr, n)`: clamps index to `0..arr.length - 1` (uses `clamp()` from `@stacksjs/browser`).
- `partition(arr, ...filters)`: up to 6 `PartitionFilter<T>` predicates (`(item, index, array) => any`), returning `[...matchedPerFilter, unmatched]`.

## Substring containment (`contains.ts`)

Operates on `string[]` using **substring** `needle.includes(hay)` (not array membership):
- `contains(needle, haystack)` - true if `needle` contains any substring in `haystack`
- `containsAll(needles, haystack)` - every needle contains a haystack substring
- `containsAny(needles, haystack)` - at least one needle contains a haystack substring
- `containsNone(needles, haystack)` - no needle contains any haystack substring
- `containsOnly(needles, haystack)` - implemented as `containsAll(haystack, needles)` (reversed args)
- `doesNotContain(needle, haystack)` - true if `needle` contains none of `haystack`

## Statistics (`math.ts`)

Expects `number[]`; throws on empty arrays except `sum` (`0`) and `product` (`1`):
- Aggregates: `sum`, `product`, `min`, `max`, `range` (`max - min`).
- Central tendency: `average` / `avg`, `median`, `mode` (first most-frequent on tie).
- Dispersion (population formulas, divide by `N`, scaled centered arithmetic): `variance`, `standardDeviation`.
- Advanced: `zScore(arr, value)`, `percentile(arr, p)` (`0..100`, linear interpolation; throws `RangeError` outside `0..100`), `interquartileRange(arr)` (`Q3 - Q1`; 1 element -> `0`), `covariance(a, b)` (throws on mismatched lengths).

## Typed transformations (`transform.ts`)

Also available on the root `arr` namespace (source `core/arrays/src/transform.ts`, tests `tests/transform.test.ts`):
- Grouping/indexing: `groupBy`, `keyBy` (last key wins), `countBy`.
- Sorting: `sortBy(array, ...selectors)` copies first, supports `{ by, order: 'desc' }`, evaluates each selector once per element, preserves stable ties.
- Selected aggregates: `sumBy`, `meanBy` (`undefined` on empty), `minBy`, `maxBy` (return the element, keep infinities, ignore `NaN`, first wins ties).
- Pairing & sets: `zip`, `zipWith` (stop at shorter input), `unzip`, `difference` (keeps first-input duplicates), `intersection`, `union`.
- Slicing & builders: `chunk` (positive integer size), `compact` (drops `null`/`undefined` only, keeps `false`/`0`/`''`), `splitAt` (negative index ok), `splitWhen`, `times` (non-negative integer), `take`, `takeLast`, `drop`, `dropLast` (truncate fractions toward zero, clamp negative/`NaN` to 0, `Infinity` = entire array).

## `Arr` facade vs `arr` namespace

- `Arr` (`macro.ts`): wraps manipulation (`toArray`, `flatten`, `mergeArrayable`, `unique`, `uniqueBy`, `last`, `at`, `remove`, `move`, `clampArrayRange`, `shuffle`, `sample`, `random` [filters nulls], `partition`), containment (`contains*`, `doesNotContain`), and basic stats (`sum`, `average`, `avg`, `median`, `mode`, `range`). Does **not** expose `variance`, `standardDeviation`, `zScore`, `percentile`, `interquartileRange`, `covariance`, `product`, `min`, or `max`.
- Lowercase `arr` exported at root is the module namespace from `arr.ts` (all standalone functions, no facade-only `random`).

## Daily series with provenance (`@stacksjs/arrays/series`)

Browser-safe entrypoint:
- `mergeDailySeries(rows, sourcePriority)`: selects one finite numeric value per calendar day and field using `sourcePriority` fallback per field. Input rows: `{ day, source, values, updatedAt? }`; output: `{ date, values, sources }`. Same-source ties prefer newer `updatedAt`; ignores invalid dates, blanks, booleans, and non-finite numbers; preserves `0`.
- `summarizeSeries(points)`: reports count, latest, average, and extrema over `{ date, value, source? }` without rounding.
