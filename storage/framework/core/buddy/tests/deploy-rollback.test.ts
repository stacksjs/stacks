import { afterAll, afterEach, describe, expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encryptValue, generateKeypair } from '@stacksjs/env'
import { runDeployRollback } from '../src/commands/deploy'

const directories: string[] = []
function project(): string {
  const directory = mkdtempSync(join(tmpdir(), 'stacks-rollback-'))
  directories.push(directory)
  return directory
}
afterAll(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

// A project with no environment file, so these never read this checkout's own.
const bare = project()

describe('deploy rollback', () => {
  it('delegates rollback previews to the native ts-cloud command', async () => {
    let invoked: string[] = []
    const exitCode = await runDeployRollback('dashboard', {
      env: 'staging',
      to: 'release-42',
      dryRun: true,
      verbose: true,
    }, async (command) => {
      invoked = command
      return 0
    }, '0.16.34', bare)

    expect(exitCode).toBe(0)
    expect(invoked[0]).toBe(process.execPath)
    expect(invoked[1]).toEndWith('/@stacksjs/ts-cloud/dist/bin/cli.js')
    expect(invoked.slice(2)).toEqual([
      'deploy:rollback',
      'dashboard',
      '--env',
      'staging',
      '--to',
      'release-42',
      '--dry-run',
      '--verbose',
    ])
  })

  it('defaults to production and preserves the native previous-release behavior', async () => {
    let invoked: string[] = []
    await runDeployRollback(undefined, {}, async (command) => {
      invoked = command
      return 0
    }, undefined, bare)

    expect(invoked.slice(2)).toEqual(['deploy:rollback', '--env', 'production'])
  })

  it('forwards --all and --only-if-live, for a failed deploy undoing itself', async () => {
    let invoked: string[] = []
    await runDeployRollback(undefined, { all: true, onlyIfLive: 'abc1234def' }, async (command) => {
      invoked = command
      return 0
    }, '0.16.34', bare)

    expect(invoked.slice(2)).toEqual(['deploy:rollback', '--env', 'production', '--all', '--only-if-live', 'abc1234def'])
  })

  it('refuses a dry run that an older ts-cloud would carry out as a real rollback', async () => {
    let ran = false
    const exitCode = await runDeployRollback('main', { dryRun: true }, async () => {
      ran = true
      return 0
    }, '0.16.31', bare)

    expect(ran).toBe(false)
    expect(exitCode).not.toBe(0)
  })

  it('refuses when the installed ts-cloud version cannot be read', async () => {
    let ran = false
    await runDeployRollback(undefined, { all: true }, async () => {
      ran = true
      return 0
    }, null, bare)
    expect(ran).toBe(false)
  })

  it('still runs a plain rollback on any ts-cloud', async () => {
    let ran = false
    await runDeployRollback('main', {}, async () => {
      ran = true
      return 0
    }, '0.16.11', bare)
    expect(ran).toBe(true)
  })
})

describe('deploy rollback environment', () => {
  const touched = ['DOTENV_PRIVATE_KEY_PRODUCTION', 'DOTENV_PRIVATE_KEY_STAGING', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'HCLOUD_TOKEN', 'DEPLOY_SSH_KEY', 'TS_CLOUD_SSH_KEY', 'HCLOUD_SSH_KEY', 'APP_NAME']
  const before = Object.fromEntries(touched.map(key => [key, process.env[key]]))
  afterEach(() => {
    for (const key of touched) {
      if (before[key] === undefined) delete process.env[key]
      else process.env[key] = before[key]
    }
  })

  /** An environment file encrypted to a key that only the "CI secret" holds. */
  function encryptedEnv(root: string, environment: string, values: Record<string, string>): void {
    const keys = generateKeypair()
    const suffix = environment.toUpperCase()
    const lines = [`DOTENV_PUBLIC_KEY_${suffix}="${keys.publicKey}"`]
    for (const [key, value] of Object.entries(values))
      lines.push(`${key}="${encryptValue(value, keys.publicKey)}"`)
    writeFileSync(join(root, `.env.${environment}`), `${lines.join('\n')}\n`)
    process.env[`DOTENV_PRIVATE_KEY_${suffix}`] = keys.privateKey
  }

  it('hands ts-cloud the provider keys decrypted from the environment file', async () => {
    const root = project()
    for (const key of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'DEPLOY_SSH_KEY']) delete process.env[key]
    encryptedEnv(root, 'production', { AWS_ACCESS_KEY_ID: 'AKIAFIXTUREFIXTURE00', AWS_SECRET_ACCESS_KEY: 'fixture-secret-access-key' })

    let spawned: Record<string, string | undefined> = {}
    const exitCode = await runDeployRollback(undefined, { all: true, onlyIfLive: 'abc1234def' }, async (_command, env) => {
      spawned = env
      return 0
    }, '0.16.34', root)

    expect(exitCode).toBe(0)
    expect(spawned.AWS_ACCESS_KEY_ID).toBe('AKIAFIXTUREFIXTURE00')
    expect(spawned.AWS_SECRET_ACCESS_KEY).toBe('fixture-secret-access-key')
    // No deploy key, no identity: ssh's own key selection stays in charge.
    expect(spawned.HCLOUD_SSH_KEY).toBe(before.HCLOUD_SSH_KEY)
  })

  it('reads the file of the environment being rolled back, not production\'s', async () => {
    const root = project()
    delete process.env.HCLOUD_TOKEN
    encryptedEnv(root, 'production', { HCLOUD_TOKEN: 'production-token' })
    encryptedEnv(root, 'staging', { HCLOUD_TOKEN: 'staging-token' })

    let spawned: Record<string, string | undefined> = {}
    await runDeployRollback(undefined, { env: 'staging' }, async (_command, env) => {
      spawned = env
      return 0
    }, '0.16.34', root)

    expect(spawned.HCLOUD_TOKEN).toBe('staging-token')
  })

  it('stages the encrypted deploy key as an identity for the ssh and Hetzner drivers, and removes it', async () => {
    const root = project()
    const keyFile = join(root, 'key')
    execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', keyFile], { stdio: 'ignore' })
    const privateKey = readFileSync(keyFile, 'utf8')
    for (const key of ['HCLOUD_TOKEN', 'DEPLOY_SSH_KEY', 'TS_CLOUD_SSH_KEY', 'HCLOUD_SSH_KEY']) delete process.env[key]
    encryptedEnv(root, 'production', { HCLOUD_TOKEN: 'fixture-hcloud-token', DEPLOY_SSH_KEY: privateKey })

    let identity = ''
    await runDeployRollback('main', {}, async (_command, env) => {
      expect(env.HCLOUD_TOKEN).toBe('fixture-hcloud-token')
      identity = env.TS_CLOUD_SSH_KEY ?? ''
      expect(env.HCLOUD_SSH_KEY).toBe(identity)
      expect(readFileSync(identity, 'utf8')).toBe(privateKey)
      expect(existsSync(`${identity}.pub`)).toBe(true)
      return 0
    }, '0.16.34', root)

    expect(identity).not.toBe('')
    expect(existsSync(identity)).toBe(false)
    expect(process.env.TS_CLOUD_SSH_KEY).toBeUndefined()
  })
})
