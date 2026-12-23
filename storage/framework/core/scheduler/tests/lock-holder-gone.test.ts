import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { acquireSchedulerLock, lockFileName, lockHolderIsGone } from '../src/scheduler-lock'

const DAY = 24 * 60 * 60_000
let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'stacks-sched-gone-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function exitedPid(): number {
  return Bun.spawnSync([process.execPath, '-e', '0']).pid
}

describe('a scheduler lock whose process is gone', () => {
  test('is taken over at once instead of after a day', async () => {
    const path = join(dir, lockFileName('nightly'))
    writeFileSync(path, JSON.stringify({ token: 'dead', acquiredAt: Date.now(), monotonicStart: 1, holder: exitedPid(), host: hostname(), processStartedAt: 1 }))
    const results = await Promise.all(Array.from({ length: 8 }, () => acquireSchedulerLock('nightly', DAY, null, null, dir)))
    expect(results.filter(Boolean)).toHaveLength(1)
    await results.find(Boolean)!.release()
  })

  test('is left alone while its process runs, or runs somewhere else', async () => {
    const first = await acquireSchedulerLock('nightly', DAY, null, null, dir)
    expect(first).not.toBeNull()
    expect(await acquireSchedulerLock('nightly', DAY, null, null, dir)).toBeNull()
    const body = JSON.parse(readFileSync(join(dir, lockFileName('nightly')), 'utf8'))
    expect(lockHolderIsGone(body)).toBe(false)

    writeFileSync(join(dir, lockFileName('other')), JSON.stringify({ token: 'x', acquiredAt: Date.now(), monotonicStart: 1, holder: exitedPid(), host: 'another-machine', processStartedAt: 1 }))
    expect(await acquireSchedulerLock('other', DAY, null, null, dir)).toBeNull()
  })

  test('is recognized when a restarted container reuses its PID', () => {
    const body = { holder: process.pid, host: hostname() }
    expect(lockHolderIsGone({ ...body, processStartedAt: 1 })).toBe(true)
    expect(lockHolderIsGone(body)).toBe(false)
    expect(lockHolderIsGone({ holder: exitedPid() })).toBe(false)
    expect(lockHolderIsGone({ host: hostname(), holder: Number.NaN })).toBe(false)
  })
})
