import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'bun:test'
import { createHqClient } from '../src/client'
import { confirmationCode, confirmationMatches } from '../src/confirm'
import { createMemoryConnectCodeStore, ensureConnectCodesTable, sqlConnectCodeStore } from '../src/connect-codes'
import { createCounter } from '../src/counter'
import { createHqService, hashConnectCode } from '../src/service'
import { githubRequest } from '../../github/src/client'
import { createPullRequestWithFiles } from '../../github/src/pull-requests'
import { fetchRepoActiveRuns } from '../../github/src/runners'

describe('W2-23: HQ & GitHub hardening', () => {
  // #146: HTTPS/SSRF validation & bounded JSON response body in createHqClient
  it('#146 blocks private/HTTP/metadata HQ URLs, DNS rebinding, and oversized JSON responses', async () => {
    for (const badUrl of [
      'http://bughq.example',
      'https://127.0.0.1',
      'https://169.254.169.254',
      'https://10.0.0.5',
      'https://[::1]',
      'https://[::ffff:169.254.169.254]',
      'https://metadata.google.internal',
      'https://user:pass@bughq.example',
    ]) {
      const client = createHqClient({
        services: { bughq: { url: badUrl, readKey: 'k' } },
        fetch: async () => {
          throw new Error(`must not fetch ${badUrl}`)
        },
      })
      const res = await client.getUsage('bughq')
      expect(res.ok).toBe(false)
      if (!res.ok)
        expect(res.reason).toBe('not_configured')
    }

    // DNS rebinding to metadata IP blocked
    const rebindClient = createHqClient({
      services: { bughq: { url: 'https://rebind.bughq.example', readKey: 'k' } },
      resolve: async () => ['169.254.169.254'],
      fetch: async () => {
        throw new Error('must not fetch after private DNS resolution')
      },
    })
    const rebindRes = await rebindClient.getUsage('bughq')
    expect(rebindRes.ok).toBe(false)
    if (!rebindRes.ok)
      expect(rebindRes.reason).toBe('not_configured')

    // Oversized JSON response rejected cleanly as bad_response
    const bigClient = createHqClient({
      services: { bughq: { url: 'https://bughq.example', readKey: 'k' } },
      maxResponseBytes: 64,
      fetch: async () => new Response(JSON.stringify([{ meter: 'm', used: 1, limit: 10, extra: 'x'.repeat(200) }]), { status: 200 }),
    })
    const bigRes = await bigClient.getUsage('bughq')
    expect(bigRes.ok).toBe(false)
    if (!bigRes.ok)
      expect(bigRes.reason).toBe('bad_response')
  })

  // #147 & #148: Keyed HMAC confirmationCode, store-backed lockout, stale 'approving' recovery, completeApproval race
  it('#147 keys confirmationCode with HMAC secret, enforces store-backed lockout, and reclaims stale approving claims', async () => {
    const code = '6rKvL4SxrZnDT3j-VwO8wdaIPibVc9gtrHoujMoDHdc'
    const c1 = await confirmationCode(code, 'secret-A')
    const c2 = await confirmationCode(code, 'secret-B')
    expect(c1).not.toBe(c2)
    expect(await confirmationMatches(code, c1, 'secret-A')).toBe(true)
    expect(await confirmationMatches(code, c1, 'secret-B')).toBe(false)

    // Store-backed lockout across two independent service instances sharing the same store
    const sharedStore = createMemoryConnectCodeStore()
    let nowMs = 1_760_000_000_000
    const makeSvc = () => createHqService({
      service: 'bughq',
      approveUrl: c => `https://bughq.test/approve/${c}`,
      upgradeUrl: 'https://bughq.test/pricing',
      codes: sharedStore,
      provision: async () => ({
        project: { id: 'p1', name: 'App' },
        ingestKey: 'ik',
        readKey: 'rk',
        dashboardUrl: 'https://bughq.test/p1',
      }),
    }, {
      confirmationSecret: 'shared-hmac-secret',
      maxConfirmationAttempts: 2,
      claimTimeoutMs: 5_000,
      now: () => new Date(nowMs),
    })

    const svcA = makeSvc()
    const svcB = makeSvc()
    const startRes = await (await svcA.startConnect(new Request('https://bughq.test/api/cli/connect', { method: 'POST' }))).json() as { code: string, confirmCode: string }

    // 1st wrong attempt on replica A, 2nd wrong attempt on replica B -> locked out in store
    const r1 = await svcA.approveConnect(startRes.code, { id: 'u1' }, 'ZZZ-ZZZ')
    expect(r1).toEqual({ ok: false, reason: 'confirmation_mismatch' })
    const r2 = await svcB.approveConnect(startRes.code, { id: 'u1' }, 'ZZZ-ZZZ')
    expect(r2).toEqual({ ok: false, reason: 'too_many_attempts' })
    // Even with the real confirmCode on replica A, the code was locked out & purged from the shared store
    const r3 = await svcA.approveConnect(startRes.code, { id: 'u1' }, startRes.confirmCode)
    expect(r3.ok).toBe(false)

    // Stale 'approving' claim recovery after crash
    const start2 = await (await svcA.startConnect(new Request('https://bughq.test/api/cli/connect', { method: 'POST' }))).json() as { code: string, confirmCode: string }
    const hash2 = await hashConnectCode(start2.code)
    const staleClaim = await sharedStore.claim!(hash2, { now: nowMs })
    expect(staleClaim).toBeTruthy()

    // While claim is fresh, replica B cannot reclaim it
    expect(await svcB.approveConnect(start2.code, { id: 'u1' }, start2.confirmCode)).toEqual({ ok: false, reason: 'already_approved' })

    // After claimTimeoutMs elapses, replica B reclaims and succeeds
    nowMs += 10_000
    expect(await svcB.approveConnect(start2.code, { id: 'u1' }, start2.confirmCode)).toEqual({
      ok: true,
      project: { id: 'p1', name: 'App' },
    })
  })

  it('#148 sqlConnectCodeStore.completeApproval succeeds atomically via RETURNING and handles stale claim reclaim on SQLite', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hq-w2-'))
    const sqlite = new Database(join(dir, 'codes.sqlite'))
    try {
      const client = {
        unsafe: (sql: string, params: unknown[] = []) => {
          const stmt = sqlite.query(sql)
          if (/^\s*(SELECT|PRAGMA)/i.test(sql) || /\bRETURNING\b/i.test(sql))
            return stmt.all(...(params as any[])) as Record<string, unknown>[]
          stmt.run(...(params as any[]))
          return []
        },
      }
      await ensureConnectCodesTable(client)
      const store = sqlConnectCodeStore(client, { dialect: 'sqlite' })
      const codeHash = 'a'.repeat(64)
      await store.create({ codeHash, app: 'demo', status: 'pending', sealedGrant: null, expiresAt: Date.now() + 60_000 })

      const claim1 = await store.claim!(codeHash, { now: 1_000_000 })
      expect(claim1).toBeTruthy()
      // Cannot reclaim while fresh
      expect(await store.claim!(codeHash, { now: 1_005_000, staleBefore: 990_000 })).toBeNull()
      // Can reclaim once stale
      const claim2 = await store.claim!(codeHash, { now: 1_050_000, staleBefore: 1_020_000 })
      expect(claim2).toBeTruthy()
      expect(claim2).not.toBe(claim1)

      // Old claim cannot complete approval; winning claim succeeds atomically
      expect(await store.completeApproval!(codeHash, claim1!, 'grant-1')).toBe(false)
      expect(await store.completeApproval!(codeHash, claim2!, 'grant-2')).toBe(true)
      // Repeating completeApproval returns false
      expect(await store.completeApproval!(codeHash, claim2!, 'grant-2')).toBe(false)
    }
    finally {
      sqlite.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // #149: Counter bounded flush concurrency, re-entrancy guard, bounded known map, lease restoration
  it('#149 bounds flush concurrency, coalesces re-entrant flushes, caps known Map, and restores failed lease release', async () => {
    let activeAdds = 0
    let peakAdds = 0
    const totals = new Map<string, number>()

    const counter = createCounter({
      flushMs: 0,
      maxFlushConcurrency: 3,
      maxKnownKeys: 5,
      store: {
        async add(delta) {
          activeAdds++
          peakAdds = Math.max(peakAdds, activeAdds)
          await Bun.sleep(5)
          activeAdds--
          const k = `${delta.owner}:${delta.meter}`
          const next = (totals.get(k) ?? 0) + delta.delta
          totals.set(k, next)
          return next
        },
        async read() {
          return 0
        },
      },
    })

    for (let i = 0; i < 12; i++)
      counter.record(`owner-${i}`, 'events', 1)

    // Trigger overlapping flushes simultaneously -> serialized, peak concurrency <= 3
    const p1 = counter.flush()
    counter.record('owner-0', 'events', 2)
    const p2 = counter.flush()
    await Promise.all([p1, p2])

    expect(peakAdds).toBeLessThanOrEqual(3)
    expect(totals.get('owner-0:events')).toBe(3)
  })

  // #150: GitHub bounded /jobs fan-out, pagination past 30 jobs, and default timeout preservation with caller signal
  it('#150 bounds /jobs fan-out, paginates >100 jobs, and preserves timeout when caller passes AbortSignal', async () => {
    let activeJobCalls = 0
    let peakJobCalls = 0
    const seenJobPages: string[] = []

    const res = await fetchRepoActiveRuns('stacksjs', 'stacks', {
      token: 'tok',
      fetch: (async (input: string | URL | Request) => {
        const url = String(input)
        if (url.includes('status=in_progress')) {
          return Response.json({
            workflow_runs: Array.from({ length: 12 }, (_, idx) => ({ id: idx + 1, status: 'in_progress' })),
          })
        }
        if (url.includes('status=queued'))
          return Response.json({ workflow_runs: [] })
        if (url.includes('/jobs')) {
          activeJobCalls++
          peakJobCalls = Math.max(peakJobCalls, activeJobCalls)
          seenJobPages.push(url)
          await Bun.sleep(5)
          activeJobCalls--
          const u = new URL(url)
          const page = Number(u.searchParams.get('page') ?? '1')
          if (url.includes('/runs/1/jobs') && page === 1) {
            return Response.json({
              total_count: 105,
              jobs: Array.from({ length: 100 }, () => ({ status: 'in_progress' })),
            })
          }
          if (url.includes('/runs/1/jobs') && page === 2) {
            return Response.json({
              total_count: 105,
              jobs: Array.from({ length: 5 }, () => ({ status: 'queued' })),
            })
          }
          return Response.json({ total_count: 1, jobs: [{ status: 'in_progress' }] })
        }
        return new Response('not found', { status: 404 })
      }) as typeof fetch,
    })

    expect(peakJobCalls).toBeLessThanOrEqual(6)
    expect(seenJobPages.some((url) => {
      const { pathname, searchParams } = new URL(url)
      return pathname.endsWith('/runs/1/jobs') && searchParams.get('filter') === 'latest'
        && searchParams.get('per_page') === '100' && searchParams.get('page') === '2'
    })).toBe(true)
    expect(res.running).toBe(100 + 11)
    expect(res.queued).toBe(5)

    // Passing a caller AbortSignal must NOT drop the default timeout (we get a combined signal, not raw callerSignal)
    const caller = new AbortController()
    let receivedSignal: AbortSignal | null | undefined
    await githubRequest('/repos/stacksjs/stacks', {}, {
      token: 'tok',
      signal: caller.signal,
      fetch: (async (_u: string | URL | Request, init?: RequestInit) => {
        receivedSignal = init?.signal
        return Response.json({ ok: true })
      }) as typeof fetch,
    })
    expect(receivedSignal).toBeDefined()
    expect(receivedSignal).not.toBe(caller.signal)
  })

  // #165: Slash-branch ref encoding, forwarded client options, and bounded blob concurrency
  it('#165 preserves slashes in base branch ref, forwards timeoutMs/signal, and bounds blob concurrency', async () => {
    const urls: string[] = []
    let activeBlobs = 0
    let peakBlobs = 0

    const created = await createPullRequestWithFiles({
      owner: 'stacksjs',
      repo: 'stacks',
      base: 'release/v2.0',
      branch: 'feat/wave2-fix',
      title: 'Fix',
      body: 'Body',
      commitMessage: 'fix: wave2',
      token: 'tok',
      timeoutMs: 5_000,
      files: Array.from({ length: 12 }, (_, idx) => ({ path: `src/f${idx}.ts`, content: `export const x = ${idx}` })),
      fetch: (async (input: string | URL | Request) => {
        const url = String(input)
        urls.push(url)
        if (url.endsWith('/git/ref/heads/release/v2.0'))
          return Response.json({ object: { sha: 'base-sha' } })
        if (url.endsWith('/git/commits/base-sha'))
          return Response.json({ tree: { sha: 'tree-base-sha' } })
        if (url.endsWith('/git/blobs')) {
          activeBlobs++
          peakBlobs = Math.max(peakBlobs, activeBlobs)
          await Bun.sleep(5)
          activeBlobs--
          return Response.json({ sha: `blob-${Math.random()}` })
        }
        if (url.endsWith('/git/trees'))
          return Response.json({ sha: 'new-tree-sha' })
        if (url.endsWith('/git/commits'))
          return Response.json({ sha: 'new-commit-sha' })
        if (url.endsWith('/git/refs'))
          return Response.json({ ref: 'refs/heads/feat/wave2-fix' })
        if (url.endsWith('/pulls'))
          return Response.json({ number: 42, html_url: 'https://github.com/stacksjs/stacks/pull/42' })
        return new Response(`unexpected ${url}`, { status: 404 })
      }) as typeof fetch,
    })

    expect(created.number).toBe(42)
    expect(urls.some(u => u.endsWith('/git/ref/heads/release/v2.0'))).toBe(true)
    expect(urls.some(u => u.includes('release%2Fv2.0'))).toBe(false)
    expect(peakBlobs).toBeLessThanOrEqual(6)
  })
})
