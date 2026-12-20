/**
 * The first value set in an env file that does not exist yet.
 *
 * A project that deploys already has its production keypair: in `.env.keys`,
 * with the private half saved as the deploy secret. `env:set --file
 * .env.production` on a file that was not there found no key declared in it,
 * generated a second pair, and appended that to `.env.keys` under the same
 * two names. The new file was encrypted with a key the deploy did not have.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { decryptValue, generateKeypair } from '../src/crypto'
import { existingEnvKeypair, setEnv } from '../src/cli'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'stacks-env-reuse-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  delete process.env.DOTENV_PRIVATE_KEY_PRODUCTION
  delete process.env.DOTENV_PUBLIC_KEY_PRODUCTION
})

function valueOf(path: string, key: string): string {
  return readFileSync(path, 'utf8').match(new RegExp(`^${key}="([^"]+)"$`, 'm'))?.[1] ?? ''
}

describe('env:set on a new file, in a project that already has the keypair', () => {
  test('uses the pair in .env.keys and leaves .env.keys alone', () => {
    const pair = generateKeypair()
    const keys = `DOTENV_PRIVATE_KEY="${generateKeypair().privateKey}"\n\nDOTENV_PUBLIC_KEY_PRODUCTION="${pair.publicKey}"\nDOTENV_PRIVATE_KEY_PRODUCTION="${pair.privateKey}"\n`
    writeFileSync(join(dir, '.env.keys'), keys, { mode: 0o600 })
    const file = join(dir, '.env.production')
    expect(existsSync(file)).toBe(false)

    expect(setEnv('APP_KEY', 'base64:secret', { file: '.env.production', cwd: dir }).success).toBe(true)
    expect(setEnv('APP_URL', 'https://example.com', { file: '.env.production', cwd: dir }).success).toBe(true)

    // One generation of keys, the one that was already there.
    expect(readFileSync(join(dir, '.env.keys'), 'utf8')).toBe(keys)
    const content = readFileSync(file, 'utf8')
    expect(content.match(/^DOTENV_PUBLIC_KEY/gm)).toHaveLength(1)
    expect(content.split('\n')[0]).toBe(`DOTENV_PUBLIC_KEY_PRODUCTION="${pair.publicKey}"`)
    // What a deploy holding that private key will read.
    expect(decryptValue(valueOf(file, 'APP_KEY'), pair.privateKey)).toBe('base64:secret')
    expect(decryptValue(valueOf(file, 'APP_URL'), pair.privateKey)).toBe('https://example.com')
  })

  test('uses a pair that arrives in the environment, as on a CI runner', () => {
    const pair = generateKeypair()
    process.env.DOTENV_PUBLIC_KEY_PRODUCTION = pair.publicKey
    process.env.DOTENV_PRIVATE_KEY_PRODUCTION = pair.privateKey

    expect(setEnv('APP_KEY', 'base64:secret', { file: '.env.production', cwd: dir }).success).toBe(true)
    expect(existsSync(join(dir, '.env.keys'))).toBe(false)
    expect(decryptValue(valueOf(join(dir, '.env.production'), 'APP_KEY'), pair.privateKey)).toBe('base64:secret')
  })

  test('does not take over a public key whose private half is someone else\'s', () => {
    const stranger = generateKeypair()
    const mine = generateKeypair()
    writeFileSync(join(dir, '.env.keys'), `DOTENV_PUBLIC_KEY_PRODUCTION="${stranger.publicKey}"\nDOTENV_PRIVATE_KEY_PRODUCTION="${mine.privateKey}"\n`, { mode: 0o600 })
    expect(existingEnvKeypair(join(dir, '.env.keys'), '.env.production')).toBeUndefined()
  })

  test('still makes a pair for a project that has none', () => {
    expect(setEnv('APP_KEY', 'base64:secret', { file: '.env.production', cwd: dir }).success).toBe(true)
    const keys = readFileSync(join(dir, '.env.keys'), 'utf8')
    const privateKey = keys.match(/DOTENV_PRIVATE_KEY_PRODUCTION="([^"]+)"/)![1]!
    expect(keys.match(/DOTENV_PRIVATE_KEY_PRODUCTION=/g)).toHaveLength(1)
    expect(decryptValue(valueOf(join(dir, '.env.production'), 'APP_KEY'), privateKey)).toBe('base64:secret')
  })
})
