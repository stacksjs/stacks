import type { SocialSignInStore } from '../src/socials'
import { describe, expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listen, off } from '@stacksjs/events'
import { resolveSocialSignIn, SocialSignInRefusedError } from '../src/socials'

/**
 * The find-or-create policy behind social sign-in (stacksjs/stacks#2276).
 * The store is injected so the matrix runs without a database; the default
 * store is thin table access in `socials.ts`.
 *
 * The matching policy defaults to 'link' when config carries nothing, which
 * is what these tests run under.
 */

interface FakeState {
  links: Array<{ userId: number, provider: string, providerUserId: string, providerEmail: string | null }>
  /** `verified` defaults to true: a local account that confirmed its address. */
  users: Array<{ id: number, email: string, verified?: boolean }>
}

function storeWith(state: FakeState, seen: unknown[] = []): SocialSignInStore {
  let nextId = Math.max(0, ...state.users.map(user => user.id)) + 1
  return {
    async findLink(provider, providerUserId, tx) {
      seen.push(tx)
      const link = state.links.find(l => l.provider === provider && l.providerUserId === providerUserId)
      return link ? { userId: link.userId } : undefined
    },
    async createLink(link, tx) {
      seen.push(tx)
      state.links.push(link)
    },
    async findUserIdByEmail(email, tx) {
      seen.push(tx)
      return state.users.find(user => user.email === email)?.id
    },
    async isUserEmailVerified(userId, tx) {
      seen.push(tx)
      return state.users.find(user => user.id === userId)?.verified !== false
    },
    async createUser(attrs, tx) {
      seen.push(tx)
      const id = nextId++
      state.users.push({ id, email: attrs.email, verified: attrs.emailVerified })
      return id
    },
  }
}

const githubIdentity = {
  id: '99',
  name: 'Ada Lovelace',
  email: 'ada@example.com',
  emailVerified: true,
  nickname: 'ada',
  avatar: null,
}

