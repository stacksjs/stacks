---
name: stacks-cache
description: Use for caching - memory/Redis drivers, cache-aside (getOrSet), TTLs, and cache stats. Covers @stacksjs/cache and config/cache.ts.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Cache

Use `@stacksjs/cache` for cache-aside reads, explicit TTLs and invalidation.
Read `config/cache.ts` and the selected factory before assuming shared state.

## API and TTL

~~~ts
import { cache } from '@stacksjs/cache'

await cache.set('product:42', { name: 'Widget' }, 60)
const product = await cache.get<{ name: string }>('product:42')
const products = await cache.mget<{ name: string }>(['product:42', 'product:43'])
// mget returns a record keyed by cache key, not an array.
~~~

- TTL is in seconds. Zero means forever; an omitted TTL uses the store's
  default. For the `cache` export that is `ttl` from config/cache.ts (3600 as
  shipped) on every driver, memory included, so a value set with no TTL
  expires after an hour. The `memory` export is a separate in-process
  instance with no default expiry.
- `setForever` stores without expiry; `getTtl` reads the absolute expiry in epoch
  milliseconds (zero for forever); `ttl(key, seconds)` updates it.
  Missing or expired values are undefined.
- `mset([{ key, value, ttl? }])` writes entries. `del(keyOrKeys)` and
  `deleteMany(keys)` return counts; `remove(key)` returns void.
- `has/missing/take`, `keys(pattern?)`, `getStats`,
  `clear/flush` and `close/disconnect` provide the remaining facade API.
  Consult the driver before relying on take for a distributed atomic claim.

## Cache-aside and concurrent misses

`getOrSet(key, fetcher, ttl?)` computes and stores only on a miss.
`remember(key, ttl, callback)` is its Laravel-style argument order;
`rememberForever(key, callback)` uses TTL zero.

Concurrent misses share a promise within one StacksCache instance. Its bounded
inflight timeout rejects every joined caller and frees that slot for retry.
The underlying fetcher continues running after timeout; this is not cancellation
or a lock shared across worker processes. For a distributed lock, inspect the
re-exported CacheLock contract and selected driver separately.

## Drivers

