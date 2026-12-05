import { describe, expect, test } from 'bun:test'

describe('repl module', () => {
  test('startRepl is exported and is a function', async () => {
    const mod = await import('../src/index')
    expect(typeof mod.startRepl).toBe('function')
  })

  test('startTinker is re-exported', async () => {
    const mod = await import('../src/index')
    expect(typeof mod.startTinker).toBe('function')
  })

  test('tinkerEval is re-exported', async () => {
    const mod = await import('../src/index')
    expect(typeof mod.tinkerEval).toBe('function')
  })

  test('tinkerPrint is re-exported', async () => {
    const mod = await import('../src/index')
    expect(typeof mod.tinkerPrint).toBe('function')
  })

  test('getHistoryPath is re-exported', async () => {
    const mod = await import('../src/index')
    expect(typeof mod.getHistoryPath).toBe('function')
  })

  test('readHistory is re-exported', async () => {
    const mod = await import('../src/index')
    expect(typeof mod.readHistory).toBe('function')
  })

  test('appendHistory is re-exported', async () => {
    const mod = await import('../src/index')
    expect(typeof mod.appendHistory).toBe('function')
  })

  test('clearHistory is re-exported', async () => {
    const mod = await import('../src/index')
    expect(typeof mod.clearHistory).toBe('function')
  })

  test('honors config.setup string even when combined with bootstrap and loadFile', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { startRepl } = await import('../src/index')

    const dir = mkdtempSync(join(tmpdir(), 'stacks-repl-setup-'))
    const file = join(dir, 'preload.ts')
    writeFileSync(file, 'globalThis.__replTestOrder = ["file"];\n')

    try {
      const result = await startRepl({
        stacksPreload: false,
        banner: false,
        loadFile: file,
        bootstrap: 'globalThis.__replTestOrder.push("bootstrap");',
        setup: 'globalThis.__replTestOrder.push("setup");',
        eval: 'globalThis.__replTestOrder.push("eval");',
      })

      expect(result.exitCode).toBe(0)
      expect((globalThis as Record<string, unknown>).__replTestOrder).toEqual(['file', 'bootstrap', 'setup', 'eval'])
    }
    finally {
      delete (globalThis as Record<string, unknown>).__replTestOrder
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('executes config.setup callback hook before starting the REPL session', async () => {
    const { startRepl } = await import('../src/index')
    const events: string[] = []

    try {
      ;(globalThis as Record<string, unknown>).__replHookEvents = events
      const result = await startRepl({
        stacksPreload: false,
        banner: false,
        bootstrap: 'globalThis.__replHookEvents.push("bootstrap");',
        setup: async () => {
          await Promise.resolve()
          events.push('setup-hook')
        },
        eval: 'globalThis.__replHookEvents.push("eval");',
      })

      expect(result.exitCode).toBe(0)
      expect(events).toEqual(['setup-hook', 'bootstrap', 'eval'])
    }
    finally {
      delete (globalThis as Record<string, unknown>).__replHookEvents
    }
  })
})
