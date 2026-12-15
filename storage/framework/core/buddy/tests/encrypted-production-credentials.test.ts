/**
 * End-to-end encrypted production credential lifecycle tests (stacksjs/stacks#2959).
 *
 * Exercises the maintained public interfaces across `@stacksjs/env`,
 * `@stacksjs/logging`, `@stacksjs/desktop-build`, `@stacksjs/actions`, and
 * `@stacksjs/buddy`:
 *   1. Encrypt committed production release & store values via `encryptEnv`.
 *   2. Reject tracked `.env.keys` and committed `DOTENV_PRIVATE_KEY*` in `buddy env:check`.
 *   3. Load encrypted `.env.production` in a simulated protected CI process with
 *      only `DOTENV_PRIVATE_KEY_PRODUCTION` (no `.env.keys` on disk).
 *   4. Verify App Store Connect, `desktop:apple`, notarization, and desktop
 *      update signing resolve decrypted credentials and fail loudly on missing,
 *      wrong, or invalid key material without leaking secrets.
 *   5. Verify key rotation (`rotateKeypair`), repeated execution, and old-key invalidation.
 *   6. Verify log redaction (`scrubRecord` / `scrubValue`) and zero plaintext leaks.
 *   7. Verify macOS bundle assembly excludes private key material from built artifacts.
 *   8. Verify temporary `.p8` key disposal on process exit and `SIGTERM` interruption.
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { releaseSigningKey } from '../../actions/src/build/desktop-release-shared'
import {
  assembleMacosApp,
  generateUpdateKeypair,
  resolveDmgPackaging,
  resolveMacosDesktop,
  signDesktopReleaseIndex,
  verifyDesktopReleaseIndex,
} from '../../desktop/src'
import {
  encryptEnv,
  generateKeypair,
  parse,
  rotateKeypair,
  scanDirectoryForLeakedCredentials,
  scanTextForLeakedCredentials,
} from '../../env/src'
import { scrubRecord, scrubValue } from '../../logging/src'
import { appStoreConnectCredentials, appStoreConnectToken } from '../src/app-store-connect'
import { withApiKeyFile } from '../src/commands/desktop-apple'

const CHECKOUT = resolve(import.meta.dir, '../../../../..')
const TSCONFIG = join(CHECKOUT, 'storage/framework/tsconfig.framework.json')
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeFixtureCredentials() {
  const ascPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const ascPem = ascPair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString().trim()
  const ascPublicSpki = ascPair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const updatePair = generateUpdateKeypair('release-2026')
  return {
    appKey: 'base64:U2V0dGxlcnNQcm9kQXBwS2V5Rml4dHVyZTEyMzQ1Njc4OTA=',
    ascKeyId: 'S3PROD97KEY',
    ascIssuerId: '11111111-2222-3333-4444-555555555555',
    ascPem,
    ascPublicSpki,
    updateKeyId: updatePair.keyId,
    updatePublicKey: updatePair.publicKey,
    updatePrivateKey: updatePair.privateKey,
    appleCertBase64: 'MIIFixturesAppleCertSecretMaterialBase64Payload==',
    appleCertPassword: 'apple-p12-export-fixture-password-2959',
    androidKeystoreBase64: 'MIIFixturesAndroidKeystoreSecretPayload==',
    googlePlayServiceAccount: '{"type":"service_account","private_key_id":"fixture-gp-2959"}',
  }
}

function writeBuddyEnvRunner(cwd: string): string {
  const runner = join(cwd, 'buddy-env-runner.ts')
  writeFileSync(runner, `import { cli } from ${JSON.stringify(join(CHECKOUT, 'storage/framework/core/cli/src/index.ts'))}
import { env } from ${JSON.stringify(join(CHECKOUT, 'storage/framework/core/buddy/src/commands/env.ts'))}
const buddy = cli('buddy')
buddy.option('--env [environment]', 'Environment')
env(buddy)
await buddy.parse()
`)
  return runner
}

afterEach(() => {
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

describe('encrypted production credential handling (#2959)', () => {
  it('encrypts production release credentials, rejects tracked private keys, loads in protected CI, and rotates cleanly', async () => {
    const repoDir = makeTempDir('stacks-prod-creds-repo-')
    const fixture = makeFixtureCredentials()
    const fixtureSecrets = [
      fixture.appKey,
      fixture.ascPem,
      fixture.updatePrivateKey,
      fixture.appleCertBase64,
      fixture.appleCertPassword,
      fixture.androidKeystoreBase64,
      fixture.googlePlayServiceAccount,
    ]

    writeFileSync(join(repoDir, '.gitignore'), '.env\n.env.keys\n*.p8\n*.p12\n*.keystore\n')
    writeFileSync(join(repoDir, '.env.production'), [
      `APP_KEY="${fixture.appKey}"`,
      `APP_STORE_CONNECT_API_KEY_ID="${fixture.ascKeyId}"`,
      `APP_STORE_CONNECT_API_ISSUER_ID="${fixture.ascIssuerId}"`,
      `APP_STORE_CONNECT_API_KEY="${fixture.ascPem.replace(/\n/g, '\\n')}"`,
      `DESKTOP_UPDATE_PRIVATE_KEY="${fixture.updatePrivateKey}"`,
      `APPLE_APP_CERTIFICATE_BASE64="${fixture.appleCertBase64}"`,
      `APPLE_CERTIFICATE_PASSWORD="${fixture.appleCertPassword}"`,
      `ANDROID_KEYSTORE_BASE64="${fixture.androidKeystoreBase64}"`,
      `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON='${fixture.googlePlayServiceAccount}'`,
      '',
    ].join('\n'))

    // 1. Encrypt committed production values via buddy env encryption.
    const encrypted = encryptEnv({ cwd: repoDir, file: '.env.production' })
    expect(encrypted.success).toBe(true)
    expect(existsSync(join(repoDir, '.env.keys'))).toBe(true)
    expect(statSync(join(repoDir, '.env.keys')).mode & 0o777).toBe(0o600)

    const encryptedFileContent = readFileSync(join(repoDir, '.env.production'), 'utf8')
    expect(encryptedFileContent).toContain('DOTENV_PUBLIC_KEY_PRODUCTION=')
    expect(encryptedFileContent).toContain('encrypted:v2:')
    expect(scanTextForLeakedCredentials(encryptedFileContent, { source: '.env.production', fixtureSecrets })).toEqual([])

    const originalKeys = parse(readFileSync(join(repoDir, '.env.keys'), 'utf8')).parsed
    const originalPrivateKey = originalKeys.DOTENV_PRIVATE_KEY_PRODUCTION!
    expect(originalPrivateKey.startsWith('x25519-private:')).toBe(true)

    // Commit .env.production (never .env.keys).
    for (const args of [['init', '-q'], ['add', '.gitignore', '.env.production']]) {
      const git = Bun.spawnSync(['git', ...args], { cwd: repoDir, stdout: 'pipe', stderr: 'pipe' })
      expect(git.exitCode).toBe(0)
    }

    // 2. Verify buddy env:check passes cleanly when .env.keys stays outside Git.
    const runner = writeBuddyEnvRunner(repoDir)
    const runEnvCheck = (extraArgs: string[], extraEnv: Record<string, string> = {}) => {
      const child = Bun.spawnSync(
        [process.execPath, '--no-env-file', '--tsconfig-override', TSCONFIG, runner, 'env:check', ...extraArgs],
        {
          cwd: repoDir,
          env: { PATH: process.env.PATH, APP_ENV: 'test', NODE_ENV: 'test', ...extraEnv },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      )
      const output = `${child.stdout.toString()}\n${child.stderr.toString()}`
      expect(scanTextForLeakedCredentials(output, { source: 'env:check', fixtureSecrets: [...fixtureSecrets, originalPrivateKey] })).toEqual([])
      return { exitCode: child.exitCode, output }
    }

    const healthy = runEnvCheck(['--file', '.env.production', '--strict'], { DOTENV_PRIVATE_KEY_PRODUCTION: originalPrivateKey })
    expect(healthy.exitCode, healthy.output).toBe(0)
    expect(healthy.output).toContain('No unencrypted secrets in .env.production')

    // Tracking .env.keys in Git must fail env:check even without --strict.
    expect(Bun.spawnSync(['git', 'add', '-f', '.env.keys'], { cwd: repoDir, stdout: 'pipe', stderr: 'pipe' }).exitCode).toBe(0)
    const trackedKeysCheck = runEnvCheck(['--file', '.env.production'])
    expect(trackedKeysCheck.exitCode, trackedKeysCheck.output).not.toBe(0)
    expect(trackedKeysCheck.output).toContain('Private key files')
    expect(trackedKeysCheck.output).toContain('.env.keys')
    expect(Bun.spawnSync(['git', 'rm', '--cached', '-q', '.env.keys'], { cwd: repoDir, stdout: 'pipe', stderr: 'pipe' }).exitCode).toBe(0)

    // Committing DOTENV_PRIVATE_KEY_PRODUCTION inside .env.production must fail even without --strict.
    writeFileSync(join(repoDir, '.env.production'), `${encryptedFileContent}DOTENV_PRIVATE_KEY_PRODUCTION="${originalPrivateKey}"\n`)
    const inlinePrivateCheck = runEnvCheck(['--file', '.env.production'])
    expect(inlinePrivateCheck.exitCode, inlinePrivateCheck.output).not.toBe(0)
    expect(inlinePrivateCheck.output).toContain('Encryption metadata')
    expect(inlinePrivateCheck.output).toContain('DOTENV_PRIVATE_KEY_PRODUCTION')
    writeFileSync(join(repoDir, '.env.production'), encryptedFileContent)

    // 3. Load encrypted config in a simulated protected CI checkout (NO .env.keys on disk).
    const ciDir = makeTempDir('stacks-protected-ci-')
    writeFileSync(join(ciDir, 'package.json'), '{"name":"settlers-ci-fixture","version":"1.0.0"}\n')
    writeFileSync(join(ciDir, '.env.production'), encryptedFileContent)
    expect(existsSync(join(ciDir, '.env.keys'))).toBe(false)

    const ciProbe = join(ciDir, 'ci-probe.ts')
    writeFileSync(ciProbe, `
import { existsSync, readFileSync, statSync } from 'node:fs'
import { autoLoadEnv } from ${JSON.stringify(join(CHECKOUT, 'storage/framework/core/env/src/plugin.ts'))}
import { appStoreConnectCredentials, appStoreConnectToken } from ${JSON.stringify(join(CHECKOUT, 'storage/framework/core/buddy/src/app-store-connect.ts'))}
import { resolveAppleDesktopConfig, withApiKeyFile } from ${JSON.stringify(join(CHECKOUT, 'storage/framework/core/buddy/src/commands/desktop-apple.ts'))}
import { resolveDmgPackaging, signDesktopReleaseIndex, verifyDesktopReleaseIndex } from ${JSON.stringify(join(CHECKOUT, 'storage/framework/core/desktop/src/index.ts'))}
import { releaseSigningKey } from ${JSON.stringify(join(CHECKOUT, 'storage/framework/core/actions/src/build/desktop-release-shared.ts'))}

const loaded = autoLoadEnv({ env: 'production', cwd: process.cwd(), quiet: true })
const creds = appStoreConnectCredentials(process.env, process.cwd())
const mode = process.env.PROBE_MODE || 'valid'
if (mode === 'valid') {
  if (!creds) throw new Error('Expected decrypted App Store Connect credentials')
  const jwt = await appStoreConnectToken(creds, 1_700_000_000_000)
  const apple = withApiKeyFile({ ...resolveAppleDesktopConfig(), apiKeyPath: '' })
  const keyFileMode = statSync(apple.apiKeyPath).mode & 0o777
  const keyFilePresent = existsSync(apple.apiKeyPath)
  const keyFileHasPem = readFileSync(apple.apiKeyPath, 'utf8').includes('-----BEGIN PRIVATE KEY-----')
  const dmg = resolveDmgPackaging({ flags: { notarize: true }, env: process.env })
  const updates = { feedUrl: 'https://releases.example.test', publicKeys: { ${JSON.stringify(fixture.updateKeyId)}: ${JSON.stringify(fixture.updatePublicKey)} } }
  const signing = releaseSigningKey(updates, 'macos.updates')
  const payload = JSON.stringify({ version: '1.0.0', commit: 'fixture' })
  const sig = signDesktopReleaseIndex(payload, signing.keyId, signing.privateKey)
  verifyDesktopReleaseIndex(payload, signing.keyId, sig, updates.publicKeys)
  console.log(JSON.stringify({
    loaded: loaded.loaded,
    errors: loaded.errors,
    keyId: creds.keyId,
    issuerId: creds.issuerId,
    jwtSegments: jwt.split('.').length,
    apiKeyPath: apple.apiKeyPath,
    keyFileMode,
    keyFilePresent,
    keyFileHasPem,
    notaryHasPem: Boolean(dmg.notary && 'keyPem' in dmg.notary),
    signingKeyId: signing.keyId,
  }))
}
else {
  console.log(JSON.stringify({
    loaded: loaded.loaded,
    errors: loaded.errors.length,
    appKeyPresent: Boolean(process.env.APP_KEY),
    credsPresent: Boolean(creds),
    updateKeyPresent: Boolean(process.env.DESKTOP_UPDATE_PRIVATE_KEY),
  }))
}
`)

    const runCiProbe = (mode: 'valid' | 'missing' | 'wrong', privateKey?: string) => {
      return Bun.spawnSync([process.execPath, '--no-env-file', '--tsconfig-override', TSCONFIG, ciProbe], {
        cwd: ciDir,
        env: {
          PATH: process.env.PATH,
          HOME: ciDir,
          NODE_ENV: 'production',
          APP_ENV: 'production',
          PROBE_MODE: mode,
          ...(privateKey ? { DOTENV_PRIVATE_KEY_PRODUCTION: privateKey } : {}),
        },
        stdout: 'pipe',
        stderr: 'pipe',
      })
    }

    const ciOk = runCiProbe('valid', originalPrivateKey)
    expect(ciOk.exitCode, ciOk.stderr.toString()).toBe(0)
    const ciTranscript = `${ciOk.stdout.toString()}\n${ciOk.stderr.toString()}`
    expect(scanTextForLeakedCredentials(ciTranscript, { source: 'ci-valid', fixtureSecrets: [...fixtureSecrets, originalPrivateKey] })).toEqual([])
    const ciSummary = JSON.parse(ciOk.stdout.toString().trim()) as Record<string, unknown>
    expect(ciSummary.keyId).toBe(fixture.ascKeyId)
    expect(ciSummary.issuerId).toBe(fixture.ascIssuerId)
    expect(ciSummary.jwtSegments).toBe(3)
    expect(ciSummary.keyFileMode).toBe(0o600)
    expect(ciSummary.keyFilePresent).toBe(true)
    expect(ciSummary.keyFileHasPem).toBe(true)
    expect(ciSummary.notaryHasPem).toBe(true)
    expect(ciSummary.signingKeyId).toBe(fixture.updateKeyId)
    // Resource ownership & disposal: temp .p8 directory was removed when the child exited.
    expect(existsSync(String(ciSummary.apiKeyPath))).toBe(false)
    expect(existsSync(dirname(String(ciSummary.apiKeyPath)))).toBe(false)

    // 4. Missing-key and wrong-key failure paths in protected CI.
    const ciMissing = runCiProbe('missing')
    expect(ciMissing.exitCode).toBe(0)
    expect(JSON.parse(ciMissing.stdout.toString().trim())).toMatchObject({
      errors: 0,
      appKeyPresent: false,
      credsPresent: false,
      updateKeyPresent: false,
    })
    expect(ciMissing.stderr.toString()).toContain('DOTENV_PRIVATE_KEY_PRODUCTION not set')
    expect(scanTextForLeakedCredentials(`${ciMissing.stdout}\n${ciMissing.stderr}`, { source: 'ci-missing', fixtureSecrets })).toEqual([])

    const wrongKey = generateKeypair().privateKey
    const ciWrong = runCiProbe('wrong', wrongKey)
    expect(ciWrong.exitCode).toBe(0)
    expect(JSON.parse(ciWrong.stdout.toString().trim())).toMatchObject({
      appKeyPresent: false,
      credsPresent: false,
      updateKeyPresent: false,
    })
    expect(ciWrong.stderr.toString()).toContain('decryption failed')
    expect(scanTextForLeakedCredentials(`${ciWrong.stdout}\n${ciWrong.stderr}`, { source: 'ci-wrong', fixtureSecrets: [...fixtureSecrets, wrongKey] })).toEqual([])

    // 5. Key rotation: dry-run, rotate, repeated rotation, old key fails, new key works.
    const dryRun = rotateKeypair({ cwd: repoDir, file: '.env.production', dryRun: true })
    expect(dryRun.success).toBe(true)
    expect(readFileSync(join(repoDir, '.env.production'), 'utf8')).toBe(encryptedFileContent)

    const rotated1 = rotateKeypair({ cwd: repoDir, file: '.env.production' })
    expect(rotated1.success).toBe(true)
    const rotated2 = rotateKeypair({ cwd: repoDir, file: '.env.production' })
    expect(rotated2.success).toBe(true)
    expect(readdirSync(repoDir).filter(name => name.endsWith('.rotate'))).toEqual([])

    const rotatedContent = readFileSync(join(repoDir, '.env.production'), 'utf8')
    const rotatedKeys = parse(readFileSync(join(repoDir, '.env.keys'), 'utf8')).parsed
    const newPrivateKey = rotatedKeys.DOTENV_PRIVATE_KEY_PRODUCTION!
    expect(newPrivateKey).not.toBe(originalPrivateKey)
    expect(scanTextForLeakedCredentials(rotatedContent, { source: '.env.production.rotated', fixtureSecrets: [...fixtureSecrets, originalPrivateKey, newPrivateKey] })).toEqual([])

    // Copy rotated .env.production into CI dir: old key now fails, new key decrypts cleanly.
    writeFileSync(join(ciDir, '.env.production'), rotatedContent)
    const oldKeyAfterRotation = runCiProbe('wrong', originalPrivateKey)
    expect(JSON.parse(oldKeyAfterRotation.stdout.toString().trim())).toMatchObject({ appKeyPresent: false, credsPresent: false, updateKeyPresent: false })

    const newKeyAfterRotation = runCiProbe('valid', newPrivateKey)
    expect(newKeyAfterRotation.exitCode, newKeyAfterRotation.stderr.toString()).toBe(0)
    expect(JSON.parse(newKeyAfterRotation.stdout.toString().trim())).toMatchObject({
      keyId: fixture.ascKeyId,
      issuerId: fixture.ascIssuerId,
      signingKeyId: fixture.updateKeyId,
    })

    // Deterministic fixture receipt hash for reproducibility.
    const receiptHash = createHash('sha256').update(rotatedContent).digest('hex')
    expect(receiptHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('fails loudly when undecrypted ciphertext or invalid PEM reaches App Store Connect, desktop:apple, notary, or update signing', async () => {
    const fixture = makeFixtureCredentials()
    const keys = generateKeypair()
    const encryptedPem = `encrypted:v2:fixture-ciphertext-${keys.publicKey.slice(-8)}`
    const encryptedUpdateKey = `encrypted:v2:update-key-${keys.publicKey.slice(-8)}`
    const updates = { feedUrl: 'https://releases.example.test', publicKeys: { [fixture.updateKeyId]: fixture.updatePublicKey } }

    // App Store Connect direct API
    expect(() => appStoreConnectCredentials({
      NODE_ENV: 'production',
      APP_STORE_CONNECT_API_KEY_ID: fixture.ascKeyId,
      APP_STORE_CONNECT_API_ISSUER_ID: fixture.ascIssuerId,
      APP_STORE_CONNECT_API_KEY: encryptedPem,
    })).toThrow(/still encrypted.*DOTENV_PRIVATE_KEY_PRODUCTION/)

    expect(() => appStoreConnectCredentials({
      APP_STORE_CONNECT_API_KEY_ID: fixture.ascKeyId,
      APP_STORE_CONNECT_API_ISSUER_ID: fixture.ascIssuerId,
      APP_STORE_CONNECT_API_KEY: 'not-a-valid-pem',
    })).toThrow(/PEM text/)

    // Valid API_* spelling also works directly in appStoreConnectCredentials and signs a real ES256 JWT.
    const resolvedAsc = appStoreConnectCredentials({
      APP_STORE_CONNECT_API_KEY_ID: fixture.ascKeyId,
      APP_STORE_CONNECT_API_ISSUER_ID: fixture.ascIssuerId,
      APP_STORE_CONNECT_API_KEY: fixture.ascPem.replace(/\n/g, '\\n'),
    })
    expect(resolvedAsc).toEqual({ keyId: fixture.ascKeyId, issuerId: fixture.ascIssuerId, privateKey: fixture.ascPem })
    expect((await appStoreConnectToken(resolvedAsc!, 1_700_000_000_000)).split('.')).toHaveLength(3)

    // Notary resolver
    expect(() => resolveDmgPackaging({
      flags: { notarize: true },
      env: {
        NODE_ENV: 'production',
        APP_STORE_CONNECT_API_KEY_ID: fixture.ascKeyId,
        APP_STORE_CONNECT_API_ISSUER_ID: fixture.ascIssuerId,
        APP_STORE_CONNECT_API_KEY: encryptedPem,
      },
    })).toThrow(/still encrypted.*DOTENV_PRIVATE_KEY_PRODUCTION/)

    // Release update signing key
    expect(() => releaseSigningKey(updates, 'macos.updates', encryptedUpdateKey))
      .toThrow(/still encrypted/)
    const validSigning = releaseSigningKey(updates, 'macos.updates', fixture.updatePrivateKey)
    const sig = signDesktopReleaseIndex('release-index', validSigning.keyId, validSigning.privateKey)
    verifyDesktopReleaseIndex('release-index', validSigning.keyId, sig, updates.publicKeys)

    // desktop:apple withApiKeyFile
    const saved = process.env.APP_STORE_CONNECT_API_KEY
    process.env.APP_STORE_CONNECT_API_KEY = encryptedPem
    try {
      expect(() => withApiKeyFile({
        appName: 'Settlers',
        bundleId: 'com.stacksjs.settlers',
        teamId: 'ABCDE12345',
        version: '1.0.0',
        buildNumber: '1',
        minimumMacos: '13.0',
        category: 'public.app-category.strategy-games',
        appSigningIdentity: '',
        installerSigningIdentity: '',
        provisioningProfile: '',
        apiKeyId: fixture.ascKeyId,
        apiIssuerId: fixture.ascIssuerId,
        apiKeyPath: '',
        universal: false,
      })).toThrow(/still encrypted/)
    }
    finally {
      if (saved === undefined) delete process.env.APP_STORE_CONNECT_API_KEY
      else process.env.APP_STORE_CONNECT_API_KEY = saved
    }
  })

  it('redacts production credentials across structured log records and inline messages', () => {
    const fixture = makeFixtureCredentials()
    const envKeys = generateKeypair()
    const fixtureSecrets = [
      fixture.ascPem,
      fixture.updatePrivateKey,
      envKeys.privateKey,
      fixture.appleCertBase64,
      fixture.appleCertPassword,
      fixture.androidKeystoreBase64,
      fixture.googlePlayServiceAccount,
    ]

    const record = scrubRecord({
      timestamp: '2026-12-16T00:00:00.000Z',
      level: 'error',
      message: `Release failed with DOTENV_PRIVATE_KEY_PRODUCTION="${envKeys.privateKey}" and ${fixture.updatePrivateKey} and ${fixture.ascPem}`,
      args: [{
        APP_STORE_CONNECT_API_KEY: fixture.ascPem,
        DESKTOP_UPDATE_PRIVATE_KEY: fixture.updatePrivateKey,
        DOTENV_PRIVATE_KEY_PRODUCTION: envKeys.privateKey,
        APPLE_APP_CERTIFICATE_BASE64: fixture.appleCertBase64,
        APPLE_CERTIFICATE_PASSWORD: fixture.appleCertPassword,
        ANDROID_KEYSTORE_BASE64: fixture.androidKeystoreBase64,
        GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: fixture.googlePlayServiceAccount,
        releaseTag: 'v1.0.0',
      }],
    })

    const serialized = JSON.stringify(record)
    expect(serialized).toContain('"releaseTag":"v1.0.0"')
    expect(scanTextForLeakedCredentials(serialized, { source: 'scrubbed-log', fixtureSecrets })).toEqual([])
    expect(scrubValue(`inline=${fixture.ascPem.replace(/\n/g, '\\n')}`)).toBe('inline=[REDACTED]')
  })

  it('keeps private decryption and signing material out of assembled macOS build artifacts', () => {
    const dir = makeTempDir('stacks-bundle-artifact-')
    const fixture = makeFixtureCredentials()
    const envKeys = generateKeypair()

    const host = join(dir, 'craft-host')
    const launcher = join(dir, 'agent-launcher')
    const nativeBundle = join(dir, 'native-screen.js')
    const staticDir = join(dir, 'static')
    const dataDir = join(dir, 'resources-data')
    const outputDir = join(dir, 'dist')

    writeFileSync(host, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    writeFileSync(launcher, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    writeFileSync(nativeBundle, 'export default {}\n')
    mkdirSync(staticDir, { recursive: true })
    mkdirSync(dataDir, { recursive: true })

    // Safe public files alongside accidentally-present private key material.
    writeFileSync(join(staticDir, 'index.html'), '<html><body>Settlers</body></html>\n')
    writeFileSync(join(staticDir, '.env.keys'), `DOTENV_PRIVATE_KEY_PRODUCTION="${envKeys.privateKey}"\n`)
    writeFileSync(join(staticDir, '.env.local'), `APP_KEY="${fixture.appKey}"\n`)
    writeFileSync(join(staticDir, `AuthKey_${fixture.ascKeyId}.p8`), `${fixture.ascPem}\n`)
    writeFileSync(join(dataDir, 'manifest.json'), '{"ok":true}\n')
    writeFileSync(join(dataDir, 'signing.p12'), fixture.appleCertBase64)
    writeFileSync(join(dataDir, 'release.keystore'), fixture.androidKeystoreBase64)

    const config = resolveMacosDesktop({
      appName: 'Settlers',
      bundleId: 'com.stacksjs.settlers',
      version: '1.0.0',
      agent: { entry: 'agent.ts' },
    })

    const assembled = assembleMacosApp({
      config,
      root: dir,
      host,
      nativeBundle,
      output: outputDir,
      distribution: 'development',
      agent: {
        launcher,
        manifest: {
          staticDir,
          resources: { data: dataDir },
        },
      },
      run: () => {},
    })

    expect(existsSync(join(assembled.appPath, 'Contents', 'Resources', 'web', 'index.html'))).toBe(true)
    expect(existsSync(join(assembled.appPath, 'Contents', 'Resources', 'data', 'manifest.json'))).toBe(true)
    expect(existsSync(join(assembled.appPath, 'Contents', 'Resources', 'web', '.env.keys'))).toBe(false)
    expect(existsSync(join(assembled.appPath, 'Contents', 'Resources', 'web', '.env.local'))).toBe(false)
    expect(existsSync(join(assembled.appPath, 'Contents', 'Resources', 'web', `AuthKey_${fixture.ascKeyId}.p8`))).toBe(false)
    expect(existsSync(join(assembled.appPath, 'Contents', 'Resources', 'data', 'signing.p12'))).toBe(false)
    expect(existsSync(join(assembled.appPath, 'Contents', 'Resources', 'data', 'release.keystore'))).toBe(false)

    // Artifact directory scan must report zero leaks.
    const leaks = scanDirectoryForLeakedCredentials(assembled.appPath, {
      fixtureSecrets: [fixture.appKey, fixture.ascPem, envKeys.privateKey, fixture.appleCertBase64, fixture.androidKeystoreBase64],
    })
    expect(leaks).toEqual([])

    // Direct resource reference to a private key file must be refused outright.
    expect(() => assembleMacosApp({
      config,
      root: dir,
      host,
      nativeBundle,
      output: join(dir, 'dist-refused'),
      distribution: 'development',
      agent: {
        launcher,
        manifest: {
          resources: { keys: join(staticDir, '.env.keys') },
        },
      },
      run: () => {},
    })).toThrow(/private key or local env material/)
  })

  it('disposes temporary .p8 key files when interrupted by SIGTERM', async () => {
    const dir = makeTempDir('stacks-sigterm-cleanup-')
    const fixture = makeFixtureCredentials()
    const script = join(dir, 'hold-key.ts')
    writeFileSync(script, `
import { withApiKeyFile } from ${JSON.stringify(join(CHECKOUT, 'storage/framework/core/buddy/src/commands/desktop-apple.ts'))}
const resolved = withApiKeyFile({
  appName: 'Settlers',
  bundleId: 'com.stacksjs.settlers',
  teamId: 'ABCDE12345',
  version: '1.0.0',
  buildNumber: '1',
  minimumMacos: '13.0',
  category: 'public.app-category.strategy-games',
  appSigningIdentity: '',
  installerSigningIdentity: '',
  provisioningProfile: '',
  apiKeyId: ${JSON.stringify(fixture.ascKeyId)},
  apiIssuerId: ${JSON.stringify(fixture.ascIssuerId)},
  apiKeyPath: '',
  universal: false,
})
console.log(resolved.apiKeyPath)
setInterval(() => {}, 10_000)
`)

    const child = Bun.spawn([process.execPath, '--no-env-file', '--tsconfig-override', TSCONFIG, script], {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        APP_STORE_CONNECT_API_KEY: fixture.ascPem,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const reader = child.stdout.getReader()
    const chunk = await reader.read()
    reader.releaseLock()
    const keyPath = new TextDecoder().decode(chunk.value).trim()
    expect(keyPath.endsWith(`AuthKey_${fixture.ascKeyId}.p8`)).toBe(true)
    expect(existsSync(keyPath)).toBe(true)

    child.kill('SIGTERM')
    await child.exited

    expect(existsSync(keyPath)).toBe(false)
    expect(existsSync(dirname(keyPath))).toBe(false)
  })
})
