import type { PlayBundle, PlayTrack } from '../src/google-play'
import type { CommandRunner } from '../src/ios-upload'
import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  androidReleaseArtifacts,
  androidSigningCredentials,
  buildSignedAab,
  computeAndroidDeliveryReceiptHash,
  deliverAndroidGooglePlayRelease,
  formatAndroidDeliverySummary,
  missingForAndroidDelivery,
  PLAY_RELEASE_NOTES_MAX_CHARS,
  readAndroidDeliveryReceipt,
  syncGooglePlayTrackEdit,
  validateSignedAndroidAab,
  verifyAndroidDeliveryReceipt,
  withAndroidKeystoreFile,
} from '../src/android-play-delivery'
import {
  diagnoseGooglePlayError,
  googlePlayAccessToken,
  googlePlayCredentials,
  GooglePlayError,
  GooglePlayPublisher,
  googlePlayServiceAccountJwt,
  nextAndroidVersionCode,
} from '../src/google-play'
import { sha256File } from '../src/ios-appstore-delivery'

const PKG = 'com.stacksjs.settlers'
const SIGNER_SHA256 = 'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99'
const SIGNER_SHA256_NORM = SIGNER_SHA256.replace(/:/g, '')
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length)
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

async function generateRsaServiceAccount(): Promise<{ json: string, publicKey: CryptoKey, clientEmail: string }> {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  ) as CryptoKeyPair
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64')
  const pem = `-----BEGIN PRIVATE KEY-----\n${pkcs8.match(/.{1,64}/g)!.join('\n')}\n-----END PRIVATE KEY-----`
  const clientEmail = 'play-release@stacks-test.iam.gserviceaccount.com'
  const json = JSON.stringify({
    type: 'service_account',
    project_id: 'stacks-test',
    client_email: clientEmail,
    private_key: pem,
    token_uri: 'https://oauth2.googleapis.com/token',
  })
  return { json, publicKey: pair.publicKey, clientEmail }
}

function createAabFixture(): { root: string, aabPath: string, mappingPath: string, aabSha256: string } {
  const root = makeTempDir('android-play-fixture-')
  const aabPath = join(root, 'v1.2.0-build.42.aab')
  const mappingPath = join(root, 'mapping.txt')
  writeFileSync(aabPath, 'signed-android-app-bundle-v1.2.0-42')
  writeFileSync(mappingPath, 'com.stacksjs.MainActivity -> a.a:\n')
  return { root, aabPath, mappingPath, aabSha256: sha256File(aabPath).sha256 }
}

function createAndroidToolRunner(options: {
  jarsignerCode?: number
  jarsignerOutput?: string
  packageName?: string
  versionName?: string
  versionCode?: number
  bundletoolCode?: number
  calls?: string[][]
} = {}): CommandRunner {
  const calls = options.calls ?? []
  return async (argv) => {
    calls.push([...argv])
    if (argv[0] === 'jarsigner') {
      const code = options.jarsignerCode ?? 0
      return {
        code,
        output: options.jarsignerOutput ?? [
          'smk    1204 Wed Dec 16 12:00:00 UTC 2026 base/manifest/AndroidManifest.xml',
          `      SHA-256 digest: ${SIGNER_SHA256}`,
          '      SHA-1 digest: 11:22:33:44:55:66:77:88:99:00:11:22:33:44:55:66:77:88:99:00',
          'jar verified.',
        ].join('\n'),
      }
    }
    if (argv[0] === 'bundletool') {
      if (options.bundletoolCode)
        return { code: options.bundletoolCode, output: 'Error: corrupted bundle' }
      return {
        code: 0,
        output: `<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="${options.packageName ?? PKG}" android:versionCode="${options.versionCode ?? 42}" android:versionName="${options.versionName ?? '1.2.0'}"><application/></manifest>`,
      }
    }
    return { code: 1, output: `unexpected command: ${argv.join(' ')}` }
  }
}

interface FakePlayStoreState {
  bundles: PlayBundle[]
  tracks: PlayTrack[]
  activeEdits: Map<string, { bundles: PlayBundle[], tracks: PlayTrack[], validated: boolean, committed: boolean, deleted: boolean }>
  committedEdits: string[]
  deletedEdits: string[]
  uploadedMappings: Array<{ editId: string, versionCode: number, type: string }>
  requests: Array<{ method: string, path: string }>
  failCreateWith?: { status: number, body: string }
  failCommitAttempts?: number
  failCommitStatus?: number
  failCommitBody?: string
  failValidateBody?: string
}

