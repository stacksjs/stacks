import { describe, expect, it } from 'bun:test'
import { parseSchedulerRegistry, SchedulerOperationError } from './scheduler-operations'

describe('scheduler operations', () => {
  it('parses the Buddy scheduler registry marker', () => {
    const tasks = parseSchedulerRegistry([
      'loading application',
      'STACKS_SCHEDULE_JSON={"jobs":[{"name":"Cleanup","pattern":"0 * * * *","timezone":"UTC","nextRun":"2026-08-12T12:00:00.000Z","enabled":false}],"locks":[]}',
    ].join('\n'))

    expect(tasks).toEqual([{
      name: 'Cleanup',
      pattern: '0 * * * *',
      timezone: 'UTC',
      nextRun: '2026-08-12T12:00:00.000Z',
      enabled: false,
    }])
  })

  it('rejects unmarked output instead of guessing', () => {
    expect(() => parseSchedulerRegistry('{"jobs":[]}')).toThrow(SchedulerOperationError)
  })
})

it('never treats a malformed pause state as permission to run', () => {
  for (const enabled of [null, undefined, 'false', 0, {}]) {
    const payload = JSON.stringify({ jobs: [{ name: 'Cleanup', enabled }] })
    expect(() => parseSchedulerRegistry(`STACKS_SCHEDULE_JSON=${payload}`)).toThrow(SchedulerOperationError)
  }
})

it('reports a null registry as an invalid scheduler response', () => {
  expect(() => parseSchedulerRegistry('STACKS_SCHEDULE_JSON=null')).toThrow(SchedulerOperationError)
})