`createMemoryCache(options?)` accepts stdTTL, checkPeriod, maxKeys, useClones
and prefix. Clone-on-read/write is enabled by default.
`createRedisCache(options?)` accepts a URL, or host/port/username/password/
database/TLS, plus TTL/prefix options. A URL wins; otherwise the parts build
one, and `REDIS_URL` applies only when neither is given. `createSingleStoreCache(options?)` exposes the
experimental SQL-backed cache. `createSqliteCache(options?)` keeps entries in
a table of a SQLite file (`path`, `table`, `prefix`, `stdTTL`), so they outlive
the process: use it for results that are expensive and safe to keep across
deploys, pointing `path` at a file the deploy preserves (the app's own SQLite
database works; the table is the driver's alone). `createCache(driver,
options?)` selects one of memory, redis, singlestore or sqlite.

SQLite TTLs, including `stdTTL`, must be finite non-negative seconds with
representable expiry timestamps. Zero alone means forever; fractions work.
Invalid TTLs throw RangeError before publication; invalid `mset` entries roll
back the batch. `getTtl` evicts expired entries instead of reporting stale
metadata. `mget` preserves special keys such as `__proto__` as own properties.
SQLite key globs are case-sensitive, with only `*` a wildcard; `?`, brackets,
percent, underscore and backslash are literal. An empty pattern matches an
empty key, while an omitted pattern lists all live keys in the prefix.

The `cache` export is the driver `config/cache.ts` selects, with its `prefix`
and `ttl` applied on every driver (memory also takes `maxKeys`, `useClones`
and `drivers.memory`), resolved on first use and once the app's config has
loaded. It is the shared `memory` instance only when the config sets none of
those. The shipped config sets them, so there `cache` and `memory` are two
stores: a value written through one is not visible through the other.
`cacheFromConfig(settings?)` builds the same choice explicitly;
`resetConfiguredCache()` forgets it.
`config/cache.ts` reads `REDIS_URL`, `REDIS_HOST`, `REDIS_PORT`,
`REDIS_USERNAME`, `REDIS_PASSWORD` and `REDIS_DB`, as `config/queue.ts` does.

The Redis cache lists, flushes and counts every key under `<prefix>:`, so its
prefix must not contain another subsystem's namespace: the queue keeps
`stacks:queue`, failed jobs `stacks:failed`, batches `stacks:batches` and
realtime `stacks:realtime:`. The shipped prefix is `stacks:cache`. An app still
on `stacks` flushes its job queue with its cache on a shared Redis;
`cacheFromConfig` warns once, and `redisNamespacesInside(prefix)` lists what a
prefix holds.
The capability registry proves memory, a versioned Redis core/TTL contract, a
connection built from host and port, and namespace isolation from the queue
and realtime; TLS/authenticated Redis deployments need separate provider
evidence. SingleStore
has no dedicated service conformance matrix. Source:
`storage/framework/core/config/src/capabilities.ts`.

## Tag invalidation and advanced patterns

`StacksCache.tags(['products', 'tenant-7'])` creates a TaggedCache supporting
put/set/setForever, remember/rememberForever, get/has and flush. Each tagged
key gets an index entry of its own on the same backend, carrying the key's TTL,
so a flush deletes what every process on a shared backend tagged, and the index
does not outlive its keys. Flush lists the tag with `keys()`, which is a SCAN on
Redis rather than a blocking KEYS. Process persistence depends on the backend. Tags label
shared keys rather than granting tenant authorization. Construct an explicit
tenant key/prefix as well when isolation matters.

The package also re-exports CacheAsidePattern, MultiLevelPattern,
RefreshAheadPattern, WriteThroughPattern, BatchOperations, CacheInvalidation,
CacheLock, CircuitBreaker, memoize and RateLimiter from ts-cache. Read the
installed upstream types before using these advanced classes; their signatures
are distinct from StacksCache and auth's RateLimiter.

## Gotchas

- Keep the Redis cache prefix (`stacks:cache`) disjoint from queue (`stacks:queue`), failed jobs (`stacks:failed`), batches (`stacks:batches`), and realtime (`stacks:realtime:`); using bare `stacks` flushes your job queue when the cache flushes.
- Tags label shared entries for grouped invalidation; they do not enforce tenant isolation. Include tenant/owner scope in `cacheKey(namespace, deps)` as well.
- `@stacksjs/cache/key` is pure and browser-bundleable; the root `@stacksjs/cache` entrypoint pulls in server drivers (Redis/SQLite).
- Re-exported `ts-cache` classes (`RateLimiter`, `CacheLock`, `CircuitBreaker`) have distinct signatures from `StacksCache` and `@stacksjs/auth`'s `RateLimiter`.

## Source and verification

`storage/framework/core/cache/src/drivers/index.ts` is the facade/factory
contract. `drivers/singlestore.ts` owns the experimental backend and
`drivers/sqlite.ts` the durable file-backed one (`sqlite-cache.test.ts`).
Retained tests: `ttl.test.ts`, `getorset-timeout.test.ts`,
`tagged-flush-race.test.ts`, `tag-index-processes.test.ts`,
`sqlite-concurrent-open.test.ts`, `redis-contract.test.ts`,
`redis-config-connection.test.ts`, `redis-namespaces.test.ts` and
`cache-factory.test.ts` under `core/cache/tests/`.

## Representation-aware keys

`cacheKey(namespace, dependencies)` creates a deterministic key from named
primitive dependencies. Include owner/tenant scope, content version and every
setting affecting the result (for example privacy, locale or theme). Property
order does not change it; delimiter-containing strings cannot collide. Null
and undefined remain distinct. This constructs identity; it does not observe
settings, grant authorization or invalidate already issued public URLs.
The narrow `@stacksjs/cache/key` entry is pure and browser-bundleable.
