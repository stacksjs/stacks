import type {
  CacheConfig,
  EmailConfig,
  FileSystemConfig,
  SearchEngineConfig,
  ServerConfig,
  StorageConfig,
} from '@stacksjs/types'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'bun:test'
import { envEnum } from '@stacksjs/env'
import {
  assertCapabilityAvailable,
  clearConfigCache,
  config,
  configArray,
  configBoolean,
  configFloat,
  configGet,
  configHas,
  configInteger,
  configSet,
  configString,
  ConfigTypeError,
  defaultConfigCachePath,
  findCapability,
  hasConfigCache,
  overrides,
  readConfigCache,
  serializeConfigSnapshot,
  validateConfig,
  writeConfigCache,
} from '../src/index'
import * as runtimeMod from '../src/runtime'

const tempDirs: string[] = []
const testSections: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-config-cache-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true })

  for (const section of testSections.splice(0))
    delete (overrides as Record<string, unknown>)[section]
})

describe('capability registry & validation alignment', () => {
  it('registers queue sqs and memory as operational with real implementation and evidence', () => {
    const sqs = assertCapabilityAvailable('queue', 'sqs')
    expect(sqs.status).toBe('partial')
    expect(sqs.implementation).toBe('storage/framework/core/queue/src/drivers/sqs.ts')
    expect(sqs.testEvidence).toContain('storage/framework/core/queue/tests/laravel-parity.test.ts')

    const memory = assertCapabilityAvailable('queue', 'memory')
    expect(memory.status).toBe('supported')
    expect(memory.implementation).toBe('storage/framework/core/queue/src/drivers/memory.ts')
    expect(memory.testEvidence).toContain('storage/framework/core/queue/tests/laravel-parity.test.ts')
  })

  it('registers cache failover, storage gcs/sftp, and mail failover/round-robin', () => {
    const cacheFailover = assertCapabilityAvailable('cache', 'failover')
    expect(cacheFailover.status).toBe('supported')
    expect(cacheFailover.implementation).toBe('storage/framework/core/cache/src/drivers/failover.ts')
    expect(cacheFailover.testEvidence).toContain('storage/framework/core/cache/tests/flexible-memo-failover.test.ts')

    const gcs = assertCapabilityAvailable('storage', 'gcs')
    expect(gcs.status).toBe('partial')
    expect(gcs.implementation).toBe('storage/framework/core/storage/src/adapters/gcs.ts')
    expect(gcs.testEvidence).toContain('storage/framework/core/storage/tests/storage-features.test.ts')

    const sftp = assertCapabilityAvailable('storage', 'sftp')
    expect(sftp.status).toBe('partial')
    expect(sftp.implementation).toBe('storage/framework/core/storage/src/adapters/sftp.ts')
    expect(sftp.testEvidence).toContain('storage/framework/core/storage/tests/storage-features.test.ts')

    const mailFailover = assertCapabilityAvailable('mail', 'failover')
    expect(mailFailover.status).toBe('supported')
    expect(mailFailover.implementation).toBe('storage/framework/core/email/src/drivers/failover.ts')
    expect(mailFailover.testEvidence).toContain('storage/framework/core/email/tests/email-features.test.ts')

    const mailRoundRobin = assertCapabilityAvailable('mail', 'round-robin')
    expect(mailRoundRobin.status).toBe('supported')
    expect(mailRoundRobin.implementation).toBe('storage/framework/core/email/src/drivers/round-robin.ts')
    expect(mailRoundRobin.testEvidence).toContain('storage/framework/core/email/tests/email-features.test.ts')
  })

  it('accepts all newly promoted drivers cleanly in validateConfig()', () => {
    expect(validateConfig({ queue: { default: 'sqs' } } as any)).toEqual([])
    expect(validateConfig({ queue: { default: 'memory' } } as any)).toEqual([])
    expect(validateConfig({ cache: { driver: 'failover' } } as any)).toEqual([])
    expect(validateConfig({ email: { default: 'failover' } } as any)).toEqual([])
    expect(validateConfig({ email: { default: 'round-robin' } } as any)).toEqual([])
  })

  it('keeps unsupported drivers blocked in validateConfig() and findCapability()', () => {
    expect(findCapability('queue', 'beanstalkd')?.status).toBe('unsupported')
    const queueIssues = validateConfig({ queue: { default: 'beanstalkd' } } as any)
    expect(queueIssues).toHaveLength(1)
    expect(queueIssues[0]?.message).toContain('is unsupported')
  })

  it('widens envEnum and driver config types cleanly', () => {
    expect(envEnum.SEARCH_ENGINE_DRIVER).toEqual(expect.arrayContaining(['meilisearch', 'algolia', 'typesense', 'opensearch', 'database', 'collection', 'null']))
    expect(envEnum.STORAGE_DRIVER).toEqual(expect.arrayContaining(['local', 'public', 's3', 'gcs', 'sftp', 'azure']))
    expect(envEnum.MAIL_MAILER).toEqual(expect.arrayContaining(['smtp', 'ses', 'log', 'capture', 'commshq', 'stacks-mail', 'failover', 'round-robin']))

    const searchCfg = { driver: 'database' } satisfies SearchEngineConfig
    const searchColCfg = { driver: 'collection' } satisfies SearchEngineConfig
    const searchNullCfg = { driver: 'null' } satisfies SearchEngineConfig
    const cacheCfg = { driver: 'failover', drivers: { failover: { stores: ['redis', 'memory'], silent: true } } } satisfies CacheConfig
    const storageCfg = {
      driver: 'gcs',
      gcs: { bucket: 'my-bucket', prefix: 'uploads/' },
      sftp: { host: 'sftp.example.com', port: 22, username: 'deploy' },
      azure: { account: 'acct', container: 'blobs' },
    } satisfies StorageConfig
    const fsCfg = {
      default: 'gcs',
      disks: {
        local: { driver: 'local', root: '/tmp' },
        public: { driver: 'public', root: '/tmp' },
        private: { driver: 'private', root: '/tmp' },
        efs: { driver: 'local', root: '/tmp' },
        s3: { driver: 's3', root: '' },
        gcs: { driver: 'gcs', bucket: 'my-bucket' },
        sftp: { driver: 'sftp', host: 'sftp.example.com' },
        azure: { driver: 'azure', account: 'acct', container: 'blobs' },
      },
    } satisfies FileSystemConfig
    const emailCfg = {
      default: 'failover',
      failover: ['ses', 'smtp'],
      roundRobin: ['sendgrid', 'mailgun'],
    } satisfies EmailConfig
    const serverCfg = {
      idleTimeout: 30,
      requestTimeout: 15_000,
      proxyTimeoutMs: 10_000,
    } satisfies ServerConfig

    expect(searchCfg.driver).toBe('database')
    expect(searchColCfg.driver).toBe('collection')
    expect(searchNullCfg.driver).toBe('null')
    expect(cacheCfg.driver).toBe('failover')
    expect(storageCfg.driver).toBe('gcs')
    expect(fsCfg.default).toBe('gcs')
    expect(emailCfg.default).toBe('failover')
    expect(serverCfg.proxyTimeoutMs).toBe(10_000)
  })
})

