import { afterEach, describe, expect, test } from 'bun:test'
import { getActionRunner, runNamedAction, setActionRunner } from '../src/index'

const initialRunner = getActionRunner()

afterEach(() => {
  setActionRunner(initialRunner as any)
})

describe('@stacksjs/action-runner deep edge cases', () => {
  test('propagates synchronous and asynchronous errors from registered runner verbatim', async () => {
    const boom = new TypeError('runner exploded')
    setActionRunner(async () => {
      throw boom
    })

    await expect(runNamedAction('failing-action')).rejects.toBe(boom)
  })

  test('forwards undefined options, empty action names, and preserves return values including falsy values', async () => {
    const calls: Array<{ action: string, options: unknown }> = []
    setActionRunner(async (action, options) => {
      calls.push({ action: String(action), options })
      if (action === 'zero')
        return 0
      if (action === 'false')
        return false
      if (action === 'null')
        return null
      return ''
    })

    expect(await runNamedAction('zero')).toBe(0)
    expect(await runNamedAction('false', undefined)).toBe(false)
    expect(await runNamedAction('null', { verbose: false })).toBeNull()
    expect(await runNamedAction('')).toBe('')

    expect(calls).toEqual([
      { action: 'zero', options: undefined },
      { action: 'false', options: undefined },
      { action: 'null', options: { verbose: false } },
      { action: '', options: undefined },
    ])
  })

  test('replacing the registered runner immediately affects subsequent calls', async () => {
    setActionRunner(async () => 'first')
    expect(await runNamedAction('x')).toBe('first')

    setActionRunner(async () => 'second')
    expect(await runNamedAction('x')).toBe('second')
  })
})
