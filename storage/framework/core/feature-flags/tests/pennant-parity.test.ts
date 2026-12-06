import type { FeatureDriver, FeatureLookupPair, FeatureLookupResult, FeatureValue } from '../src/types'
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createQueryBuilder, setConfig } from '@stacksjs/query-builder'
import { compileFeatureDirective, renderFeatureDirective } from '../src/directive'
import { DatabaseFeatureFlagDriver } from '../src/drivers/database'
import { MemoryFeatureFlagDriver } from '../src/drivers/memory'
import { createFeatureFlags } from '../src/manager'

function createCountingDriver(inner: FeatureDriver): {
  driver: FeatureDriver
  counts: { get: number, getMany: number, set: number, add: number }
  resetCounts: () => void
} {
  const counts = { get: 0, getMany: 0, set: 0, add: 0 }
  const driver: FeatureDriver = {
    get: async (name, scope) => {
      counts.get++
      return await inner.get(name, scope)
    },
    getMany: inner.getMany
      ? async (pairs: readonly FeatureLookupPair[]): Promise<FeatureLookupResult[]> => {
          counts.getMany++
          return await inner.getMany!(pairs)
        }
      : undefined,
    set: async (name, scope, value) => {
      counts.set++
      return await inner.set(name, scope, value)
    },
    add: inner.add
      ? async (name, scope, value) => {
          counts.add++
          return await inner.add!(name, scope, value)
        }
      : undefined,
    delete: (name, scope) => inner.delete(name, scope),
    deleteForAllScopes: names => inner.deleteForAllScopes(names),
    clear: () => inner.clear(),
    stored: scope => inner.stored(scope),
  }
  return {
    driver,
    counts,
    resetCounts: () => {
      counts.get = 0
      counts.getMany = 0
      counts.set = 0
      counts.add = 0
    },
  }
}

describe('Per-request memoization & cache coherence', () => {
  test('memoizes repeated value() and active() calls without re-querying driver', async () => {
    const { driver, counts } = createCountingDriver(new MemoryFeatureFlagDriver())
    const flags = createFeatureFlags({ driver })
    flags.define('dark-mode', true)

    expect(await flags.active('dark-mode', 'u1')).toBe(true)
    expect(await flags.active('dark-mode', 'u1')).toBe(true)
    expect(await flags.value('dark-mode', 'u1')).toBe(true)
    // One read: the scope's row and the flag's rollout come back together.
    expect(counts.get + counts.getMany).toBe(1)

    // Flushing cache forces the next read to hit the driver again
    flags.flushCache()
    expect(await flags.active('dark-mode', 'u1')).toBe(true)
    expect(counts.get + counts.getMany).toBe(2)
  })

  test('runWithFeatureCache isolates concurrent requests via AsyncLocalStorage', async () => {
    const backing = new MemoryFeatureFlagDriver()
    await backing.set('beta', 'global', 'v1')
    const { driver, counts } = createCountingDriver(backing)
    const flags = createFeatureFlags({ driver })

    const [req1Results, req2Results] = await Promise.all([
      flags.runWithFeatureCache(async () => {
        const first = await flags.value('beta')
        await Bun.sleep(15)
        // Still memoized as 'v1' inside request 1 even after external driver mutation
        const second = await flags.value('beta')
        return [first, second]
      }),
      flags.runWithFeatureCache(async () => {
        await Bun.sleep(5)
        await backing.set('beta', 'global', 'v2')
        const first = await flags.value('beta')
        const second = await flags.value('beta')
        return [first, second]
      }),
    ])

    expect(req1Results).toEqual(['v1', 'v1'])
    expect(req2Results).toEqual(['v2', 'v2'])
    // Only 1 driver read per request (2 total instead of 4)
    expect(counts.get + counts.getMany).toBe(2)
  })

  test('mutations (activate, deactivate, forget, purge, flush) keep cache coherent immediately', async () => {
    let resolverValue: FeatureValue = 'initial'
    const { driver } = createCountingDriver(new MemoryFeatureFlagDriver())
    const flags = createFeatureFlags({ driver })
    flags.define('theme', () => resolverValue)

    expect(await flags.value('theme', 'u1')).toBe('initial')

    await flags.activate('theme', 'custom', 'u1')
    expect(await flags.value('theme', 'u1')).toBe('custom')

    await flags.deactivate('theme', 'u1')
    expect(await flags.active('theme', 'u1')).toBe(false)

    resolverValue = 'recomputed'
    await flags.forget('theme', 'u1')
    expect(await flags.value('theme', 'u1')).toBe('recomputed')

    resolverValue = 'after-purge'
    await flags.purge('theme')
    expect(await flags.value('theme', 'u1')).toBe('after-purge')

    resolverValue = 'after-flush'
    await flags.flush()
    expect(await flags.value('theme', 'u1')).toBe('after-flush')
  })
})

