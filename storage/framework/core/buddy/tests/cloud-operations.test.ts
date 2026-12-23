import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { err, ok } from '@stacksjs/error-handling'
import { cdnPurgeRequest, confirmDeletion, runCleanupSteps, useAwsCredentials } from '../src/cloud-operations'

const silent = { info: () => {}, warn: () => {} }

describe('confirmDeletion', () => {
  const guard = (over: object) => ({ command: 'cloud:cleanup', environment: 'production', what: 'everything', interactive: true, ask: async () => '', warn: () => {}, ...over })

  it('needs --yes or the name of the environment', async () => {
    expect(await confirmDeletion(guard({ yes: true, interactive: false }))).toBe('confirmed')
    expect(await confirmDeletion(guard({ ask: async () => ' production ' }))).toBe('confirmed')
    expect(await confirmDeletion(guard({ ask: async () => 'y' }))).toBe('declined')
    expect(await confirmDeletion(guard({}))).toBe('declined')
  })

  it('refuses where nobody can answer, without asking', async () => {
    let asked = false
    expect(await confirmDeletion(guard({ interactive: false, ask: async () => { asked = true; return 'production' } }))).toBe('refused')
    expect(asked).toBe(false)
  })
})

describe('runCleanupSteps', () => {
  it('goes on past a failure and reports every one', async () => {
    const ran: string[] = []
    const failures = await runCleanupSteps([
      { label: 'buckets', fn: async () => { ran.push('buckets'); return err('AccessDenied') } },
      { label: 'functions', fn: async () => { ran.push('functions'); return err('No stacks functions found') }, ignoreErrors: ['No stacks functions found'] },
      { label: 'logs', fn: async () => { ran.push('logs'); throw new Error('timeout') } },
      { label: 'users', fn: async () => { ran.push('users'); return ok('gone') } },
    ], silent)
    expect(ran).toEqual(['buckets', 'functions', 'logs', 'users'])
    expect(failures).toEqual([{ label: 'buckets', error: 'AccessDenied' }, { label: 'logs', error: 'timeout' }])
  })

  it('is empty only when everything went', async () => {
    expect(await runCleanupSteps([{ label: 'users', fn: async () => ok('gone') }], silent)).toEqual([])
  })
})

describe('useAwsCredentials', () => {
  let cwd: string
  beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), 'aws-credentials-')) })
  afterEach(() => rmSync(cwd, { recursive: true, force: true }))
  const file = (name: string, body: string) => writeFileSync(join(cwd, name), body)

  it('reads the files the app reads, the most specific last', async () => {
    file('.env', 'AWS_ACCESS_KEY_ID=base\nAWS_SECRET_ACCESS_KEY="base secret" # note\nAWS_REGION=eu-west-1\n')
    file('.env.staging', 'export AWS_ACCESS_KEY_ID=staging\n')
    const env: Record<string, string | undefined> = { AWS_PROFILE: 'mine', AWS_SESSION_TOKEN: 'stale' }
    expect(await useAwsCredentials('staging', { cwd, env })).toBe('files')
    expect(env).toEqual({ AWS_ACCESS_KEY_ID: 'staging', AWS_SECRET_ACCESS_KEY: 'base secret', AWS_REGION: 'eu-west-1' })
  })

  it('keeps the profile when there is no pair to replace it', async () => {
    file('.env', 'AWS_ACCESS_KEY_ID=half\n')
    const env = { AWS_PROFILE: 'mine' }
    expect(await useAwsCredentials('production', { cwd, env })).toBe('profile')
    expect(env).toEqual({ AWS_PROFILE: 'mine' })
  })

  it('never signs with ciphertext', async () => {
    file('.env.production', 'AWS_ACCESS_KEY_ID="encrypted:abc"\nAWS_SECRET_ACCESS_KEY="encrypted:def"\n')
    const preloaded = { AWS_ACCESS_KEY_ID: 'encrypted:abc', AWS_SECRET_ACCESS_KEY: 'encrypted:def' }
    await expect(useAwsCredentials('production', { cwd, env: { ...preloaded } })).rejects.toThrow('DOTENV_PRIVATE_KEY_PRODUCTION')
    const env: Record<string, string | undefined> = { ...preloaded, AWS_PROFILE: 'mine' }
    expect(await useAwsCredentials('production', { cwd, env })).toBe('profile')
    expect(env).toEqual({ AWS_PROFILE: 'mine' })
  })

  it('leaves exported credentials alone', async () => {
    file('.env.production', 'AWS_ACCESS_KEY_ID=file\nAWS_SECRET_ACCESS_KEY=file\n')
    const env = { AWS_ACCESS_KEY_ID: 'shell', AWS_SECRET_ACCESS_KEY: 'shell', AWS_SESSION_TOKEN: 'token' }
    expect(await useAwsCredentials('production', { cwd, env })).toBe('environment')
    expect(env.AWS_SESSION_TOKEN).toBe('token')
  })
})

describe('cdnPurgeRequest', () => {
  it('purges everything only when no path was given', () => {
    expect(cdnPurgeRequest(false, 'cloudfront')).toEqual({ everything: true })
    expect(cdnPurgeRequest(undefined, 'cloudflare')).toEqual({ everything: true })
    expect(() => cdnPurgeRequest(true, 'cloudfront')).toThrow('at least one path')
    expect(() => cdnPurgeRequest(' , ', 'cloudfront')).toThrow('at least one path')
  })

  it('gives CloudFront each path on its own', () => {
    expect(cdnPurgeRequest('/a,/b /c/*', 'cloudfront')).toEqual({ urls: ['/a', '/b'], prefixes: ['/c/*'] })
    expect(() => cdnPurgeRequest('/a/*/b', 'cloudfront')).toThrow('end of a path')
  })

  it('gives Cloudflare full URLs, and refuses what it cannot do', () => {
    expect(cdnPurgeRequest('/a,https://x.test/b', 'cloudflare', 'shop.test')).toEqual({ urls: ['https://shop.test/a', 'https://x.test/b'] })
    expect(() => cdnPurgeRequest('/a', 'cloudflare')).toThrow('APP_URL')
    expect(() => cdnPurgeRequest('/blog/*', 'cloudflare', 'shop.test')).toThrow('exact paths only')
  })
})
