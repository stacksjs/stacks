import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireSchedulerLock, lockFileName } from '../src/scheduler-lock'

describe('scheduler-lock atomic reclaim & release ownership guard', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stacks-sched-lock-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  test('concurrent stale lock reclaim elects exactly one winner and leaves no temp reclaim files', async () => {
    const taskName = 'billing:reconcile'
    const lockPath = join(dir, lockFileName(taskName))
    writeFileSync(lockPath, JSON.stringify({
      token: 'stale-owner',
      acquiredAt: Date.now() - 60_000,
      monotonicStart: 1,
      holder: 99999,
    }))

    const results = await Promise.all(
      Array.from({ length: 12 }, () => acquireSchedulerLock(taskName, 1_000, null, null, dir)),
    )

    const winners = results.filter(Boolean)
    expect(winners).toHaveLength(1)

    // No dangling .reclaim.* files
    const leftover = readdirSync(dir).filter(f => f.includes('.reclaim.') || f.includes('.release.'))
    expect(leftover).toEqual([])

    // Winner can release cleanly
    await winners[0]!.release()
    expect(existsSync(lockPath)).toBe(false)
    expect(readdirSync(dir)).toEqual([])
  })

  test('release does not delete a newer owner lock after expiry + reclaim', async () => {
    const taskName = 'reports:nightly'
    const lockPath = join(dir, lockFileName(taskName))

    const first = await acquireSchedulerLock(taskName, 50, null, null, dir)
    expect(first).not.toBeNull()

    // Simulate first lock aging past expiry
    const firstBody = JSON.parse(readFileSync(lockPath, 'utf8'))
    firstBody.acquiredAt = Date.now() - 10_000
    writeFileSync(lockPath, JSON.stringify(firstBody))

    // Second owner reclaims
    const second = await acquireSchedulerLock(taskName, 50, null, null, dir)
    expect(second).not.toBeNull()
    const secondBody = JSON.parse(readFileSync(lockPath, 'utf8'))
    expect(secondBody.token).not.toBe(firstBody.token)

    // First owner finally calls release() — must NOT delete second's lock!
    await first!.release()
    expect(existsSync(lockPath)).toBe(true)
    const stillPresent = JSON.parse(readFileSync(lockPath, 'utf8'))
    expect(stillPresent.token).toBe(secondBody.token)

    // Second owner releases normally
    await second!.release()
    expect(existsSync(lockPath)).toBe(false)
  })

  test('corrupt stale lock file is reclaimed atomically', async () => {
    const taskName = 'cleanup:tmp'
    const lockPath = join(dir, lockFileName(taskName))
    writeFileSync(lockPath, '{not-valid-json')

    const handle = await acquireSchedulerLock(taskName, 0, null, null, dir)
    expect(handle).not.toBeNull()
    await handle!.release()
    expect(existsSync(lockPath)).toBe(false)
  })
})
