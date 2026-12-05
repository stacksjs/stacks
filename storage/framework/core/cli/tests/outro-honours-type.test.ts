import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { log } from '@stacksjs/logging'
import { outro } from '../src/helpers'

/**
 * `outro` reports at the level its caller asked for.
 *
 * `OutroOptions.type` has offered `'error' | 'warning' | 'success' | 'info'` for
 * as long as it has existed, and `outro` read only `'info'` - everything else
 * fell through to `log.success`. So a command that ended in failure and said so
 * through `type` still closed with a green line. `buddy seed` is the visible
 * case: 55 of 57 models seeded, exit code 1, and a SUCCESS line announcing the
 * two that failed, which is the line an operator scanning for red reads.
 */

const levels: string[] = []
const spies: Array<{ mockRestore: () => void }> = []

beforeEach(() => {
  levels.length = 0
  for (const level of ['info', 'warn', 'error', 'success'] as const) {
    spies.push(
      spyOn(log, level).mockImplementation((() => {
        levels.push(level)
        return Promise.resolve()
      }) as typeof log[typeof level]),
    )
  }
  spies.push(spyOn(log, 'flush').mockResolvedValue(undefined))
})

afterEach(() => {
  for (const spy of spies) {
    spy.mockRestore()
  }
  spies.length = 0
})

async function outroWith(options: Record<string, unknown>): Promise<string[]> {
  levels.length = 0
  await outro('done', options as any)
  return [...levels]
}

describe('outro', () => {
  it('reports an error type through log.error', async () => {
    expect(await outroWith({ type: 'error' })).toContain('error')
  })

  it('reports a warning type through log.warn', async () => {
    expect(await outroWith({ type: 'warning' })).toContain('warn')
  })

  it('still reports success as success', async () => {
    expect(await outroWith({ type: 'success' })).toContain('success')
  })

  it('honours the type when a startTime is timing the run too', async () => {
    expect(await outroWith({ type: 'error', startTime: performance.now(), useSeconds: true })).toContain('error')
    expect(await outroWith({ type: 'warning', startTime: performance.now(), useSeconds: true })).toContain('warn')
  })
})