function createFakePlayPublisher(initial: Partial<FakePlayStoreState> = {}): { api: GooglePlayPublisher, state: FakePlayStoreState } {
  const state: FakePlayStoreState = {
    bundles: initial.bundles ? [...initial.bundles] : [],
    tracks: initial.tracks ? structuredClone(initial.tracks) : [],
    activeEdits: new Map(),
    committedEdits: [],
    deletedEdits: [],
    uploadedMappings: [],
    requests: [],
    failCreateWith: initial.failCreateWith,
    failCommitAttempts: initial.failCommitAttempts ?? 0,
    failCommitStatus: initial.failCommitStatus ?? 503,
    failCommitBody: initial.failCommitBody ?? 'Backend unavailable',
    failValidateBody: initial.failValidateBody,
  }
  let editSeq = 0
  let commitFailuresLeft = state.failCommitAttempts ?? 0

  const api = new GooglePlayPublisher('fake-oauth-token', async (input, init) => {
    const url = new URL(input)
    const method = init?.method ?? 'GET'
    state.requests.push({ method, path: url.pathname + url.search })

    // Create edit
    if (method === 'POST' && url.pathname.endsWith(`/applications/${PKG}/edits`)) {
      if (state.failCreateWith)
        return new Response(state.failCreateWith.body, { status: state.failCreateWith.status })
      const id = `edit-${++editSeq}`
      state.activeEdits.set(id, {
        bundles: [...state.bundles],
        tracks: structuredClone(state.tracks),
        validated: false,
        committed: false,
        deleted: false,
      })
      return Response.json({ id, expiryTimeSeconds: '1900000000' })
    }

    const editMatch = new RegExp(`/applications/${PKG}/edits/([^/:]+)(?::(validate|commit))?(/.*)?$`).exec(url.pathname)
    if (!editMatch)
      return new Response(`Unhandled Play route: ${method} ${url.pathname}`, { status: 404 })

    const editId = decodeURIComponent(editMatch[1]!)
    const action = editMatch[2]
    const subPath = editMatch[3] ?? ''
    const edit = state.activeEdits.get(editId)
    if (!edit || edit.deleted)
      return new Response('Edit has expired or does not exist', { status: 404 })

    // Validate edit
    if (method === 'POST' && action === 'validate') {
      if (state.failValidateBody)
        return new Response(state.failValidateBody, { status: 400 })
      edit.validated = true
      return Response.json({ id: editId, expiryTimeSeconds: '1900000000' })
    }

    // Commit edit
    if (method === 'POST' && action === 'commit') {
      if (commitFailuresLeft > 0) {
        commitFailuresLeft -= 1
        return new Response(state.failCommitBody, { status: state.failCommitStatus })
      }
      edit.committed = true
      state.bundles = [...edit.bundles]
      state.tracks = structuredClone(edit.tracks)
      state.committedEdits.push(editId)
      return Response.json({ id: editId, expiryTimeSeconds: '1900000000' })
    }

    // Delete edit
    if (method === 'DELETE' && !action && !subPath) {
      edit.deleted = true
      state.deletedEdits.push(editId)
      return new Response(null, { status: 204 })
    }

    // List bundles
    if (method === 'GET' && subPath === '/bundles') {
      return Response.json({ bundles: edit.bundles })
    }

    // Upload bundle
    if (method === 'POST' && subPath === '/bundles') {
      const bytes = init?.body instanceof Uint8Array ? init.body : new Uint8Array()
      const sha256 = new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
      const versionCode = 42
      if (edit.bundles.some(b => b.versionCode === versionCode))
        return new Response(`Version code ${versionCode} has already been used`, { status: 400 })
      const bundle: PlayBundle = { versionCode, sha256 }
      edit.bundles.push(bundle)
      return Response.json(bundle)
    }

    // Upload deobfuscation file
    const deobMatch = /^\/apks\/(\d+)\/deobfuscationFiles\/(proguard|nativeCode)$/.exec(subPath)
    if (method === 'POST' && deobMatch) {
      state.uploadedMappings.push({ editId, versionCode: Number(deobMatch[1]), type: deobMatch[2]! })
      return Response.json({ deobfuscationFile: { symbolType: deobMatch[2] } })
    }

    // List tracks
    if (method === 'GET' && subPath === '/tracks') {
      return Response.json({ tracks: edit.tracks })
    }

    // Update track
    const trackMatch = /^\/tracks\/([^/]+)$/.exec(subPath)
    if (method === 'PUT' && trackMatch) {
      const trackName = decodeURIComponent(trackMatch[1]!)
      const payload = JSON.parse(String(init?.body ?? '{}')) as PlayTrack
      const idx = edit.tracks.findIndex(t => t.track === trackName)
      const updated: PlayTrack = { track: trackName, releases: payload.releases ?? [] }
      if (idx >= 0) edit.tracks[idx] = updated
      else edit.tracks.push(updated)
      return Response.json(updated)
    }

    return new Response(`Unhandled Play edit route: ${method} ${url.pathname}`, { status: 404 })
  })

  return { api, state }
}

