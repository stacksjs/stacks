import { expect, test } from 'bun:test'
import { copyFileSync, existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runIsolated } from '../../testing/src/isolated'

test.each(['path', 'testing'])('SQLite keeps its path configurable after importing the packaged %s helper', async (helper) => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'stacks-lazy-sqlite-')))
  const initial = join(tmp, 'initial.sqlite')
  const selected = join(tmp, 'selected.sqlite')
  const later = join(tmp, 'later.sqlite')
  try {
    // Run outside the framework's tsconfig to exercise the package exports
    // an installed application loads, including their transitive imports.
    copyFileSync(join(import.meta.dir, 'fixtures/lazy-sqlite-path.ts'), join(tmp, 'probe.ts'))
    symlinkSync(join(import.meta.dir, '../../../../../node_modules'), join(tmp, 'node_modules'), 'junction')
    const result = await runIsolated('probe.ts', {
      cwd: tmp,
      preload: [],
      args: [helper, selected, later],
      envFile: false,
      env: { DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: initial },
      timeoutMs: 10_000,
    })
    if (result.code !== 0)
      throw new Error(`SQLite fixture exited ${result.code}\n${result.stdout}\n${result.stderr}`)
    expect(result.stdout.trim()).toBe(JSON.stringify([selected, selected]))
    expect(existsSync(initial)).toBe(false)
    expect(existsSync(later)).toBe(false)
  }
  finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}, 15_000)
