import { afterAll, describe, expect, it, mock } from 'bun:test'

// Captured and restored for the reason PasskeyDestroyAction.test.ts gives.
const realPasskeyConfig = { ...await import('./passkey-config') }
const realAuth = { ...await import('@stacksjs/auth') }
const realOrm = { ...await import('@stacksjs/orm') }
afterAll(() => {
  mock.module('./passkey-config', () => realPasskeyConfig)
  mock.module('@stacksjs/auth', () => realAuth)
  mock.module('@stacksjs/orm', () => realOrm)
})

class PasskeyError extends Error {}
const renamed: Array<[number, string, unknown]> = []
const logged: string[] = []

mock.module('./passkey-config', () => ({
  passkeyParty: () => ({ origin: 'https://app.example', name: 'App' }),
  passkeyJSON: (value: unknown) => Response.json(value),
}))
mock.module('@stacksjs/orm', () => ({ ...realOrm, logActivity: async (entry: { type: string }) => { logged.push(entry.type) } }))
mock.module('@stacksjs/auth', () => ({
  PasskeyError,
  renamePasskey: async (user: number, id: string, name: unknown) => {
    if (typeof name === 'string' && name.length > 100) throw new PasskeyError('A passkey name can be at most 100 characters.')
    if (id !== 'credential-1') return false
    renamed.push([user, id, name])
    return true
  },
}))

const action = (await import('./PasskeyUpdateAction')).default as unknown as { handle: (request: unknown) => Promise<Response> }
const request = (id: string, name?: unknown) => ({
  user: async () => ({ id: 7 }),
  getParam: () => id,
  get: (key: string) => key === 'name' ? name : undefined,
})

describe('renaming a passkey', () => {
  it('renames the signed-in person\'s passkey and files it', async () => {
    expect((await action.handle(request('credential-1', 'Work laptop'))).status).toBe(200)
    expect(renamed.at(-1)).toEqual([7, 'credential-1', 'Work laptop'])
    expect(logged).toContain('account.passkey_renamed')
  })

  it('answers 404 for a passkey that is not theirs', async () => {
    expect((await action.handle(request('someone-elses', 'Mine now'))).status).toBe(404)
  })

  it('refuses a name that is too long as a field error', async () => {
    const response = await action.handle(request('credential-1', 'x'.repeat(101)))
    expect(response.status).toBe(422)
    expect(await response.json()).toEqual({ error: 'A passkey name can be at most 100 characters.' })
  })

  it('refuses a malformed id', async () => {
    expect((await action.handle(request('../../etc', 'x'))).status).toBe(422)
  })
})