describe('Google Play service account credentials and OAuth2 token exchange', () => {
  it('loads inline, base64, and file-based service account keys, signs verifiable RS256 JWTs, and renews bearer tokens', async () => {
    const sa = await generateRsaServiceAccount()

    // Inline JSON
    const fromInline = googlePlayCredentials({ GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: sa.json })!
    expect(fromInline.clientEmail).toBe(sa.clientEmail)

    // Base64 JSON
    const fromBase64 = googlePlayCredentials({
      GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: Buffer.from(sa.json, 'utf8').toString('base64'),
    })!
    expect(fromBase64.clientEmail).toBe(sa.clientEmail)

    // File path
    const dir = makeTempDir('play-sa-')
    const keyFile = join(dir, 'play-service-account.json')
    writeFileSync(keyFile, sa.json, { mode: 0o600 })
    const fromFile = googlePlayCredentials({ GOOGLE_PLAY_SERVICE_ACCOUNT_PATH: keyFile })!
    expect(fromFile.clientEmail).toBe(sa.clientEmail)

    // Verify RS256 JWT signature with real WebCrypto public key
    const jwt = await googlePlayServiceAccountJwt(fromInline, 1_700_000_000)
    const [head, body, sig] = jwt.split('.')
    const validSig = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      sa.publicKey,
      Buffer.from(sig!, 'base64url'),
      new TextEncoder().encode(`${head}.${body}`),
    )
    expect(validSig).toBe(true)

    // Token exchange and automatic renewal
    let clock = 1_700_000_000_000
    let tokenCalls = 0
    const seenAuthHeaders: string[] = []
    const client = await GooglePlayPublisher.connect(fromInline, {
      now: () => clock,
      fetchImpl: async (input, init) => {
        const url = String(input)
        if (url === 'https://oauth2.googleapis.com/token') {
          tokenCalls += 1
          return Response.json({ access_token: `token-${tokenCalls}`, expires_in: 600 })
        }
        seenAuthHeaders.push((init?.headers as Record<string, string>)?.Authorization ?? '')
        return Response.json({ id: 'edit-1', expiryTimeSeconds: '1900000000' })
      },
    })
    await client.createEdit(PKG)
    expect(tokenCalls).toBe(1)
    expect(seenAuthHeaders[0]).toBe('Bearer token-1')

    // Advance past renewal window -> triggers fresh token
    clock += 600_000
    await client.createEdit(PKG)
    expect(tokenCalls).toBe(2)
    expect(seenAuthHeaders[1]).toBe('Bearer token-2')
  })

  it('rejects malformed or missing service account keys and reports OAuth failures clearly', async () => {
    expect(googlePlayCredentials({})).toBeNull()
    expect(() => googlePlayCredentials({ GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: 'not-json' })).toThrow(GooglePlayError)
    expect(() => googlePlayCredentials({ GOOGLE_PLAY_SERVICE_ACCOUNT_PATH: '/nonexistent/sa.json' })).toThrow('does not exist')

    const sa = await generateRsaServiceAccount()
    const creds = googlePlayCredentials({ GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: sa.json })!
    await expect(googlePlayAccessToken(creds, {
      fetchImpl: async () => new Response('invalid_grant', { status: 401 }),
    })).rejects.toMatchObject({ diagnostic: { code: 'authentication-failed' } })
  })
})

