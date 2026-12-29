import { describe, expect, test } from 'bun:test'
import { terminateWindowsJobAndWait } from '../src/owned-process'

describe('Windows owned-process termination barrier (#3143, #2991)', () => {
  test('retains SYNCHRONIZE handles before TerminateJobObject, waits on every handle, and closes all handles', () => {
    const events: string[] = []
    const handles = new Map<number, bigint>([
      [101, 0x1001n],
      [202, 0x2002n],
      [303, 0x3003n],
    ])

    const result = terminateWindowsJobAndWait({
      listJobPids: () => {
        events.push('list')
        return [101, 202]
      },
      openSynchronizeHandle: (pid) => {
        events.push(`open:${pid}`)
        return handles.get(pid) ?? 0n
      },
      terminateJob: () => {
        events.push('terminate')
      },
      waitForHandle: (handle, timeoutMs) => {
        events.push(`wait:${handle.toString(16)}:${timeoutMs > 0}`)
        return 0 // WAIT_OBJECT_0
      },
      closeHandle: (handle) => {
        events.push(`close:${handle.toString(16)}`)
      },
      now: () => 1000,
    }, [202, 303], 2000)

    expect(result.waitedPids).toEqual([101, 202, 303])
    expect(events).toEqual([
      'list',
      'open:101',
      'open:202',
      'open:303',
      'terminate',
      'wait:1001:true',
      'wait:2002:true',
      'wait:3003:true',
      'close:1001',
      'close:2002',
      'close:3003',
    ])
  })

  test('skips already-exited PIDs (null handle) while still terminating the job', () => {
    let terminated = false
    const closed: bigint[] = []

    const result = terminateWindowsJobAndWait({
      listJobPids: () => [404, 505],
      openSynchronizeHandle: pid => (pid === 505 ? 0x505n : 0n),
      terminateJob: () => { terminated = true },
      waitForHandle: () => 0,
      closeHandle: handle => { closed.push(handle) },
      now: () => 100,
    }, [0, -1], 1000)

    expect(terminated).toBe(true)
    expect(result.waitedPids).toEqual([505])
    expect(closed).toEqual([0x505n])
  })

  test('disposes all retained handles even when TerminateJobObject throws or a wait times out', () => {
    const closedOnTerminateError: bigint[] = []
    expect(() => terminateWindowsJobAndWait({
      listJobPids: () => [11, 22],
      openSynchronizeHandle: pid => BigInt(pid),
      terminateJob: () => { throw new Error('TerminateJobObject failed') },
      waitForHandle: () => 0,
      closeHandle: handle => { closedOnTerminateError.push(handle) },
    })).toThrow('TerminateJobObject failed')
    expect(closedOnTerminateError).toEqual([11n, 22n])

    const closedOnTimeout: bigint[] = []
    expect(() => terminateWindowsJobAndWait({
      listJobPids: () => [33, 44],
      openSynchronizeHandle: pid => BigInt(pid),
      terminateJob: () => {},
      waitForHandle: handle => (handle === 44n ? 0x102 : 0),
      closeHandle: handle => { closedOnTimeout.push(handle) },
    })).toThrow('Native Windows process 44 termination wait failed (timed out)')
    expect(closedOnTimeout).toEqual([33n, 44n])
  })
})
