import { afterEach, describe, expect, it } from 'bun:test'
import { Exceptions } from '@stacksjs/error-handling/exceptions'
import { registerErrorReporter } from '@stacksjs/error-handling/reporters'
import { reportBackgroundTaskExit } from '../src/schedule'

const detachCallbacks: Array<() => void> = []

afterEach(() => {
  Exceptions.reset()
  while (detachCallbacks.length > 0) {
    detachCallbacks.pop()?.()
  }
})

describe('scheduler background child exit reporting', () => {
  it('routes non-zero background child exits through report(), Exceptions, and registered error reporters', () => {
    const received: Array<{ message: string, context?: Record<string, unknown> }> = []
    detachCallbacks.push(registerErrorReporter({
      name: 'scheduler-bg-exit-reporter',
      report(event) {
        received.push({
          message: event.error.message,
          context: event.context as Record<string, unknown> | undefined,
        })
      },
    }))

    Exceptions.context(() => ({ role: 'scheduler' }))

    reportBackgroundTaskExit('nightly-backup', 4321, 2, null)

    expect(received).toHaveLength(1)
    expect(received[0]?.message).toContain('nightly-backup')
    expect(received[0]?.message).toContain('exited with code 2')
    expect(received[0]?.context).toMatchObject({
      task: 'nightly-backup',
      pid: 4321,
      exitCode: 2,
      role: 'scheduler',
    })
  })

  it('does not report clean exits (code 0) or graceful signal terminations to error reporters', () => {
    const received: Array<unknown> = []
    detachCallbacks.push(registerErrorReporter({
      name: 'scheduler-bg-clean-reporter',
      report(event) {
        received.push(event)
      },
    }))

    reportBackgroundTaskExit('nightly-backup', 4321, 0, null)
    reportBackgroundTaskExit('nightly-backup', 4321, null, 'SIGTERM')

    expect(received).toHaveLength(0)
  })
})
