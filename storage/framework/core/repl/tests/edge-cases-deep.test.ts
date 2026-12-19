import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startBunRepl, startRepl } from '../src/index'

describe('@stacksjs/repl deep edge cases', () => {
  test('survives nonexistent loadFile and still executes bootstrap and eval', async () => {
    const origError = console.error
    const errors: unknown[][] = []
    console.error = (...args: unknown[]) => {
      errors.push(args)
    }

    try {
      const result = await startRepl({
        stacksPreload: false,
        banner: false,
        loadFile: join(tmpdir(), `stacks-missing-repl-${Date.now()}.ts`),
        bootstrap: 'globalThis.__replMissingLoadOk = 1;',
        eval: 'globalThis.__replMissingLoadOk += 41;',
      })

      expect(result.exitCode).toBe(0)
      expect((globalThis as Record<string, unknown>).__replMissingLoadOk).toBe(42)
      expect(errors.length).toBeGreaterThan(0)
    }
    finally {
      console.error = origError
      delete (globalThis as Record<string, unknown>).__replMissingLoadOk
    }
  })

  test('handles empty string setup, unicode loadFile content, and showRoutes without crashing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-repl-deep-'))
    const file = join(dir, 'unicode.ts')
    writeFileSync(file, 'globalThis.__replUnicode = "🚀 café 日本語";\n')

    try {
      const result = await startRepl({
        stacksPreload: false,
        banner: false,
        loadFile: file,
        setup: '',
        showRoutes: true,
        eval: 'globalThis.__replUnicodeLen = globalThis.__replUnicode.length;',
      })

      expect(result.exitCode).toBe(0)
      expect((globalThis as Record<string, unknown>).__replUnicode).toBe('🚀 café 日本語')
      expect((globalThis as Record<string, unknown>).__replUnicodeLen).toBe('🚀 café 日本語'.length)
    }
    finally {
      delete (globalThis as Record<string, unknown>).__replUnicode
      delete (globalThis as Record<string, unknown>).__replUnicodeLen
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('propagates rejection from async setup callback before launching tinker', async () => {
    await expect(
      startRepl({
        stacksPreload: false,
        banner: false,
        setup: async () => {
          throw new Error('setup failed intentionally')
        },
        eval: '1 + 1',
      }),
    ).rejects.toThrow('setup failed intentionally')
  })

  test('startBunRepl forwards eval cleanly to underlying tinker', async () => {
    try {
      const result = await startBunRepl({
        stacksPreload: false,
        banner: false,
        eval: 'globalThis.__bunReplDirect = 99;',
      })
      expect(result.exitCode).toBe(0)
      expect((globalThis as Record<string, unknown>).__bunReplDirect).toBe(99)
    }
    finally {
      delete (globalThis as Record<string, unknown>).__bunReplDirect
    }
  })
})

test('resolves a relative loadFile inside the configured session directory', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'stacks-repl-cwd-'))
  const file = 'relative-repl-fixture.ts'
  writeFileSync(join(cwd, file), 'const loadedAnswer = 42')
  try {
    const run = await startRepl({ stacksPreload: false, cwd, loadFile: file, eval: 'if (loadedAnswer !== 42) throw Error()' })
    expect(run.exitCode).toBe(0)
  }
  finally {
    Reflect.deleteProperty(globalThis, 'loadedAnswer')
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('separates semicolon-free bootstrap and setup scripts', async () => {
  try {
    const run = await startRepl({
      stacksPreload: false,
      bootstrap: 'let answerFromSetup = 41 // initial value',
      setup: '(() => { answerFromSetup++ })()',
      eval: 'if (answerFromSetup !== 42) throw Error()',
    })
    expect(run.exitCode).toBe(0)
  }
  finally {
    Reflect.deleteProperty(globalThis, 'answerFromSetup')
  }
})