describe('Multi-scope eager loading (load / loadMissing) & batched values()', () => {
  test('load() and loadMissing() preload array and multi-scope maps in a single getMany batch', async () => {
    const backing = new MemoryFeatureFlagDriver()
    const user1 = { id: 1, featureFlagType: 'User' }
    const user2 = { id: 2, featureFlagType: 'User' }
    await backing.set('flag-a', 'model:User:1', true)
    await backing.set('flag-a', 'model:User:2', false)
    await backing.set('flag-b', 'model:User:1', 'variant-1')
    await backing.set('flag-b', 'model:User:2', 'variant-2')

    const { driver, counts, resetCounts } = createCountingDriver(backing)
    const flags = createFeatureFlags({ driver })

    await flags.runWithFeatureCache(async () => {
      await flags.load({
        'flag-a': [user1, user2],
        'flag-b': [user1, user2],
      })

      expect(counts.getMany).toBe(1)
      expect(counts.get).toBe(0)

      // Subsequent reads hit the in-memory cache (0 driver calls!)
      expect(await flags.for(user1).active('flag-a')).toBe(true)
      expect(await flags.for(user2).active('flag-a')).toBe(false)
      expect(await flags.for(user1).value('flag-b')).toBe('variant-1')
      expect(await flags.for(user2).value('flag-b')).toBe('variant-2')
      expect(counts.get).toBe(0)
      expect(counts.getMany).toBe(1)

      // loadMissing on already-cached pairs performs zero driver calls
      resetCounts()
      await flags.loadMissing({
        'flag-a': [user1, user2],
        'flag-b': [user1],
      })
      expect(counts.getMany).toBe(0)
      expect(counts.get).toBe(0)

      // loadMissing fetches only newly requested uncached pairs
      await backing.set('flag-c', 'model:User:1', 'new')
      await flags.loadMissing({ 'flag-a': [user1], 'flag-c': [user1] })
      expect(counts.getMany).toBe(1)
      expect(await flags.for(user1).value('flag-c')).toBe('new')
    })
  })

  test('values() uses batched getMany instead of N individual get() calls', async () => {
    const backing = new MemoryFeatureFlagDriver()
    await backing.set('a', 'global', true)
    await backing.set('b', 'global', 'pro')
    await backing.set('c', 'global', 42)

    const { driver, counts } = createCountingDriver(backing)
    const flags = createFeatureFlags({ driver })

    const result = await flags.values(['a', 'b', 'c'])
    expect(result).toEqual({ a: true, b: 'pro', c: 42 })
    expect(counts.getMany).toBe(1)
    expect(counts.get).toBe(0)
  })

  test('DatabaseFeatureFlagDriver.getMany executes a single SQL query for multiple (name, scope) pairs', async () => {
    setConfig({ dialect: 'sqlite', database: { database: ':memory:' } } as any)
    const qb = createQueryBuilder() as any
    let selectCalls = 0
    const countingDb = {
      selectFrom: (table: string) => {
        selectCalls++
        return qb.selectFrom(table)
      },
      insertInto: (table: string) => qb.insertInto(table),
      updateTable: (table: string) => qb.updateTable(table),
      deleteFrom: (table: string) => qb.deleteFrom(table),
      unsafe: (sql: string) => qb.unsafe(sql),
    }

    const dbDriver = new DatabaseFeatureFlagDriver(countingDb, {
      table: 'pennant_batch_test',
      dialect: 'sqlite',
      autoCreate: true,
    })

    await dbDriver.set('alpha', 'user:1', true)
    await dbDriver.set('beta', 'user:1', 'v2')
    await dbDriver.set('alpha', 'user:2', false)

    selectCalls = 0
    const batch = await dbDriver.getMany([
      { name: 'alpha', scope: 'user:1' },
      { name: 'beta', scope: 'user:1' },
      { name: 'alpha', scope: 'user:2' },
      { name: 'missing', scope: 'user:2' },
    ])

    expect(selectCalls).toBe(1)
    expect(batch).toEqual([
      { name: 'alpha', scope: 'user:1', value: true },
      { name: 'beta', scope: 'user:1', value: 'v2' },
      { name: 'alpha', scope: 'user:2', value: false },
      { name: 'missing', scope: 'user:2', value: undefined },
    ])

    await qb.unsafe('DROP TABLE IF EXISTS pennant_batch_test').execute()
  })
})