describe('Android signing credentials, keystore disposal, and AAB production/validation', () => {
  it('disposes base64 temporary keystore files on both success and failure, and builds signed AABs', async () => {
    const creds = androidSigningCredentials({
      ANDROID_KEYSTORE_BASE64: Buffer.from('fake-jks-keystore-bytes').toString('base64'),
      ANDROID_KEYSTORE_PASSWORD: 'store-secret',
      ANDROID_KEY_ALIAS: 'upload',
      ANDROID_KEY_PASSWORD: 'key-secret',
    })!
    expect(creds.keyAlias).toBe('upload')

    let seenPath = ''
    await withAndroidKeystoreFile(creds, async (filePath) => {
      seenPath = filePath
      expect(existsSync(filePath)).toBe(true)
      expect(statSync(filePath).mode & 0o777).toBe(0o600)
    })
    expect(existsSync(seenPath)).toBe(false)

    await expect(withAndroidKeystoreFile(creds, async (filePath) => {
      seenPath = filePath
      throw new Error('gradle crashed')
    })).rejects.toThrow('gradle crashed')
    expect(existsSync(seenPath)).toBe(false)

    // Full buildSignedAab copies AAB + mapping and disposes temp keystore
    const projectDir = makeTempDir('android-gradle-')
    writeFileSync(join(projectDir, 'gradlew'), '#!/bin/sh\n')
    let keystoreArg = ''
    const artifacts = await buildSignedAab({
      projectDirectory: projectDir,
      tag: 'v1.2.0-build.42',
      versionName: '1.2.0',
      versionCode: 42,
      signing: creds,
      run: async (argv) => {
        keystoreArg = argv.find(a => a.startsWith('-Pandroid.injected.signing.store.file='))!.split('=')[1]!
        expect(existsSync(keystoreArg)).toBe(true)
        const outBundleDir = join(projectDir, 'app/build/outputs/bundle/release')
        const outMapDir = join(projectDir, 'app/build/outputs/mapping/release')
        mkdirSync(outBundleDir, { recursive: true })
        mkdirSync(outMapDir, { recursive: true })
        writeFileSync(join(outBundleDir, 'app-release.aab'), 'built-signed-aab')
        writeFileSync(join(outMapDir, 'mapping.txt'), 'r8-mapping')
        return { code: 0, output: 'BUILD SUCCESSFUL\n' }
      },
    })
    expect(existsSync(keystoreArg)).toBe(false)
    expect(readFileSync(artifacts.aab, 'utf8')).toBe('built-signed-aab')
    expect(readFileSync(artifacts.mapping, 'utf8')).toBe('r8-mapping')
    expect(androidReleaseArtifacts(projectDir, 'v1.2.0+42').aab).toContain('v1.2.0+42.aab')
    expect(() => androidReleaseArtifacts(projectDir, '../../etc')).toThrow(GooglePlayError)

    const missing = missingForAndroidDelivery({ packageName: 'bad', hasGradleOrAab: false, hasJarsigner: false })
    expect(missing.length).toBeGreaterThanOrEqual(4)
  })

  it('verifies signed AABs via jarsigner + signer SHA-256 + manifest, and rejects unsigned or mismatched bundles', async () => {
    const fixture = createAabFixture()

    const ok = await validateSignedAndroidAab({
      aab: fixture.aabPath,
      expectedPackageName: PKG,
      expectedVersionName: '1.2.0',
      expectedVersionCode: 42,
      expectedSignerSha256: SIGNER_SHA256,
      run: createAndroidToolRunner(),
    })
    expect(ok.valid).toBe(true)
    expect(ok.jarsignerVerified).toBe(true)
    expect(ok.sha256).toBe(fixture.aabSha256)
    expect(ok.signerFingerprints.sha256).toContain(SIGNER_SHA256_NORM)
    expect(ok.manifest).toEqual({ packageName: PKG, versionName: '1.2.0', versionCode: 42 })

    const unsigned = await validateSignedAndroidAab({
      aab: fixture.aabPath,
      expectedPackageName: PKG,
      expectedVersionName: '1.2.0',
      expectedVersionCode: 42,
      expectedSignerSha256: 'FF'.repeat(32),
      run: createAndroidToolRunner({
        jarsignerCode: 1,
        jarsignerOutput: 'jar is unsigned.',
        packageName: 'com.wrong.app',
        versionName: '0.9.0',
        versionCode: 99,
      }),
    })
    expect(unsigned.valid).toBe(false)
    expect(unsigned.jarsignerVerified).toBe(false)
    expect(unsigned.errors.some(e => e.includes('AAB signature verification failed'))).toBe(true)
    expect(unsigned.errors.some(e => e.includes('expected upload certificate'))).toBe(true)
    expect(unsigned.errors.some(e => e.includes('AAB manifest package'))).toBe(true)
    expect(unsigned.errors.some(e => e.includes('android:versionName'))).toBe(true)
    expect(unsigned.errors.some(e => e.includes('android:versionCode'))).toBe(true)
  })
})