describe('typed config getters (Laravel 11.20 parity)', () => {
  it('exports all getters and ConfigTypeError from both index.ts and runtime.ts', () => {
    expect(runtimeMod.ConfigTypeError).toBe(ConfigTypeError)
    expect(runtimeMod.configGet).toBe(configGet)
    expect(runtimeMod.configHas).toBe(configHas)
    expect(runtimeMod.configSet).toBe(configSet)
    expect(runtimeMod.configString).toBe(configString)
    expect(runtimeMod.configInteger).toBe(configInteger)
    expect(runtimeMod.configFloat).toBe(configFloat)
    expect(runtimeMod.configBoolean).toBe(configBoolean)
    expect(runtimeMod.configArray).toBe(configArray)
  })

  it('supports dot-path get, has, and set across nested objects and defaults', () => {
    testSections.push('__typedTest')

    expect(configHas('__typedTest.nested.key')).toBe(false)
    expect(configGet('__typedTest.nested.key')).toBeUndefined()
    expect(configGet('__typedTest.nested.key', 'fallback')).toBe('fallback')
    expect(configGet('__typedTest.nested.key', () => 'lazy-default')).toBe('lazy-default')

    configSet('__typedTest.nested.key', 'hello')
    configSet('__typedTest.nested.count', 0)
    configSet('__typedTest.nested.enabled', false)
    configSet('__typedTest.nested.empty', '')
    configSet('__typedTest.nested.nullable', null)
    configSet('__typedTest.tags', ['alpha', 'beta'])

    expect(configHas('__typedTest.nested.key')).toBe(true)
    expect(configHas('__typedTest.nested.count')).toBe(true)
    expect(configHas('__typedTest.nested.enabled')).toBe(true)
    expect(configHas('__typedTest.nested.empty')).toBe(true)
    expect(configHas('__typedTest.nested.nullable')).toBe(true)
    expect(configGet('__typedTest.nested.key')).toBe('hello')
    expect(configGet('__typedTest.nested.count', 99)).toBe(0)
    expect(configGet('__typedTest.nested.enabled', true)).toBe(false)
    expect(configGet('__typedTest.nested.empty', 'non-empty')).toBe('')
    expect(configGet('__typedTest.nested.nullable', 'fallback')).toBeNull()
    expect(configGet('__typedTest.tags.1')).toBe('beta')
  })

  it('preserves sibling keys and defaults when setting nested keys on an existing section', () => {
    const prevCache = (overrides as Record<string, unknown>).cache
    try {
      ;(overrides as Record<string, unknown>).cache = {}
      configSet('cache.drivers.redis.port', 6380)
      expect(configInteger('cache.drivers.redis.port')).toBe(6380)
      expect(configString('cache.drivers.redis.host')).toBe('localhost')
      expect(configString('cache.prefix')).toBe('stx')

      configSet('cache.drivers.redis.host', '127.0.0.1')
      expect(configInteger('cache.drivers.redis.port')).toBe(6380)
      expect(configString('cache.drivers.redis.host')).toBe('127.0.0.1')
    }
    finally {
      ;(overrides as Record<string, unknown>).cache = prevCache
    }
  })

  it('blocks prototype-pollution segments on get, has, and set', () => {
    testSections.push('__protoGuard')
    configSet('__protoGuard.safe', 'ok')

    for (const badPath of [
      '__proto__.polluted',
      'constructor.prototype.polluted',
      'prototype.polluted',
      '__protoGuard.__proto__.polluted',
      '__protoGuard.constructor.name',
      '__protoGuard.prototype.foo',
    ]) {
      expect(configHas(badPath)).toBe(false)
      expect(configGet(badPath, 'safe-default')).toBe('safe-default')
      expect(() => configSet(badPath, 'evil')).toThrow('Forbidden configuration key segment')
    }

    expect(configHas('__protoGuard.toString')).toBe(false)
    expect(configGet('__protoGuard.toString')).toBeUndefined()
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()

    expect(() => configSet('', 'x')).toThrow('non-empty string')
    expect(() => configSet('__protoGuard..bad', 'x')).toThrow('empty segment')
    expect(() => configSet('.leading', 'x')).toThrow('empty segment')
    expect(() => configSet('trailing.', 'x')).toThrow('empty segment')
  })

  it('enforces configString type checks and throws ConfigTypeError on mismatch', () => {
    testSections.push('__strTest')
    configSet('__strTest.name', 'Stacks')
    configSet('__strTest.empty', '')
    configSet('__strTest.port', 3000)
    configSet('__strTest.flag', true)
    configSet('__strTest.nil', null)

    expect(configString('__strTest.name')).toBe('Stacks')
    expect(configString('__strTest.empty')).toBe('')
    expect(configString('__strTest.missing', 'fallback')).toBe('fallback')
    expect(configString('__strTest.missing', () => 'lazy')).toBe('lazy')

    expect(() => configString('__strTest.missing')).toThrow(ConfigTypeError)
    expect(() => configString('__strTest.port')).toThrow(ConfigTypeError)
    expect(() => configString('__strTest.port', 'fallback')).toThrow(ConfigTypeError)
    expect(() => configString('__strTest.flag')).toThrow(ConfigTypeError)
    expect(() => configString('__strTest.nil', 'fallback')).toThrow(ConfigTypeError)

    try {
      configString('__strTest.port')
      expect.unreachable('should have thrown ConfigTypeError')
    }
    catch (err) {
      expect(err).toBeInstanceOf(ConfigTypeError)
      expect(err).toBeInstanceOf(TypeError)
      const typed = err as ConfigTypeError
      expect(typed.key).toBe('__strTest.port')
      expect(typed.expected).toBe('a string')
      expect(typed.actual).toBe('integer')
    }
  })

  it('enforces configInteger and configFloat type checks', () => {
    testSections.push('__numTest')
    configSet('__numTest.zero', 0)
    configSet('__numTest.neg', -42)
    configSet('__numTest.pi', 3.14159)
    configSet('__numTest.nan', Number.NaN)
    configSet('__numTest.inf', Number.POSITIVE_INFINITY)
    configSet('__numTest.str', '42')

    expect(configInteger('__numTest.zero')).toBe(0)
    expect(configInteger('__numTest.neg')).toBe(-42)
    expect(configInteger('__numTest.missing', 8080)).toBe(8080)
    expect(() => configInteger('__numTest.missing')).toThrow(ConfigTypeError)
    expect(() => configInteger('__numTest.pi')).toThrow(ConfigTypeError)
    expect(() => configInteger('__numTest.nan')).toThrow(ConfigTypeError)
    expect(() => configInteger('__numTest.inf')).toThrow(ConfigTypeError)
    expect(() => configInteger('__numTest.str')).toThrow(ConfigTypeError)

    expect(configFloat('__numTest.zero')).toBe(0)
    expect(configFloat('__numTest.neg')).toBe(-42)
    expect(configFloat('__numTest.pi')).toBeCloseTo(3.14159)
    expect(configFloat('__numTest.missing', 1.5)).toBe(1.5)
    expect(() => configFloat('__numTest.missing')).toThrow(ConfigTypeError)
    expect(() => configFloat('__numTest.nan')).toThrow(ConfigTypeError)
    expect(() => configFloat('__numTest.inf')).toThrow(ConfigTypeError)
    expect(() => configFloat('__numTest.str')).toThrow(ConfigTypeError)
  })

  it('enforces configBoolean and configArray type checks', () => {
    testSections.push('__boolArrTest')
    configSet('__boolArrTest.on', true)
    configSet('__boolArrTest.off', false)
    configSet('__boolArrTest.strBool', 'true')
    configSet('__boolArrTest.numBool', 1)
    configSet('__boolArrTest.list', ['a', 'b'])
    configSet('__boolArrTest.emptyList', [])
    configSet('__boolArrTest.obj', { a: 1 })

    expect(configBoolean('__boolArrTest.on')).toBe(true)
    expect(configBoolean('__boolArrTest.off')).toBe(false)
    expect(configBoolean('__boolArrTest.missing', true)).toBe(true)
    expect(() => configBoolean('__boolArrTest.missing')).toThrow(ConfigTypeError)
    expect(() => configBoolean('__boolArrTest.strBool')).toThrow(ConfigTypeError)
    expect(() => configBoolean('__boolArrTest.numBool')).toThrow(ConfigTypeError)

    expect(configArray<string>('__boolArrTest.list')).toEqual(['a', 'b'])
    expect(configArray('__boolArrTest.emptyList')).toEqual([])
    expect(configArray<number>('__boolArrTest.missing', [1, 2])).toEqual([1, 2])
    expect(() => configArray('__boolArrTest.missing')).toThrow(ConfigTypeError)
    expect(() => configArray('__boolArrTest.obj')).toThrow(ConfigTypeError)
  })

  it('exposes .get/.has/.set/.string/.integer/.float/.boolean/.array on the config Proxy without polluting ownKeys or colliding with top-level sections', () => {
    testSections.push('__proxyMethods', 'get')

    config.set('__proxyMethods.title', 'Stacks')
    config.set('__proxyMethods.port', 3008)
    config.set('__proxyMethods.ratio', 0.75)
    config.set('__proxyMethods.active', true)
    config.set('__proxyMethods.items', ['x', 'y'])

    expect(config.has('__proxyMethods.title')).toBe(true)
    expect(config.get('__proxyMethods.title')).toBe('Stacks')
    expect(config.string('__proxyMethods.title')).toBe('Stacks')
    expect(config.integer('__proxyMethods.port')).toBe(3008)
    expect(config.float('__proxyMethods.ratio')).toBe(0.75)
    expect(config.boolean('__proxyMethods.active')).toBe(true)
    expect(config.array<string>('__proxyMethods.items')).toEqual(['x', 'y'])

    // Helper methods do not leak into ownKeys / Object.keys(config) or configHas
    const keys = Object.keys(config)
    for (const method of ['get', 'has', 'set', 'string', 'integer', 'float', 'boolean', 'array']) {
      expect(keys).not.toContain(method)
      expect(configHas(method)).toBe(false)
    }

    // If a top-level section exists with the same name, the section wins over the helper method
    ;(overrides as Record<string, unknown>).get = { custom: true }
    expect((config as unknown as Record<string, unknown>).get).toEqual({ custom: true })
    delete (overrides as Record<string, unknown>).get
    expect(typeof config.get).toBe('function')
  })
})

