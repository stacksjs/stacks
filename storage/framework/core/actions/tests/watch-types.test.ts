import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { watchTypes } from '../src/generate/index'

async function waitUntil(condition: () => boolean, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (!condition() && Date.now() < deadline)
    await Bun.sleep(20)
  return condition()
}

describe('watchTypes', () => {
  it('runs a trailing regeneration when another file changes during an inflight pass', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-watch-types-'))
    const controller = new AbortController()
    let calls = 0
    let releaseFirst: (() => void) | undefined

    const watchPromise = watchTypes({
      watchDirs: [dir],
      debounceMs: 30,
      regenerate: async () => {
        calls++
        if (calls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve
          })
        }
      },
    }, controller.signal)

    try {
      // Allow fs.watch to settle before mutating the directory.
      await Bun.sleep(40)
      writeFileSync(join(dir, 'First.ts'), 'export default 1\n')
      expect(await waitUntil(() => calls === 1)).toBe(true)

      // Save another file while the first pass is still running; it must not be dropped.
      writeFileSync(join(dir, 'Second.ts'), 'export default 2\n')
      await Bun.sleep(60)
      releaseFirst?.()

      expect(await waitUntil(() => calls === 2)).toBe(true)
    }
    finally {
      controller.abort()
      await watchPromise
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('recovers and keeps watching after a failed regeneration pass', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-watch-types-err-'))
    const controller = new AbortController()
    let calls = 0

    const watchPromise = watchTypes({
      watchDirs: [dir],
      debounceMs: 30,
      regenerate: async () => {
        calls++
        if (calls === 1)
          throw new Error('transient parse error')
      },
    }, controller.signal)

    try {
      await Bun.sleep(40)
      writeFileSync(join(dir, 'Broken.ts'), 'export default (\n')
      expect(await waitUntil(() => calls === 1)).toBe(true)

      writeFileSync(join(dir, 'Broken.ts'), 'export default 42\n')
      expect(await waitUntil(() => calls === 2)).toBe(true)
    }
    finally {
      controller.abort()
      await watchPromise
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