describe('version codes and Google Play track edit sync / validation / retry', () => {
  it('computes strictly increasing Android version codes across bundles, tracks, and local baselines', () => {
    expect(nextAndroidVersionCode({
      storeBundles: [{ versionCode: 10 }, { versionCode: 14 }],
      storeTracks: [{ track: 'production', releases: [{ status: 'completed', versionCodes: ['12', '18'] }] }],
      localVersionCode: 15,
    })).toBe(19)

    expect(() => nextAndroidVersionCode({ localVersionCode: 2_100_000_000 })).toThrow(GooglePlayError)
  })

  it('validates, retries transient failures cleanly, commits once, and is idempotent on repeated execution', async () => {
    const fixture = createAabFixture()
    const { api, state } = createFakePlayPublisher({
      bundles: [{ versionCode: 41, sha256: '0'.repeat(64) }],
      tracks: [{ track: 'internal', releases: [{ status: 'completed', versionCodes: ['41'] }] }],
      failCommitAttempts: 1, // First commit hits transient 503; edit-1 is deleted, edit-2 succeeds!
      failCommitStatus: 503,
    })

    const committed = await syncGooglePlayTrackEdit(api, {
      packageName: PKG,
      versionCode: 42,
      versionName: '1.2.0',
      track: 'internal',
      status: 'completed',
      releaseNotes: { 'en-US': 'Native Android Riverlands release.' },
      aabPath: fixture.aabPath,
      aabSha256: fixture.aabSha256,
      mappingPath: fixture.mappingPath,
      maxRetries: 2,
      retryDelayMs: 1,
      sleep: async () => {},
    })

    expect(committed.attempts).toBe(2)
    expect(committed.committed).toBe(true)
    expect(committed.validated).toBe(true)
    expect(committed.uploadAction).toBe('uploaded')
    expect(committed.mappingUploaded).toBe(true)
    expect(committed.trackAction).toBe('updated')
    expect(state.deletedEdits).toEqual(['edit-1'])
    expect(state.committedEdits).toEqual(['edit-2'])
    expect(state.bundles.filter(b => b.versionCode === 42)).toHaveLength(1)

    // Repeat the exact same track edit -> reuses existing bundle, track unchanged, zero duplicate uploads!
    const repeat = await syncGooglePlayTrackEdit(api, {
      packageName: PKG,
      versionCode: 42,
      versionName: '1.2.0',
      track: 'internal',
      status: 'completed',
      releaseNotes: { 'en-US': 'Native Android Riverlands release.' },
      aabPath: fixture.aabPath,
      aabSha256: fixture.aabSha256,
      maxRetries: 0,
    })
    expect(repeat.uploadAction).toBe('reused-existing-bundle')
    expect(repeat.trackAction).toBe('unchanged')
    expect(repeat.committed).toBe(true)
    expect(state.bundles.filter(b => b.versionCode === 42)).toHaveLength(1)
  })

  it('always deletes uncommitted edits in plan, validateOnly, validation failure, versionCode SHA conflict, and cancellation', async () => {
    const fixture = createAabFixture()

    // Plan mode
    const planStore = createFakePlayPublisher()
    const plan = await syncGooglePlayTrackEdit(planStore.api, {
      packageName: PKG,
      versionCode: 42,
      track: 'internal',
      mode: 'plan',
      aabPath: fixture.aabPath,
    })
    expect(plan.committed).toBe(false)
    expect(plan.uploadAction).toBe('planned')
    expect(plan.trackAction).toBe('would-update')
    expect(planStore.state.committedEdits).toEqual([])
    expect(planStore.state.deletedEdits).toEqual(['edit-1'])

    // Validate-only mode
    const validateStore = createFakePlayPublisher()
    const validated = await syncGooglePlayTrackEdit(validateStore.api, {
      packageName: PKG,
      versionCode: 42,
      track: 'internal',
      mode: 'apply',
      validateOnly: true,
      aabPath: fixture.aabPath,
    })
    expect(validated.validated).toBe(true)
    expect(validated.committed).toBe(false)
    expect(validateStore.state.committedEdits).toEqual([])
    expect(validateStore.state.deletedEdits).toEqual(['edit-1'])

    // Same versionCode with different binary SHA-256 -> conflict + edit deleted
    const conflictStore = createFakePlayPublisher({
      bundles: [{ versionCode: 42, sha256: 'f'.repeat(64) }],
    })
    await expect(syncGooglePlayTrackEdit(conflictStore.api, {
      packageName: PKG,
      versionCode: 42,
      track: 'internal',
      aabPath: fixture.aabPath,
      aabSha256: fixture.aabSha256,
      maxRetries: 0,
    })).rejects.toMatchObject({ diagnostic: { code: 'version-code-conflict' } })
    expect(conflictStore.state.deletedEdits).toEqual(['edit-1'])

    // Invalid inputs rejected before opening an edit
    const unusedStore = createFakePlayPublisher()
    await expect(syncGooglePlayTrackEdit(unusedStore.api, {
      packageName: PKG,
      versionCode: 42,
      track: 'production',
      status: 'inProgress',
    })).rejects.toMatchObject({ diagnostic: { code: 'invalid-input' } })
    await expect(syncGooglePlayTrackEdit(unusedStore.api, {
      packageName: PKG,
      versionCode: 42,
      track: 'internal',
      releaseNotes: { 'en-US': 'x'.repeat(PLAY_RELEASE_NOTES_MAX_CHARS + 1) },
    })).rejects.toMatchObject({ diagnostic: { code: 'invalid-input' } })
    expect(unusedStore.state.requests).toEqual([])
  })

  it('diagnoses Google Play bootstrap, draft-app, permission, and signing-key errors accurately', () => {
    expect(diagnoseGooglePlayError(new Error('answered 404: Application not found'), PKG).code).toBe('app-not-bootstrapped')
    expect(diagnoseGooglePlayError(new Error('Only releases with status draft may be created on draft app'), PKG).code).toBe('draft-app-requires-draft-status')
    expect(diagnoseGooglePlayError(new Error('answered 403: PERMISSION_DENIED'), PKG).code).toBe('insufficient-permissions')
    expect(diagnoseGooglePlayError(new Error('APK_HAS_WRONG_SIGNATURE upload certificate mismatch'), PKG).code).toBe('signing-key-mismatch')
    expect(diagnoseGooglePlayError(new Error('Version code 42 has already been used'), PKG).code).toBe('version-code-conflict')
  })
})

