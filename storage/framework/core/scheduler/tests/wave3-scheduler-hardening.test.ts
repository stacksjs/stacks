import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Schedule } from '../src/schedule'

describe('Wave 3 scheduler hardening', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    Schedule.setFetch(null)
    await Schedule.gracefulShutdown({ timeoutMs: 1000 })
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('pingUrl passes redirect: manual and cancels response bodies (#114)', async () => {
    let seenRedirect: RequestRedirect | undefined
    let bodyCancelled = false

    Schedule.setFetch((async (_url: string | URL | Request, init?: RequestInit) => {
      seenRedirect = init?.redirect
      return {
        ok: true,
        status: 200,
        body: {
          cancel: async () => {
            bodyCancelled = true
          },
        },
      } as unknown as Response
    }) as typeof fetch)

    new Schedule(() => 'ok')
      .withName('wave3-ping-test')
      .pingBefore('https://example.test/ping')
      .daily()

    await Bun.sleep(5)
    await Schedule.runNow('wave3-ping-test')
    expect(seenRedirect).toBe('manual')
    expect(bodyCancelled).toBe(true)
  })

  it('enforces withMaxRuns(1) atomically under concurrent allowOverlapping runs (#114)', async () => {
    let executions = 0
    new Schedule(async () => {
      executions++
      await new Promise(resolve => setTimeout(resolve, 25))
    })
      .withName('wave3-max-runs-race')
      .allowOverlapping()
      .withMaxRuns(1)
      .daily()

    await Bun.sleep(5)
    await Promise.all([
      Schedule.runNow('wave3-max-runs-race'),
      Schedule.runNow('wave3-max-runs-race'),
      Schedule.runNow('wave3-max-runs-race'),
    ])
    expect(executions).toBe(1)
  })

  it('prevents concurrent acquireLock TOCTOU via synchronous activeLocks sentinel (#84)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sched-lock-w3-'))
    tempDirs.push(dir)
    const internals = Schedule as unknown as { lockDir: string }
    const prevLockDir = internals.lockDir
    internals.lockDir = dir

    try {
      let executions = 0
      new Schedule(async () => {
        executions++
        await new Promise(resolve => setTimeout(resolve, 30))
      })
        .withName('wave3-lock-toctou')
        .withoutOverlapping()
        .allowOverlapping()
        .daily()

      await Bun.sleep(5)
      await Promise.all([
        Schedule.runNow('wave3-lock-toctou'),
        Schedule.runNow('wave3-lock-toctou'),
        Schedule.runNow('wave3-lock-toctou'),
      ])
      expect(executions).toBe(1)
    }
    finally {
      internals.lockDir = prevLockDir
    }
  })

  it('deduplicates concurrent checkInterrupt calls so onInterrupt runs once (#113)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sched-int-w3-'))
    tempDirs.push(dir)
    const { signalScheduleInterrupt } = await import('../src/interrupt')
    const startedAtMs = Date.now() - 1000
    await signalScheduleInterrupt({ cacheDir: dir, nowMs: Date.now() })

    let interruptCount = 0
    const watcher = Schedule.watchForInterrupt({
      startedAtMs,
      pollIntervalMs: 0,
      interruptOptions: { cacheDir: dir },
      onInterrupt: async () => {
        await new Promise(resolve => setTimeout(resolve, 15))
        interruptCount++
      },
    })

    const results = await Promise.all([watcher.checkNow(), watcher.checkNow(), watcher.checkNow()])
    expect(results).toEqual([true, true, true])
    expect(interruptCount).toBe(1)
  })
})
