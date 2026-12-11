import { afterEach, describe, expect, it } from 'bun:test'
import process from 'node:process'
import { withAwsCredentials } from '../src/commands/deploy'

const NAMES = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_PROFILE'] as const
const before = Object.fromEntries(NAMES.map(name => [name, process.env[name]]))

afterEach(() => {
  for (const name of NAMES) {
    if (before[name] === undefined) delete process.env[name]
    else process.env[name] = before[name]
  }
})

describe('withAwsCredentials', () => {
  it('runs with the deploy key as the ambient AWS credentials and puts the app key back', async () => {
    process.env.AWS_ACCESS_KEY_ID = 'app-key'
    process.env.AWS_SECRET_ACCESS_KEY = 'app-secret'
    process.env.AWS_SESSION_TOKEN = 'app-session'
    process.env.AWS_PROFILE = 'someone'
    const seen = await withAwsCredentials({ accessKeyId: 'deploy-key', secretAccessKey: 'deploy-secret' }, async () => ({
      id: process.env.AWS_ACCESS_KEY_ID,
      secret: process.env.AWS_SECRET_ACCESS_KEY,
      session: process.env.AWS_SESSION_TOKEN,
      profile: process.env.AWS_PROFILE,
    }))
    expect(seen).toEqual({ id: 'deploy-key', secret: 'deploy-secret', session: undefined, profile: undefined })
    expect(process.env.AWS_ACCESS_KEY_ID).toBe('app-key')
    expect(process.env.AWS_SESSION_TOKEN).toBe('app-session')
    expect(process.env.AWS_PROFILE).toBe('someone')
  })

  it('restores the environment when the work fails, including keys that were unset', async () => {
    delete process.env.AWS_ACCESS_KEY_ID
    await expect(withAwsCredentials({ accessKeyId: 'k', secretAccessKey: 's' }, async () => { throw new Error('boom') })).rejects.toThrow('boom')
    expect(process.env.AWS_ACCESS_KEY_ID).toBeUndefined()
  })
})
