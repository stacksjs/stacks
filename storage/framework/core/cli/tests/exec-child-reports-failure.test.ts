import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { CommandExitError, exec } from '../src/exec'
import { buddyOptionArgs } from '../src/parse'

// A failed typecheck used to end with the command line printed three times, a
// lookup in the app's `errors` table, and the framework's own source.

describe('childReportsFailure', () => {
  const printed = spyOn(console, 'error').mockImplementation(() => {})
  afterEach(() => printed.mockClear())

  it('hands a non-zero exit back without printing it again', async () => {
    const result = await exec(['sh', '-c', 'exit 3'], { childReportsFailure: true })
    expect(result.isErr).toBe(true)
    expect(result.isErr && result.error).toBeInstanceOf(CommandExitError)
    expect(result.isErr && (result.error as CommandExitError).exitCode).toBe(3)
    expect(printed).not.toHaveBeenCalled()
  })

  it('does not call a killed command an explained failure', async () => {
    const result = await exec(['sh', '-c', 'kill -KILL $$'], { childReportsFailure: true })
    expect(result.isErr).toBe(true)
    expect(result.isErr && result.error).not.toBeInstanceOf(CommandExitError)
    expect(result.isErr && String(result.error)).toContain('SIGKILL')
  })

  it('still prints for every other caller', async () => {
    expect((await exec(['sh', '-c', 'exit 3'])).isErr).toBe(true)
    expect(printed).toHaveBeenCalled()
  })

  it('stays out of the child\'s arguments', () => {
    expect(buddyOptionArgs({ childReportsFailure: true, verbose: true })).toEqual(['--verbose'])
  })
})