describe('config caching (config-cache.ts)', () => {
  it('computes defaultConfigCachePath under storage/framework/cache/config.json', () => {
    expect(defaultConfigCachePath('/srv/my-app')).toBe(resolve('/srv/my-app', 'storage/framework/cache/config.json'))
    expect(defaultConfigCachePath().endsWith(join('storage', 'framework', 'cache', 'config.json'))).toBe(true)
  })

  it('serializes a config snapshot cleanly, stripping functions, symbols, undefined, and circular references', () => {
    const symKey = Symbol('secret-key')
    const cyclic: Record<string, unknown> = {
      name: 'Stacks',
      port: 3008,
      debug: false,
      nothing: null,
      omitted: undefined,
      callback: () => 'strip-me',
      symValue: Symbol('strip-me'),
      [symKey]: 'strip-me',
      createdAt: new Date('2026-01-02T03:04:05.000Z'),
      pattern: /^stacks$/i,
      big: 9007199254740993n,
      nonFinite: Number.POSITIVE_INFINITY,
      tags: ['a', () => 'ignored', Symbol('ignored'), undefined, 'b'],
      set: new Set(['x', 'y']),
      map: new Map<unknown, unknown>([['k', 'v'], ['fn', () => {}]]),
    }
    cyclic.self = cyclic

    const snapshot = serializeConfigSnapshot(cyclic)
    expect(snapshot).toEqual({
      name: 'Stacks',
      port: 3008,
      debug: false,
      nothing: null,
      createdAt: '2026-01-02T03:04:05.000Z',
      pattern: '/^stacks$/i',
      big: '9007199254740993',
      nonFinite: null,
      tags: ['a', 'b'],
      set: ['x', 'y'],
      map: { k: 'v' },
    })
    // Guaranteed JSON round-trip safe
    expect(JSON.parse(JSON.stringify(snapshot))).toEqual(snapshot)
  })

  it('serializes the live config proxy when called with no arguments without leaking helper methods', () => {
    const snapshot = serializeConfigSnapshot()
    expect(snapshot.app).toBeDefined()
    expect(snapshot.database).toBeDefined()
    expect(snapshot.get).toBeUndefined()
    expect(snapshot.string).toBeUndefined()
    expect(() => JSON.stringify(snapshot)).not.toThrow()
  })

  it('writes, checks, reads, and clears the config cache file cleanly', () => {
    const dir = makeTempDir()
    const cacheFile = defaultConfigCachePath(dir)

    expect(hasConfigCache(cacheFile)).toBe(false)
    expect(readConfigCache(cacheFile)).toBeNull()
    expect(clearConfigCache(cacheFile)).toBe(false)

    const result = writeConfigCache({
      app: { name: 'CachedApp', debug: false },
      ports: { api: 3008 },
      fn: () => 'stripped',
    }, cacheFile)

    expect(result.path).toBe(cacheFile)
    expect(result.sections).toBe(2)
    expect(result.bytes).toBeGreaterThan(0)
    expect(result.snapshot).toEqual({
      app: { name: 'CachedApp', debug: false },
      ports: { api: 3008 },
    })

    expect(hasConfigCache(cacheFile)).toBe(true)
    expect(readConfigCache(cacheFile)).toEqual({
      app: { name: 'CachedApp', debug: false },
      ports: { api: 3008 },
    })

    expect(clearConfigCache(cacheFile)).toBe(true)
    expect(hasConfigCache(cacheFile)).toBe(false)
    expect(readConfigCache(cacheFile)).toBeNull()
    expect(clearConfigCache(cacheFile)).toBe(false)
  })

  it('handles malformed cache files and strips prototype-pollution keys on read', () => {
    const dir = makeTempDir()
    const corruptFile = join(dir, 'corrupt.json')
    writeFileSync(corruptFile, '{not valid json', 'utf-8')
    expect(readConfigCache(corruptFile)).toBeNull()

    const arrayFile = join(dir, 'array.json')
    writeFileSync(arrayFile, '[1, 2, 3]', 'utf-8')
    expect(readConfigCache(arrayFile)).toBeNull()

    const pollutedFile = join(dir, 'polluted.json')
    writeFileSync(pollutedFile, '{"app":{"name":"Safe"},"__proto__":{"polluted":true},"constructor":{"bad":1}}', 'utf-8')
    const loaded = readConfigCache(pollutedFile)
    expect(loaded).toEqual({ app: { name: 'Safe' } })
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })
})

