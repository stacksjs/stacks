/**
 * Distributed / cross-driver atomic locks built on top of cache `add()`.
 *
 * Works across every Stacks cache driver (memory, LRU, SQLite, Redis,
 * SingleStore, failover) using atomic `add()` for lock acquisition and
 * owner-verified release.
 */

import type { CacheDriver } from '@stacksjs/types'

export const LOCK_KEY_PREFIX = '__stacks_lock__:'

/**
 * Thrown when `lock.block(seconds)` cannot acquire the lock before the deadline.
 */
export class LockTimeoutException extends Error {
  readonly lockName: string
  readonly timeoutSeconds: number

  constructor(lockName: string, timeoutSeconds: number, message?: string) {
    super(message ?? `Failed to acquire lock "${lockName}" within ${timeoutSeconds}s`)
    this.name = 'LockTimeoutException'
    this.lockName = lockName
    this.timeoutSeconds = timeoutSeconds
  }
}

/**
 * Minimal store contract required by `CacheAtomicLock`.
 * Satisfied by `StacksCache`, `ConfiguredCache`, `MemoizedCache`, and any `CacheDriver`.
 */
export type LockStore = Pick<CacheDriver, 'add' | 'get' | 'del'> & {
  /**
   * Optional driver-native atomic compare-and-delete hook (e.g. Redis Lua script).
   * Should delete `key` only when its stored value equals `expectedOwner`,
   * returning `true` if deleted and `false` otherwise.
   */
  compareAndDelete?: (key: string, expectedOwner: string) => Promise<boolean>
  /**
   * Optional driver-native atomic hook that gives `key` a new lifetime of
   * `seconds`, only when its stored value equals `expectedOwner`.
   */
  compareAndExpire?: (key: string, expectedOwner: string, seconds: number) => Promise<boolean>
  /** Lets a store without `compareAndExpire` renew a lock. */
  set?: CacheDriver['set']
  /** Optional underlying manager reference for Redis Lua detection. */
  readonly cacheManager?: unknown
}

const LUA_COMPARE_AND_DELETE = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`.trim()

const LUA_COMPARE_AND_EXPIRE = `
if redis.call("get", KEYS[1]) ~= ARGV[1] then
  return 0
end
if tonumber(ARGV[2]) > 0 then
  redis.call("pexpire", KEYS[1], ARGV[2])
else
  redis.call("persist", KEYS[1])