describe('end-to-end Android Google Play delivery receipts and failure paths', () => {
  it('persists a SHA-256 verifiable receipt binding source, packages, tests, signing, mapping, and track edit, and detects tampering', async () => {
    const fixture = createAabFixture()
    const receiptPath = join(fixture.root, 'v1.2.0-build.42.play-delivery-receipt.json')
    const { api } = createFakePlayPublisher()

    const receipt = await deliverAndroidGooglePlayRelease({
      mode: 'apply',
      source: { repository: 'stacksjs/the-settlers-iii-remake', commitSha: 'abc123def456', branch: 'main', tag: 'v1.2.0-build.42' },
      packages: [{ name: '@stacksjs/buddy', version: '0.75.850' }],
      tests: { passed: true, command: 'bun test', summary: 'All Android delivery tests passed' },
      packageName: PKG,
      versionName: '1.2.0',
      versionCode: 42,
      track: 'internal',
      releaseStatus: 'completed',
      releaseNotes: { 'en-US': 'Verified signed Android App Bundle.' },
      aabPath: fixture.aabPath,
      mappingPath: fixture.mappingPath,
      receiptPath,
      expectedSignerSha256: SIGNER_SHA256,
      api,
      run: createAndroidToolRunner(),
      now: () => Date.parse('2026-12-16T16:00:00Z'),
    })

    expect(receipt.status).toBe('committed')
    expect(receipt.signing.aabValidation?.valid).toBe(true)
    expect(receipt.signing.mappingSha256).toBe(sha256File(fixture.mappingPath).sha256)
    expect(receipt.upload.status).toBe('uploaded')
    expect(receipt.upload.aabSha256).toBe(fixture.aabSha256)
    expect(receipt.trackEdit?.committed).toBe(true)
    expect(verifyAndroidDeliveryReceipt(receipt)).toBe(true)

    const loaded = readAndroidDeliveryReceipt(receiptPath)
    expect(loaded.valid).toBe(true)
    expect(loaded.receipt?.receiptSha256).toBe(computeAndroidDeliveryReceiptHash(loaded.receipt!))
    expect(formatAndroidDeliverySummary(loaded.receipt!)).toContain('committed')

    // Tamper check
    const tampered = JSON.parse(readFileSync(receiptPath, 'utf8'))
    tampered.status = 'failed'
    writeFileSync(receiptPath, JSON.stringify(tampered))
    expect(readAndroidDeliveryReceipt(receiptPath).valid).toBe(false)
  })

  it('retains accurate blocked/failed/cancelled receipts on Play bootstrap 404, failed tests, failed signing, validation errors, and AbortSignal', async () => {
    const fixture = createAabFixture()
    const receiptPath = join(fixture.root, 'error.play-delivery-receipt.json')

    // 1. Bootstrap 404 (app not manually bootstrapped in Play Console yet) -> status: 'blocked' with bootstrap diagnostic
    const unbootstrapped = createFakePlayPublisher({
      failCreateWith: { status: 404, body: 'Package not found: Application not found' },
    })
    const blocked = await deliverAndroidGooglePlayRelease({
      mode: 'apply',
      source: { commitSha: '1111', branch: 'main', tag: 'v1.2.0-build.42' },
      packageName: PKG,
      versionName: '1.2.0',
      versionCode: 42,
      aabPath: fixture.aabPath,
      receiptPath,
      api: unbootstrapped.api,
      run: createAndroidToolRunner(),
    })
    expect(blocked.status).toBe('blocked')
    expect(blocked.bootstrapDiagnostics[0]?.code).toBe('app-not-bootstrapped')
    expect(formatAndroidDeliverySummary(blocked)).toContain('app-not-bootstrapped')
    expect(readAndroidDeliveryReceipt(receiptPath).valid).toBe(true)

    // 2. Failed test gate -> fails immediately without touching Play API
    const cleanStore = createFakePlayPublisher()
    const failedTest = await deliverAndroidGooglePlayRelease({
      mode: 'apply',
      source: { commitSha: '1111', branch: 'main', tag: 'v1.2.0-build.42' },
      tests: { passed: false, summary: 'Native Android smoke test failed' },
      packageName: PKG,
      versionName: '1.2.0',
      versionCode: 42,
      aabPath: fixture.aabPath,
      receiptPath,
      api: cleanStore.api,
      run: createAndroidToolRunner(),
    })
    expect(failedTest.status).toBe('failed')
    expect(cleanStore.state.requests).toEqual([])

    // 3. Failed edit validation -> deletes edit and retains failed receipt
    const invalidEditStore = createFakePlayPublisher({
      failValidateBody: 'Only releases with status draft may be created on draft app',
    })
    const draftBlocked = await deliverAndroidGooglePlayRelease({
      mode: 'apply',
      source: { commitSha: '1111', branch: 'main', tag: 'v1.2.0-build.42' },
      packageName: PKG,
      versionName: '1.2.0',
      versionCode: 42,
      aabPath: fixture.aabPath,
      receiptPath,
      api: invalidEditStore.api,
      run: createAndroidToolRunner(),
    })
    expect(draftBlocked.status).toBe('blocked')
    expect(draftBlocked.bootstrapDiagnostics[0]?.code).toBe('draft-app-requires-draft-status')
    expect(invalidEditStore.state.deletedEdits).toEqual(['edit-1'])

    // 4. Cancellation via AbortSignal -> status: 'cancelled'
    const controller = new AbortController()
    controller.abort()
    const cancelled = await deliverAndroidGooglePlayRelease({
      mode: 'apply',
      source: { commitSha: '1111', branch: 'main', tag: 'v1.2.0-build.42' },
      packageName: PKG,
      versionName: '1.2.0',
      versionCode: 42,
      aabPath: fixture.aabPath,
      receiptPath,
      api: cleanStore.api,
      run: createAndroidToolRunner(),
      signal: controller.signal,
    })
    expect(cancelled.status).toBe('cancelled')
    expect(readAndroidDeliveryReceipt(receiptPath).valid).toBe(true)
  })
})