it('updates one array element by path without losing its siblings or mutating the input', () => {
  testSections.push('regions')
  const nodes = [{ name: 'a', active: true }, { name: 'b' }]
  configSet('regions.nodes', nodes)
  configSet('regions.nodes.0.name', 'renamed')
  expect(configArray('regions.nodes')).toEqual([{ name: 'renamed', active: true }, { name: 'b' }])
  expect(nodes[0]?.name).toBe('a')
})

it('keeps empty app namespaces and collection values available in the live config', () => {
  testSections.push('regions', 'palette', 'expiry')
  configSet('regions', [])
  configSet('palette', {})
  const expiry = new Date(0)
  configSet('expiry', expiry)
  expect(configArray('regions')).toEqual([])
  expect(configGet('palette')).toEqual({})
  expect(configGet('expiry')).toBe(expiry)
})

it('isolates nested edits to merged config from shipped defaults and the source object', async () => {
  await runtimeMod.overridesReady
  const original = overrides.library
  const source = { name: 'Test', custom: { count: 1 } }
  try {
    configSet('library' as string, source)
    const merged = configArray<string>('library.functions.files')
    expect(merged).not.toBe(runtimeMod.defaults.library?.functions?.files)
    merged.push('new')
    configGet<{ count: number }>('library.custom').count++
    expect(source.custom.count).toBe(1)
    configSet('library.name', 'Renamed')
    expect(configArray('library.functions.files')).toContain('new')
    expect(configGet('library.custom.count')).toBe(2)
  }
  finally {
    configSet('library' as string, original)
  }
})

it('handles circular config values through a merge, snapshot and sibling update', async () => {
  await runtimeMod.overridesReady
  const original = overrides.library
  const custom: Record<string, unknown> = { count: 1 }
  custom.self = custom
  try {
    configSet('library' as string, { custom })
    const merged = configGet<Record<string, unknown>>('library.custom')
    expect(merged.self).toBe(merged)
    merged.count = 2
    configSet('library.name', 'Renamed')
    expect(configGet('library.custom.self.count')).toBe(2)
    expect((serializeConfigSnapshot().library as Record<string, unknown>).custom).toEqual({ count: 2 })
  }
  finally {
    configSet('library' as string, original)
  }
})
