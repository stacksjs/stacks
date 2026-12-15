import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertNoUndecryptedEnvValues,
  isExcludedBuildEnvPath,
  isPrivateKeyFilePath,
  scanDirectoryForLeakedCredentials,
  scanTextForLeakedCredentials,
  undecryptedEnvKeys,
} from '../src/credential-scan'
import { encryptValue, generateKeypair } from '../src/crypto'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

describe('credential-scan (#2959)', () => {
  it('identifies private key files and build-excluded local env files', () => {
    for (const file of ['.env.keys', 'nested/.env.keys.production', 'AuthKey_ABC123.p8', 'cert.p12', 'release.keystore', 'keys/id_ed25519']) {
      expect(isPrivateKeyFilePath(file)).toBe(true)
      expect(isExcludedBuildEnvPath(file)).toBe(true)
    }

    expect(isPrivateKeyFilePath('.env')).toBe(false)
    expect(isExcludedBuildEnvPath('.env')).toBe(true)
    expect(isExcludedBuildEnvPath('.env.local')).toBe(true)
    expect(isExcludedBuildEnvPath('.env.production.local')).toBe(true)
    expect(isExcludedBuildEnvPath('.env.production')).toBe(false)
    expect(isExcludedBuildEnvPath('index.html')).toBe(false)
  })

  it('detects undecrypted env values without leaking ciphertext', () => {
    const keys = generateKeypair()
    const ciphertext = encryptValue('super-secret-p8', keys.publicKey)
    const env = {
      APP_STORE_CONNECT_API_KEY: ciphertext,
      APP_STORE_CONNECT_API_KEY_ID: 'ABC123DEFG',
      DESKTOP_UPDATE_PRIVATE_KEY: 'enc:abc123',
    }

    expect(undecryptedEnvKeys(env)).toEqual(['APP_STORE_CONNECT_API_KEY', 'DESKTOP_UPDATE_PRIVATE_KEY'])

    let thrown = ''
    try {
      assertNoUndecryptedEnvValues(env, ['APP_STORE_CONNECT_API_KEY', 'APP_STORE_CONNECT_API_KEY_ID'], {
        context: 'App Store Connect',
        envName: 'production',
      })
    }
    catch (error) {
      thrown = error instanceof Error ? error.message : String(error)
    }
    expect(thrown).toContain('App Store Connect: APP_STORE_CONNECT_API_KEY is still encrypted')
    expect(thrown).toContain('DOTENV_PRIVATE_KEY_PRODUCTION')
    expect(thrown).not.toContain(ciphertext)
    expect(thrown).not.toContain('super-secret-p8')
  })

  it('scans text for PEM keys, private keys, and plaintext fixtures without returning secret values', () => {
    const keys = generateKeypair()
    const fixtureSecret = 'settlers-prod-fixture-secret-9981'
    const pem = '-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMGByqGSM49AgEGCCqGSM49\n-----END PRIVATE KEY-----'

    const redacted = [
      'DOTENV_PRIVATE_KEY_PRODUCTION=[REDACTED]',
      'APP_STORE_CONNECT_API_KEY=[REDACTED]',
      'Build finished cleanly.',
    ].join('\n')
    expect(scanTextForLeakedCredentials(redacted, { source: 'build.log', fixtureSecrets: [fixtureSecret, pem] })).toEqual([])

    const leaky = [
      `DOTENV_PRIVATE_KEY_PRODUCTION="${keys.privateKey}"`,
      `DESKTOP_UPDATE_PRIVATE_KEY=ed25519-private:AbCdEfGhIjKlMnOpQrStUv`,
      `fixture leaked: ${fixtureSecret}`,
      pem,
    ].join('\n')

    const findings = scanTextForLeakedCredentials(leaky, { source: 'leaky.log', fixtureSecrets: [fixtureSecret, pem] })
    const kinds = findings.map(f => f.kind)
    expect(kinds).toContain('dotenv-private-key')
    expect(kinds).toContain('x25519-private-key')
    expect(kinds).toContain('update-private-key')
    expect(kinds).toContain('plaintext-fixture')
    expect(kinds).toContain('pem-private-key')

    const serialized = JSON.stringify(findings)
    expect(serialized).not.toContain(keys.privateKey)
    expect(serialized).not.toContain(fixtureSecret)
    expect(serialized).not.toContain('MIGTAgEAMBMGByqGSM49')
  })

  it('scans build directories for forbidden key files and plaintext fixtures while ignoring symlinks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-artifact-scan-'))
    dirs.push(dir)
    const cleanDir = join(dir, 'clean')
    mkdirSync(cleanDir, { recursive: true })
    writeFileSync(join(cleanDir, 'app.js'), 'console.log("ok")\n')
    expect(scanDirectoryForLeakedCredentials(cleanDir, { fixtureSecrets: ['super-secret-fixture'] })).toEqual([])

    const dirtyDir = join(dir, 'dirty')
    mkdirSync(join(dirtyDir, 'nested'), { recursive: true })
    writeFileSync(join(dirtyDir, '.env.keys'), 'DOTENV_PRIVATE_KEY_PRODUCTION="x25519-private:abcdefghijklmnop"\n')
    writeFileSync(join(dirtyDir, 'nested', 'receipt.json'), '{"leaked":"super-secret-fixture"}\n')
    symlinkSync(cleanDir, join(dirtyDir, 'loop-link'))

    const findings = scanDirectoryForLeakedCredentials(dirtyDir, { fixtureSecrets: ['super-secret-fixture'] })
    expect(findings.some(f => f.source === '.env.keys' && f.kind === 'private-key-file')).toBe(true)
    expect(findings.some(f => f.source === '.env.keys' && f.kind === 'dotenv-private-key')).toBe(true)
    expect(findings.some(f => f.source === 'nested/receipt.json' && f.kind === 'plaintext-fixture')).toBe(true)
    expect(JSON.stringify(findings)).not.toContain('super-secret-fixture')
  })
})