afterAll(async () => {
  const { resetDatabaseConnection } = await import('@stacksjs/database')
  resetDatabaseConnection()
})

describe('Class-based feature discovery (discover)', () => {
  test('discovers class and object features recursively and registers them via define()', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'stacks-features-discover-'))
    try {
      await mkdir(join(dir, 'nested'), { recursive: true })

      // Default exported class (inferred kebab-case name: new-billing)
      await writeFile(
        join(dir, 'NewBilling.ts'),
        `export default class NewBilling {
          resolve(scope: { plan?: string } | null) {
            return scope?.plan === 'pro'
          }
        }\n`,
      )

      // Default exported class with explicit name property
      await writeFile(
        join(dir, 'CustomFlag.ts'),
        `export default class CustomFlag {
          name = 'ai-assistant'
          resolve() { return 'gpt-next' }
        }\n`,
      )

      // Nested object export
      await writeFile(
        join(dir, 'nested', 'dark-mode.ts'),
        `export default {
          resolve() { return true }
        }\n`,
      )

      // Test files and type declarations must be ignored
      await writeFile(join(dir, 'Ignored.test.ts'), 'export default { resolve() { return true } }\n')
      await writeFile(join(dir, 'types.d.ts'), 'export type X = string\n')

      const flags = createFeatureFlags()
      const discovered = await flags.discover(dir)

      expect(discovered.sort()).toEqual(['ai-assistant', 'dark-mode', 'new-billing'])
      expect(await flags.active('new-billing', { id: 1, plan: 'pro' })).toBe(true)
      expect(await flags.active('new-billing', { id: 2, plan: 'free' })).toBe(false)
      expect(await flags.value('ai-assistant')).toBe('gpt-next')
      expect(await flags.active('dark-mode')).toBe(true)

      // Missing directory returns empty list gracefully
      expect(await flags.discover(join(dir, 'does-not-exist'))).toEqual([])
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('Template directive helpers (compileFeatureDirective & renderFeatureDirective)', () => {
  test('compileFeatureDirective transforms @feature / @else / @endfeature including scopes and nesting', () => {
    const tpl = [
      "@feature('new-ui')",
      '<div>New UI',
      "@feature('beta-badge', user)",
      '<span>BETA</span>',
      '@endfeature',
      '</div>',
      '@else',
      '<div>Legacy UI</div>',
      '@endfeature',
    ].join('\n')

    const compiled = compileFeatureDirective(tpl)
    expect(compiled).toContain('@if(await Feature.active("new-ui"))')
    expect(compiled).toContain('@if(await Feature.active("beta-badge", user))')
    expect(compiled).toContain('@else')
    expect(compiled).toContain('@endif')
    expect(compiled).not.toContain('@feature')
    expect(compiled).not.toContain('@endfeature')
  })

  test('renderFeatureDirective evaluates active/inactive branches, scopes, and nested blocks in one batch', async () => {
    const backing = new MemoryFeatureFlagDriver()
    const { driver, counts } = createCountingDriver(backing)
    const flags = createFeatureFlags({ driver })
    const alice = { id: 1, featureFlagType: 'User' }
    const bob = { id: 2, featureFlagType: 'User' }

    await flags.for(alice).activate('new-dashboard', true)
    await flags.for(alice).activate('ai-tips', true)
    await flags.for(bob).deactivate('new-dashboard')

    const template = "@feature('new-dashboard', user)NEW:@feature('ai-tips', user)[AI]@else[STD]@endfeature@else[OLD]@endfeature"

    const aliceHtml = await flags.runWithFeatureCache(() =>
      renderFeatureDirective(template, { manager: flags, context: { user: alice } }),
    )
    expect(aliceHtml).toBe('NEW:[AI]')
    // Preloaded both directives in a single batched getMany call
    expect(counts.getMany).toBe(1)
    expect(counts.get).toBe(0)

    const bobHtml = await flags.runWithFeatureCache(() =>
      renderFeatureDirective(template, { manager: flags, context: { user: bob } }),
    )
    expect(bobHtml).toBe('[OLD]')
  })
})