describe('resolveSocialSignIn', () => {
  it('a linked identity resolves to its user, ignoring email drift', async () => {
    const state: FakeState = {
      links: [{ userId: 7, provider: 'github', providerUserId: '99', providerEmail: 'old@example.com' }],
      users: [{ id: 7, email: 'current@example.com' }],
    }

    const result = await resolveSocialSignIn('github', { ...githubIdentity, email: 'changed@example.com' }, storeWith(state))

    expect(result).toEqual({ userId: 7, createdUser: false, linked: false })
    expect(state.links).toHaveLength(1)
  })

  it('links a verified provider email onto the existing account', async () => {
    const state: FakeState = { links: [], users: [{ id: 3, email: 'ada@example.com' }] }

    const result = await resolveSocialSignIn('github', githubIdentity, storeWith(state))

    expect(result).toEqual({ userId: 3, createdUser: false, linked: true })
    expect(state.links[0]).toMatchObject({ userId: 3, provider: 'github', providerUserId: '99' })
  })

  it('announces a link it made without being asked, and no other', async () => {
    const heard: unknown[] = []
    const onLinked = (payload: unknown): void => { heard.push(payload) }
    listen('user:social-linked', onLinked as never)
    try {
      const state: FakeState = { links: [], users: [{ id: 3, email: 'ada@example.com' }] }
      await resolveSocialSignIn('github', githubIdentity, storeWith(state))
      expect(heard).toEqual([{ id: 3, email: 'ada@example.com', provider: 'github', providerEmail: 'ada@example.com', automatic: true }])

      // Signing in through the link it made, and a new account's own first link, are no news to anyone.
      await resolveSocialSignIn('github', githubIdentity, storeWith(state))
      await resolveSocialSignIn('github', { ...githubIdentity, id: '100', email: 'new@example.com' }, storeWith({ links: [], users: [] }))
      expect(heard).toHaveLength(1)
    }
    finally {
      off('user:social-linked', onLinked as never)
    }
  })

  it('REFUSES to link an unverified provider email onto an existing account', async () => {
    // The takeover: register victim@example.com at a provider that does not
    // verify email, sign in, inherit the victim's local account. The guard is
    // not configurable.
    const state: FakeState = { links: [], users: [{ id: 3, email: 'ada@example.com' }] }

    for (const emailVerified of [false, null, undefined]) {
      const attempt = resolveSocialSignIn('github', { ...githubIdentity, emailVerified }, storeWith(state))
      await expect(attempt).rejects.toThrow(SocialSignInRefusedError)
      await expect(attempt).rejects.toMatchObject({ reason: 'unverified-provider-email' })
    }
    expect(state.links).toHaveLength(0)
  })

  it('REFUSES to link onto a local account that never verified its address', async () => {
    // The mirror image: the attacker registers the victim's address locally
    // with a password they know and never verifies it. The victim's first
    // "Sign in with GitHub" must not hand them that account.
    const state: FakeState = { links: [], users: [{ id: 3, email: 'ada@example.com', verified: false }] }

    const attempt = resolveSocialSignIn('github', githubIdentity, storeWith(state))
    await expect(attempt).rejects.toThrow(SocialSignInRefusedError)
    await expect(attempt).rejects.toMatchObject({ reason: 'unverified-local-email' })
    expect(state.links).toHaveLength(0)
  })

  it('tells createUser whether the provider vouched for the address', async () => {
    const verified: FakeState = { links: [], users: [] }
    await resolveSocialSignIn('github', githubIdentity, storeWith(verified))
    expect(verified.users[0]?.verified).toBe(true)

    const unverified: FakeState = { links: [], users: [] }
    await resolveSocialSignIn('github', { ...githubIdentity, emailVerified: null }, storeWith(unverified))
    expect(unverified.users[0]?.verified).toBe(false)
  })

  it('threads the caller\'s transaction through every store call', async () => {
    const tx = { id: 'tx-1' }
    const seen: unknown[] = []
    await resolveSocialSignIn('github', githubIdentity, storeWith({ links: [], users: [{ id: 3, email: 'ada@example.com' }] }, seen), { tx })

    expect(seen.length).toBeGreaterThanOrEqual(4)
    expect(seen.every(value => value === tx)).toBe(true)
  })

  it('creates a user when no account matches, then links it', async () => {
    const state: FakeState = { links: [], users: [] }

    const result = await resolveSocialSignIn('github', githubIdentity, storeWith(state))

    expect(result.createdUser).toBe(true)
    expect(result.linked).toBe(true)
    expect(state.users).toHaveLength(1)
    expect(state.links[0]?.userId).toBe(result.userId)
  })

  it('creates even from an unverified email when no account exists to take over', async () => {
    // Unverified only matters when it could LINK to someone else's account.
    const state: FakeState = { links: [], users: [] }

    const result = await resolveSocialSignIn('github', { ...githubIdentity, emailVerified: false }, storeWith(state))

    expect(result.createdUser).toBe(true)
  })

  it('refuses when the provider shares no email and no link exists', async () => {
    const attempt = resolveSocialSignIn('github', { ...githubIdentity, email: null }, storeWith({ links: [], users: [] }))

    await expect(attempt).rejects.toMatchObject({ reason: 'no-email-to-create-with' })
  })

  it('normalizes the provider email before matching', async () => {
    const state: FakeState = { links: [], users: [{ id: 3, email: 'ada@example.com' }] }

    const result = await resolveSocialSignIn(
      'github',
      { ...githubIdentity, email: '  Ada@Example.com ' },
      storeWith(state),
    )

    expect(result.userId).toBe(3)
  })

  it('requires a provider and a provider user id', async () => {
    const store = storeWith({ links: [], users: [] })

    await expect(resolveSocialSignIn('', githubIdentity, store)).rejects.toThrow(TypeError)
    await expect(resolveSocialSignIn('github', { ...githubIdentity, id: '' }, store)).rejects.toThrow(TypeError)
  })
})

it('links verified providers to legacy mixed-case accounts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'stacks-social-linking-'))
  try {
    const config = join(directory, 'bunfig.toml')
    const database = join(directory, 'auth.sqlite')
    await writeFile(config, 'preload = []\n')
    const child = Bun.spawn([
      process.execPath,
      `--config=${config}`,
      '--no-env-file',
      `${import.meta.dir}/fixtures/social-linking-legacy-email.ts`,
    ], {
      env: {
        ...process.env,
        APP_ENV: 'test',
        DB_CONNECTION: 'sqlite',
        DB_DATABASE_PATH: database,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const watchdog = setTimeout(() => child.kill(), 20_000)
    try {
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect(code, `${stdout}\n${stderr}`).toBe(0)
      expect(stdout).toContain('social legacy email linking OK')
    }
    finally {
      clearTimeout(watchdog)
      child.kill()
    }
  }
  finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 25_000)
