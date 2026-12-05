import { afterEach, describe, expect, it } from 'bun:test'
import { getActionRunner, resetActionRunner, setActionRunner } from '../src/index'

describe('@stacksjs/action-runner Round 5 hardening', () => {
  afterEach(() => {
    resetActionRunner()
  })

  it('supports resetActionRunner() and setActionRunner(null)', () => {
    const runner = async () => 'ok'
    setActionRunner(runner)
    expect(getActionRunner()).toBe(runner)

    setActionRunner(null)
    expect(getActionRunner()).toBeNull()

    setActionRunner(runner)
    resetActionRunner()
    expect(getActionRunner()).toBeNull()
  })
})
