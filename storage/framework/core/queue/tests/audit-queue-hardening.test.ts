import { describe, expect, it } from 'bun:test'
import { resolveListenerFile, runJob } from '../src/job'
import {
  acquireUniqueLock,
  releaseUniqueLock,
  renewUniqueLock,
  uniqueLockClaim,
  unlockUniqueJob,
} from '../src/unique-lock'

describe('queue security & reliability hardening', () => {
  it('blocks arbitrary module paths, traversal, and non-script extensions in resolveListenerFile & runJob', async () => {
    expect(await resolveListenerFile('/etc/passwd')).toBeNull()
    expect(await resolveListenerFile('/tmp/evil.ts')).toBeNull()
    expect(await resolveListenerFile('../../package.json')).toBeNull()
    expect(await resolveListenerFile('../../../etc/passwd.ts')).toBeNull()
    expect(await resolveListenerFile('SendWelcome.ts\0.txt')).toBeNull()
    expect(await resolveListenerFile('SendWelcome.json')).toBeNull()

    await expect(runJob('__stacks_queued_listener__', {
      payload: {
        listenerPath: '/tmp/arbitrary-module.ts',
        event: 'user:created',
        payload: {},
      },
    })).rejects.toThrow('Refusing to execute unverified or missing listener path')
  })

  it('fences unique job lock release and renewal with owner tokens', async () => {
    const jobName = `AuditFenceJob_${Date.now()}`
    const claimA = uniqueLockClaim(jobName, { id: 1 }, { for: 60 })
    const claimB = uniqueLockClaim(jobName, { id: 1 }, { for: 60 })

    expect(claimA.owner).toBeTruthy()
    expect(claimB.owner).toBeTruthy()
    expect(claimA.owner).not.toBe(claimB.owner)

    try {
      expect(await acquireUniqueLock(claimA)).toBe(true)
      // Second acquisition fails while A holds it
      expect(await acquireUniqueLock(claimB)).toBe(false)

      // Stale/wrong owner B cannot release A's lock
      await releaseUniqueLock(claimA.key, claimB.owner)
      expect(await acquireUniqueLock(claimB)).toBe(false)

      // Wrong owner B renewing should not break A's lock, and A can still release it
      await renewUniqueLock(claimB)
      await releaseUniqueLock(claimA.key, claimA.owner)

      // Now B can acquire cleanly
      expect(await acquireUniqueLock(claimB)).toBe(true)
      await releaseUniqueLock(claimB.key, claimB.owner)
    }
    finally {
      await unlockUniqueJob(jobName).catch(() => {})
    }
  })
})