end
return 1
`.trim()

/**
 * Process-local serialization map per lock key for the check-then-delete release path
 * so two coroutines in the same process never interleave their `get` and `del`.
 */
const releaseQueues = new Map<string, Promise<unknown>>()

export function serializeRelease<T>(lockKey: string, work: () => Promise<T>): Promise<T> {
  const prev = releaseQueues.get(lockKey)
  const next = prev ? prev.catch(() => undefined).then(work) : work()
  releaseQueues.set(lockKey, next)
  return next.finally(() => {
    if (releaseQueues.get(lockKey) === next)
      releaseQueues.delete(lockKey)
  })
}

interface RedisEvalCapable {
  eval?: (script: string, numKeys: number, ...args: string[]) => Promise<number>
  send?: (command: string, args: string[]) => Promise<unknown>
}

interface RedisDriverLike {
  client?: RedisEvalCapable
  redis?: RedisEvalCapable
  prefix?: string
  getFullKey?: (key: string) => string
  serializer?: { serialize?: (value: unknown) => string }
  options?: {
    prefix?: string
    serializer?: { serialize?: (value: unknown) => string }
  }
}

export function tryFindRedisDriver(store: LockStore): RedisDriverLike | undefined {
  const direct = store as unknown as { driver?: unknown, getDriver?: () => unknown, client?: RedisEvalCapable, redis?: RedisEvalCapable }
  if (direct.client || direct.redis)
    return direct as unknown as RedisDriverLike
  const manager = (store.cacheManager ?? store) as { driver?: unknown, getDriver?: () => unknown } | undefined
  if (!manager || typeof manager !== 'object')
    return undefined
  const driver = typeof manager.getDriver === 'function' ? manager.getDriver() : manager.driver
  if (!driver || typeof driver !== 'object')
    return undefined
  const candidate = driver as RedisDriverLike
  if (candidate.client || candidate.redis)
    return candidate
  return undefined
}

function normalizeRedisPrefixedKey(driver: RedisDriverLike, lockKey: string): string {
  if (typeof driver.getFullKey === 'function')
    return driver.getFullKey(lockKey)
  const rawPrefix = (driver.prefix ?? driver.options?.prefix ?? '').trim()
  if (!rawPrefix)
    return lockKey
  const normalized = rawPrefix.replace(/:+$/, '')
  return normalized ? `${normalized}:${lockKey}` : lockKey
}

export function tryRedisLuaRelease(store: LockStore, lockKey: string, owner: string): Promise<boolean | undefined> {
  return tryRedisLua(store, LUA_COMPARE_AND_DELETE, lockKey, owner)
}

export function tryRedisLuaExpire(store: LockStore, lockKey: string, owner: string, seconds: number): Promise<boolean | undefined> {
  return tryRedisLua(store, LUA_COMPARE_AND_EXPIRE, lockKey, owner, String(Math.ceil(seconds * 1000)))
}

/** Read, compare and renew, for a store with nothing atomic to do it with. */
export function serializeExpire(store: Pick<LockStore, 'get'> & { set: CacheDriver['set'] }, lockKey: string, owner: string, seconds: number): Promise<boolean> {
  return serializeRelease(lockKey, async () => {
    if (await store.get<string>(lockKey) !== owner)
      return false
    return await store.set(lockKey, owner, seconds)
  })
}

/** `undefined` when the store is not Redis, or the script could not run. */
async function tryRedisLua(store: LockStore, script: string, lockKey: string, owner: string, ...args: string[]): Promise<boolean | undefined> {
  const driver = tryFindRedisDriver(store)
  if (!driver)
    return undefined

  const client = driver.client ?? driver.redis
  if (!client)
    return undefined

  const prefixedKey = normalizeRedisPrefixedKey(driver, lockKey)
  const serializer = driver.serializer ?? driver.options?.serializer
  const serializedOwner = typeof serializer?.serialize === 'function'
    ? serializer.serialize(owner)
    : JSON.stringify(owner)

  try {
    if (typeof client.eval === 'function') {
      const res = await client.eval(script, 1, prefixedKey, serializedOwner, ...args)
      return Number(res) === 1
    }
    if (typeof client.send === 'function') {
      const res = await client.send('EVAL', [script, '1', prefixedKey, serializedOwner, ...args])
      return Number(res) === 1
    }
  }
  catch {
    return undefined
  }
  return undefined
}

export class CacheAtomicLock {
  private readonly store: LockStore
  private readonly name: string
  private readonly lockKey: string
  private readonly seconds: number
  private readonly lockOwner: string
  private sleepMilliseconds = 25

  constructor(store: LockStore, name: string, seconds = 0, owner?: string) {
    if (!name)
      throw new Error('[cache] Lock name must be a non-empty string')
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0)
      throw new RangeError('[cache] Lock duration must be a finite non-negative number of seconds')

    this.store = store
    this.name = name
    this.lockKey = `${LOCK_KEY_PREFIX}${name}`
    this.seconds = seconds
    this.lockOwner = owner ?? crypto.randomUUID()
  }

  /**
   * Configure the base sleep duration (ms) between polling attempts in `block()`.
   */
  betweenBlockedAttemptsSleepFor(milliseconds: number): this {
    if (typeof milliseconds !== 'number' || !Number.isFinite(milliseconds) || milliseconds < 1)
      throw new RangeError('[cache] Lock sleep duration must be a positive number of milliseconds')
    this.sleepMilliseconds = milliseconds
    return this
  }

  /**
   * Attempt to acquire the lock atomically via `store.add()`.
   */
  async acquire(): Promise<boolean> {
    return await this.store.add<string>(this.lockKey, this.lockOwner, this.seconds)
  }

  /**
   * Attempt to acquire the lock. If a callback is provided and the lock is acquired,
   * executes the callback and guarantees release in a `finally` block.
   * Returns `false` if the lock could not be acquired.
   */
  get(): Promise<boolean>
  get<T>(callback: () => T | Promise<T>): Promise<T | false>
  async get<T>(callback?: () => T | Promise<T>): Promise<T | boolean> {
    const acquired = await this.acquire()
    if (!acquired)
      return false

    if (!callback)
      return true

    try {
      return await callback()
    }
    finally {
      await this.release()
    }
  }

  /**
   * Block for up to `seconds` attempting to acquire the lock, polling with
   * bounded backoff. Throws `LockTimeoutException` if the lock cannot be
   * acquired in time. If a callback is provided, executes it and releases
   * the lock automatically.
   */
  block(seconds: number): Promise<true>
  block<T>(seconds: number, callback: () => T | Promise<T>): Promise<T>
  async block<T>(seconds: number, callback?: () => T | Promise<T>): Promise<T | true> {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0)
      throw new RangeError('[cache] Lock block timeout must be a finite non-negative number of seconds')

    const deadline = Date.now() + seconds * 1000
    let attempt = 0

    while (!(await this.acquire())) {
      const remaining = deadline - Date.now()
      if (remaining <= 0)
        throw new LockTimeoutException(this.name, seconds)

      // Gentle backoff capped at max(250ms, sleepMilliseconds) so short tests stay snappy
      const backoff = Math.min(this.sleepMilliseconds * Math.min(2 ** Math.min(attempt, 3), 8), Math.max(250, this.sleepMilliseconds))
      const waitMs = Math.min(backoff, remaining)
      attempt++
      await new Promise(resolve => setTimeout(resolve, waitMs))
    }

    if (!callback)
      return true

    try {
      return await callback()
    }
    finally {
      await this.release()
    }
  }

  /**
   * Release the lock only if it is currently owned by this lock instance.
   */
  async release(): Promise<boolean> {
    if (typeof this.store.compareAndDelete === 'function')
      return await this.store.compareAndDelete(this.lockKey, this.lockOwner)

    const luaResult = await tryRedisLuaRelease(this.store, this.lockKey, this.lockOwner)
    if (luaResult !== undefined)
      return luaResult

    return await serializeRelease(this.lockKey, async () => {
      const currentOwner = await this.getCurrentOwner()
      if (currentOwner !== this.lockOwner)
        return false
      const deleted = await this.store.del(this.lockKey)
      return deleted > 0
    })
  }

  /**
   * Give the lock a new lifetime, `seconds` from now (the one it was made with
   * by default), if this instance still holds it. Work that can outlast the
   * lock calls this while it runs. `false` means the lock is no longer held:
   * it expired, or someone else has it.
   */
  async refresh(seconds: number = this.seconds): Promise<boolean> {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0)
      throw new RangeError('[cache] Lock duration must be a finite non-negative number of seconds')
    if (typeof this.store.compareAndExpire === 'function')
      return await this.store.compareAndExpire(this.lockKey, this.lockOwner, seconds)

    const luaResult = await tryRedisLuaExpire(this.store, this.lockKey, this.lockOwner, seconds)
    if (luaResult !== undefined)
      return luaResult

    if (typeof this.store.set !== 'function')
      throw new TypeError('[cache] This lock store cannot renew a lock: it has neither compareAndExpire() nor set()')
    return await serializeExpire(this.store as LockStore & { set: CacheDriver['set'] }, this.lockKey, this.lockOwner, seconds)
  }

  /**
   * Unconditionally release the lock regardless of owner.
   */
  async forceRelease(): Promise<void> {
    await this.store.del(this.lockKey)
  }

  /**
   * The owner token of this lock instance.
   */
  owner(): string {
    return this.lockOwner
  }

  /**
   * Read the owner token currently stored in the cache backend, if any.
   */
  async getCurrentOwner(): Promise<string | undefined> {
    return await this.store.get<string>(this.lockKey)
  }

  /**
   * Whether the lock is currently held by this lock instance's owner token.
   */
  async isOwnedByCurrentProcess(): Promise<boolean> {
    const current = await this.getCurrentOwner()
    return current !== undefined && current === this.lockOwner
  }
}

export { CacheAtomicLock as AtomicLock }
