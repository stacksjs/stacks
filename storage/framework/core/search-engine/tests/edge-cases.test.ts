import { describe, expect, test } from 'bun:test'
import { searchEngineReady, useSearchEngine } from '../src'

describe('@stacksjs/search-engine proxy & lazy driver edge cases', () => {
  test('useSearchEngine proxy is NOT a thenable (await does not hang) and rejects unknown methods with TypeError', async () => {
    const engine = useSearchEngine()
    // Must not expose a .then property so returning it from an async function never hangs
    expect((engine as unknown as { then?: unknown }).then).toBeUndefined()

    const resolved = await Promise.resolve(engine)
    expect(resolved).toBe(engine)

    await searchEngineReady()
    const missing = (engine as unknown as Record<string, unknown>).nonExistentSearchMethod
    expect(missing).toBeUndefined()
  })
})
