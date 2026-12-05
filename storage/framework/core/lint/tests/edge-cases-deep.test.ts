import { describe, expect, test } from 'bun:test'
import * as lint from '../src/index'

describe('@stacksjs/lint deep edge cases', () => {
  test('re-exports pickier public runtime API cleanly', async () => {
    const pickier = await import('pickier')
    const lintKeys = Object.keys(lint).sort()
    const pickierKeys = Object.keys(pickier).sort()

    expect(lintKeys.length).toBeGreaterThan(0)
    expect(lintKeys).toEqual(pickierKeys)
    expect(typeof lint.runLint).toBe('function')
  })
})
