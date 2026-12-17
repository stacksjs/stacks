import type { AndroidPlayDeliveryReceipt } from '../src/android-play-delivery'
import type { DesktopDistributionReceipt } from '../src/desktop-distribution'
import type { IosAppStoreDeliveryReceipt } from '../src/ios-appstore-delivery'
import { describe, expect, it } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { computePathDigest } from '@stacksjs/desktop-build'
import { computeDesktopReceiptSha256, DESKTOP_DISTRIBUTION_SCHEMA_VERSION } from '../src/desktop-distribution'
import { sha256File } from '../src/ios-appstore-delivery'
import {
  adaptAndroidDeliveryReceipt,
  adaptDesktopDeliveryReceipt,
  adaptIosDeliveryReceipt,
  buildArtifactRecord,
  computeReleaseIdentity,
  computeUnifiedReceiptSha256,
  formatUnifiedReleaseSummary,
  orchestrateUnifiedRelease,
  readUnifiedReleaseReceipt,
  ReleaseOrchestrationError,
  verifyUnifiedReleaseReceipt,
} from '../src/release-orchestrator'

const REPO_ROOT = resolve(import.meta.dir, '../../../../..')
const BUN_BIN = existsSync(join(REPO_ROOT, 'pantry/.bin/bun')) ? join(REPO_ROOT, 'pantry/.bin/bun') : process.execPath
const BUDDY_CLI = join(REPO_ROOT, 'storage/framework/core/buddy/src/cli.ts')

function makeScratchDir(): string {
  return mkdtempSync(join(tmpdir(), 'stacks-unified-release-'))
}

function writeFixtureArtifact(dir: string, filename: string, content: string): string {
  const fullPath = join(dir, filename)
  mkdirSync(dir, { recursive: true })
  writeFileSync(fullPath, content, 'utf8')
  return fullPath
}

function makeIosReceiptFixture(dir: string, commit: string, version: string): { path: string, receipt: IosAppStoreDeliveryReceipt } {
  const ipaPath = writeFixtureArtifact(dir, 'App-signed.ipa', `SIGNED-IPA-${version}-${commit}`)
  const { sha256: sha, bytes } = sha256File(ipaPath)
  const receipt: IosAppStoreDeliveryReceipt = {
    schemaVersion: '1.0.0',
    generatedAt: '2026-12-17T12:00:00.000Z',
    mode: 'apply',
    status: 'delivered-testflight',
    source: { commitSha: commit, tag: `v${version}`, branch: 'main' },
    packages: [{ name: '@stacksjs/buddy', version }],
    tests: { command: 'bun test', passed: true },
    app: { bundleId: 'com.stacksjs.app', appId: '6470001234', teamId: 'TEAM123456', version, buildNumber: 42 },
    signing: {
      archiveValidation: null,
      ipaValidation: { valid: true, ipaPath, sha256: sha, bytes, altoolValidated: true, errors: [], warnings: [] },
    },
    upload: { status: 'uploaded', ipaSha256: sha, ipaBytes: bytes, uploadedAt: '2026-12-17T12:00:00.000Z', attemptCount: 1 },
    processing: {
      status: 'ready',
      build: { id: 'asc-build-42', version: '42', processingState: 'VALID', uploadedDate: '2026-12-17T12:00:00.000Z' } as any,
      internalBuildState: 'IN_BETA_TESTING',
      groupIds: ['grp-internal'],
      expiredOlderBuildIds: [],
      transitions: [],
    },
    appStoreVersion: null,
    errors: [],
    warnings: [],
    receiptSha256: 'a'.repeat(64),
  }
  const path = join(dir, 'ios-delivery-receipt.json')
  writeFileSync(path, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8')
  return { path, receipt }
}

function makeAndroidReceiptFixture(dir: string, commit: string, version: string): { path: string, receipt: AndroidPlayDeliveryReceipt } {
  const aabPath = writeFixtureArtifact(dir, 'app-release.aab', `SIGNED-AAB-${version}-${commit}`)
  const mappingPath = writeFixtureArtifact(dir, 'mapping.txt', `PROGUARD-MAP-${version}`)
  const { sha256: aabSha, bytes: aabBytes } = sha256File(aabPath)
  const { sha256: mapSha } = sha256File(mappingPath)
  const receipt: AndroidPlayDeliveryReceipt = {
    schemaVersion: '1.0.0',
    generatedAt: '2026-12-17T12:00:00.000Z',
    mode: 'apply',
    status: 'committed',
    source: { commitSha: commit, tag: `v${version}`, branch: 'main' },
    packages: [{ name: '@stacksjs/buddy', version }],
    tests: { command: 'bun test', passed: true },
    app: { packageName: 'com.stacksjs.app', versionName: version, versionCode: 42, track: 'internal', releaseStatus: 'completed' },
    signing: {
      aabValidation: {
        valid: true,
        aabPath,
        sha256: aabSha,
        bytes: aabBytes,
        jarsignerVerified: true,
        signerFingerprints: { sha256: ['AA:BB'], sha1: [] },
        manifest: { packageName: 'com.stacksjs.app', versionName: version, versionCode: 42 },
        errors: [],
        warnings: [],
      },
      mappingPath,
      mappingSha256: mapSha,
    },
    upload: { status: 'uploaded', aabSha256: aabSha, aabBytes, uploadedVersionCode: 42, attemptCount: 1 },
    trackEdit: {
      editId: 'play-edit-42',
      validated: true,
      committed: true,
      trackAction: 'updated',
      currentTrackVersionCodes: [42],
      nextSuggestedVersionCode: 43,
      changesNotSentForReview: false,
    },
    bootstrapDiagnostics: [],
    errors: [],
    warnings: [],
    receiptSha256: 'b'.repeat(64),
  }
  const path = join(dir, 'android-delivery-receipt.json')
  writeFileSync(path, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8')
  return { path, receipt }
}

describe('Unified Multi-Platform Release Orchestration & Receipts (#2963)', () => {
  it('computes a single deterministic release identity independent of package ordering and rejects invalid inputs', () => {
    const commit = '0123456789abcdef0123456789abcdef01234567'
    const idA = computeReleaseIdentity({
      version: '1.4.2',
      tag: 'v1.4.2',
      source: { commit: commit.toUpperCase(), branch: 'main' },
      packages: [
        { name: '@stacksjs/stx', version: '0.2.1044', integrity: 'sha512-bbb' },
        { name: '@stacksjs/buddy', version: '0.75.854', integrity: 'sha512-aaa' },
      ],
    })
    const idB = computeReleaseIdentity({
      version: '1.4.2',
      tag: 'v1.4.2',
      source: { commit, branch: 'main' },
      packages: [
        { name: '@stacksjs/buddy', version: '0.75.854', integrity: 'sha512-aaa' },
        { name: '@stacksjs/stx', version: '0.2.1044', integrity: 'sha512-bbb' },
      ],
    })
    const idDifferentCommit = computeReleaseIdentity({
      version: '1.4.2',
      tag: 'v1.4.2',
      source: { commit: 'fedcba9876543210fedcba9876543210fedcba98' },
      packages: idA.packages,
    })

    expect(idA.releaseId).toBe(idB.releaseId)
    expect(idA.sourceDigest).toBe(idB.sourceDigest)
    expect(idA.packagesDigest).toBe(idB.packagesDigest)
    expect(idA.releaseId).not.toBe(idDifferentCommit.releaseId)
    expect(idA.releaseId.startsWith('rel_1.4.2_01234567_')).toBe(true)

    expect(() => computeReleaseIdentity({ version: 'not-semver', source: { commit } })).toThrow(ReleaseOrchestrationError)
    expect(() => computeReleaseIdentity({ version: '1.0.0', source: { commit: 'short' } })).toThrow(ReleaseOrchestrationError)
    expect(() => computeReleaseIdentity({ version: '1.0.0', tag: 'bad tag', source: { commit } })).toThrow(ReleaseOrchestrationError)
    expect(() => computeReleaseIdentity({ version: '1.0.0', source: { commit }, packages: [{ name: '', version: '1.0.0' }] })).toThrow(ReleaseOrchestrationError)
  })

  it('resumes a partially failed platform release idempotently with verified artifact reuse and matches all digests', async () => {
    const dir = makeScratchDir()
    try {
      const commit = 'abcdef0123456789abcdef0123456789abcdef01'
      const version = '2.0.0'
      const receiptPath = join(dir, 'unified-release.json')
      const webBundle = writeFixtureArtifact(dir, 'web-dist.tar.gz', 'WEB-BUNDLE-BYTES')
      const macDmg = writeFixtureArtifact(dir, 'App-2.0.0.dmg', 'SIGNED-MAC-DMG')
      const iosFixture = makeIosReceiptFixture(dir, commit, version)
      const androidFixture = makeAndroidReceiptFixture(dir, commit, version)

      const calls: Record<string, number> = { web: 0, desktop: 0, ios: 0, android: 0 }
      let failAndroid = true

      const runners = {
        web: async () => {
          calls.web++
          return {
            outcome: 'succeeded' as const,
            artifacts: [buildArtifactRecord(webBundle, 'bundle', { signed: true })],
            store: { store: 'web' as const, state: 'committed' as const, referenceId: 'deploy-200', trackOrChannel: 'production' },
          }
        },
        desktop: async () => {
          calls.desktop++
          return {
            outcome: 'succeeded' as const,
            artifacts: [buildArtifactRecord(macDmg, 'dmg', { signed: true, notarized: true })],
            store: { store: 'github-releases' as const, state: 'ready' as const, referenceId: 'v2.0.0', trackOrChannel: 'stable' },
          }
        },
        ios: async ({ identity }: any) => {
          calls.ios++
          const adapted = adaptIosDeliveryReceipt(iosFixture.receipt, identity, { subReceiptPath: iosFixture.path })
          return {
            outcome: adapted.outcome === 'reused' ? 'succeeded' as const : adapted.outcome,
            artifacts: adapted.artifacts,
            store: adapted.store,
            subReceiptPath: adapted.subReceiptPath,
            subReceiptSha256: adapted.subReceiptSha256,
          }
        },
        android: async ({ identity }: any) => {
          calls.android++
          if (failAndroid) {
            return {
              outcome: 'failed' as const,
              store: { store: 'google-play' as const, state: 'failed' as const, detail: 'HTTP 503 transient outage' },
              error: 'Google Play edit commit failed with HTTP 503',
            }
          }
          const adapted = adaptAndroidDeliveryReceipt(androidFixture.receipt, identity, { subReceiptPath: androidFixture.path })
          return {
            outcome: adapted.outcome === 'reused' ? 'succeeded' as const : adapted.outcome,
            artifacts: adapted.artifacts,
            store: adapted.store,
            subReceiptPath: adapted.subReceiptPath,
            subReceiptSha256: adapted.subReceiptSha256,
          }
        },
      }

      const packages = [
        { name: '@stacksjs/buddy', version: '0.75.854', sha256: '1'.repeat(64) },
        { name: '@stacksjs/stx', version: '0.2.1044', sha256: '2'.repeat(64) },
      ]

      // Attempt 1: web, desktop, ios succeed; android fails -> aggregate status MUST be 'partial'
      const first = await orchestrateUnifiedRelease({
        mode: 'apply',
        version,
        source: { commit, branch: 'main', dirty: false },
        packages,
        tests: { command: 'bun test', passed: true, passedCount: 120, failedCount: 0 },
        platforms: ['web', 'desktop', 'ios', 'android'],
        runners,
        receiptPath,
      })

      expect(first.status).toBe('partial')
      expect(first.attempt).toBe(1)
      expect(first.summary.succeeded).toBe(3)
      expect(first.summary.failed).toBe(1)
      expect(calls).toEqual({ web: 1, desktop: 1, ios: 1, android: 1 })
      expect(statSync(receiptPath).mode & 0o777).toBe(0o600)
      for (const job of first.platforms) {
        expect(job.releaseId).toBe(first.identity.releaseId)
        expect(job.sourceCommit).toBe(commit)
        expect(job.packagesDigest).toBe(first.identity.packagesDigest)
      }

      // Attempt 2: android recovers; web, desktop, ios MUST be reused without re-executing
      failAndroid = false
      const second = await orchestrateUnifiedRelease({
        mode: 'apply',
        version,
        source: { commit, branch: 'main', dirty: false },
        packages,
        tests: { command: 'bun test', passed: true, passedCount: 120, failedCount: 0 },
        platforms: ['web', 'desktop', 'ios', 'android'],
        runners,
        receiptPath,
      })

      expect(second.status).toBe('succeeded')
      expect(second.attempt).toBe(2)
      expect(second.identity.releaseId).toBe(first.identity.releaseId)
      expect(second.summary.reused).toBe(3)
      expect(second.summary.succeeded).toBe(1)
      expect(second.summary.failed).toBe(0)
      expect(calls).toEqual({ web: 1, desktop: 1, ios: 1, android: 2 })
      expect(second.platforms.find(p => p.platform === 'ios')?.reusedFromAttempt).toBe(1)

      const verified = verifyUnifiedReleaseReceipt(second, {
        verifyArtifactsOnDisk: true,
        expectedCommit: commit,
        expectedVersion: version,
        expectedPackages: packages,
      })
      expect(verified.valid).toBe(true)
      expect(verified.checkedPlatforms).toBe(4)
      expect(verified.verifiedArtifacts).toBe(5) // web bundle + mac dmg + ios ipa + android aab + android mapping

      // Attempt 3: repeated execution is completely idempotent (0 runner calls)
      const third = await orchestrateUnifiedRelease({
        mode: 'apply',
        version,
        source: { commit, branch: 'main', dirty: false },
        packages,
        tests: { command: 'bun test', passed: true },
        platforms: ['web', 'desktop', 'ios', 'android'],
        runners,
        receiptPath,
      })
      expect(third.status).toBe('succeeded')
      expect(third.summary.reused).toBe(4)
      expect(calls).toEqual({ web: 1, desktop: 1, ios: 1, android: 2 })
      expect(formatUnifiedReleaseSummary(third)).toContain(third.identity.releaseId)

      // Tampering a retained artifact invalidates reuse for that platform only and forces re-run
      writeFileSync(macDmg, 'TAMPERED-DMG-BYTES', 'utf8')
      const verificationAfterTamper = verifyUnifiedReleaseReceipt(third, { verifyArtifactsOnDisk: true })
      expect(verificationAfterTamper.valid).toBe(false)
      expect(verificationAfterTamper.errors.some(e => e.includes('artifact SHA-256 mismatch'))).toBe(true)

      const fourth = await orchestrateUnifiedRelease({
        mode: 'apply',
        version,
        source: { commit, branch: 'main', dirty: false },
        packages,
        tests: { command: 'bun test', passed: true },
        platforms: ['web', 'desktop', 'ios', 'android'],
        runners,
        receiptPath,
      })
      expect(fourth.status).toBe('succeeded')
      expect(calls).toEqual({ web: 1, desktop: 2, ios: 1, android: 2 })
      expect(fourth.warnings.some(w => w.includes('[desktop]') && w.includes('artifact digest drifted'))).toBe(true)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('handles cancellation, test-gate failures, dirty worktrees, sub-receipt commit mismatches, and fabricated receipts', async () => {
    const dir = makeScratchDir()
    try {
      const commit = '1111111111111111111111111111111111111111'
      const receiptPath = join(dir, 'cancel-receipt.json')
      const webBundle = writeFixtureArtifact(dir, 'bundle.tgz', 'BUNDLE-1')

      // 1. Dirty worktree refused in apply mode
      await expect(orchestrateUnifiedRelease({
        mode: 'apply',
        version: '1.0.0',
        source: { commit, dirty: true },
        platforms: ['web'],
        runners: {},
      })).rejects.toThrow(ReleaseOrchestrationError)

      // 2. Failing test gate executes zero platform runners and reports 'failed'
      let executedAfterFailedTests = 0
      const testFailedReceipt = await orchestrateUnifiedRelease({
        mode: 'apply',
        version: '1.0.0',
        source: { commit },
        tests: { command: 'bun test', passed: false, failedCount: 3 },
        platforms: ['web', 'ios'],
        runners: {
          web: async () => { executedAfterFailedTests++; return { outcome: 'succeeded' } },
          ios: async () => { executedAfterFailedTests++; return { outcome: 'succeeded' } },
        },
      })
      expect(testFailedReceipt.status).toBe('failed')
      expect(executedAfterFailedTests).toBe(0)
      expect(testFailedReceipt.summary.skipped).toBe(2)

      // 3. Cancellation after first platform preserves completed job for resume
      const controller = new AbortController()
      const cancelled = await orchestrateUnifiedRelease({
        mode: 'apply',
        version: '1.0.0',
        source: { commit },
        platforms: ['web', 'desktop'],
        receiptPath,
        signal: controller.signal,
        runners: {
          web: async () => {
            controller.abort()
            return {
              outcome: 'succeeded',
              artifacts: [buildArtifactRecord(webBundle, 'bundle', { signed: true })],
              store: { store: 'web', state: 'committed' },
            }
          },
          desktop: async () => ({ outcome: 'succeeded' }),
        },
      })
      expect(cancelled.status).toBe('cancelled')
      expect(cancelled.platforms[0]?.outcome).toBe('succeeded')
      expect(cancelled.platforms[1]?.outcome).toBe('cancelled')

      // Resume after cancellation reuses web and completes desktop
      let webCallsOnResume = 0
      const resumed = await orchestrateUnifiedRelease({
        mode: 'apply',
        version: '1.0.0',
        source: { commit },
        platforms: ['web', 'desktop'],
        receiptPath,
        runners: {
          web: async () => { webCallsOnResume++; return { outcome: 'succeeded' } },
          desktop: async () => ({ outcome: 'succeeded', store: { store: 'github-releases', state: 'ready' } }),
        },
      })
      expect(resumed.status).toBe('succeeded')
      expect(webCallsOnResume).toBe(0)
      expect(resumed.platforms[0]?.outcome).toBe('reused')
      expect(resumed.platforms[1]?.outcome).toBe('succeeded')

      // 4. iOS sub-receipt from wrong commit or blocked status fails adaptation loudly
      const wrongIos = makeIosReceiptFixture(dir, '2222222222222222222222222222222222222222', '1.0.0')
      const adaptedWrong = adaptIosDeliveryReceipt(wrongIos.receipt, resumed.identity)
      expect(adaptedWrong.outcome).toBe('failed')
      expect(adaptedWrong.error).toContain('does not match release identity commit')

      const blockedAndroid = makeAndroidReceiptFixture(dir, commit, '1.0.0')
      const adaptedBlocked = adaptAndroidDeliveryReceipt({ ...blockedAndroid.receipt, status: 'blocked' }, resumed.identity)
      expect(adaptedBlocked.outcome).toBe('failed')
      expect(adaptedBlocked.error).toContain('blocked')

      // 5. Fabricated 'succeeded' receipt with a failed platform is caught by verifier even if re-hashed
      const tamperedBody = {
        ...cancelled,
        status: 'succeeded' as const,
      }
      const { receiptSha256: originalSha, ...rest } = tamperedBody
      expect(originalSha.length).toBe(64)
      const forged = { ...rest, receiptSha256: computeUnifiedReceiptSha256(rest) }
      const forgedCheck = verifyUnifiedReleaseReceipt(forged)
      expect(forgedCheck.valid).toBe(false)
      expect(forgedCheck.errors.some(e => e.includes('disagrees with actual platform/test results'))).toBe(true)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('executes buddy release:orchestrate and buddy release:receipt end-to-end via the CLI', () => {
    const dir = makeScratchDir()
    try {
      const commit = '9999999999999999999999999999999999999999'
      const version = '3.1.0'
      const webTar = writeFixtureArtifact(dir, 'web.tar.gz', 'CLI-WEB-PAYLOAD')
      const iosFixture = makeIosReceiptFixture(dir, commit, version)
      const androidFixture = makeAndroidReceiptFixture(dir, commit, version)
      const unifiedPath = join(dir, 'cli-unified-receipt.json')

      const run = Bun.spawnSync(
        [
          BUN_BIN,
          BUDDY_CLI,
          'release:orchestrate',
          `v${version}`,
          '--platforms',
          'web,ios,android',
          '--release-version',
          version,
          '--commit',
          commit,
          '--allow-dirty',
          '--receipt',
          unifiedPath,
          '--artifact',
          `web:bundle:${webTar}`,
          '--ios-receipt',
          iosFixture.path,
          '--android-receipt',
          androidFixture.path,
          '--json',
        ],
        { cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' },
      )
      expect(run.exitCode, new TextDecoder().decode(run.stderr)).toBe(0)
      const saved = readUnifiedReleaseReceipt(unifiedPath)
      expect(saved).not.toBeNull()
      expect(saved!.status).toBe('succeeded')
      expect(saved!.platforms.length).toBe(3)

      const verifyOk = Bun.spawnSync(
        [
          BUN_BIN,
          BUDDY_CLI,
          'release:receipt',
          unifiedPath,
          '--verify-artifacts',
          '--commit',
          commit,
          '--release-version',
          version,
          '--json',
        ],
        { cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' },
      )
      expect(verifyOk.exitCode, new TextDecoder().decode(verifyOk.stderr)).toBe(0)

      // Mutate artifact on disk and confirm CLI verifier exits non-zero
      writeFileSync(webTar, 'CORRUPTED-CLI-WEB-PAYLOAD', 'utf8')
      const verifyTampered = Bun.spawnSync(
        [BUN_BIN, BUDDY_CLI, 'release:receipt', unifiedPath, '--verify-artifacts', '--json'],
        { cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' },
      )
      expect(verifyTampered.exitCode).not.toBe(0)
      expect(new TextDecoder().decode(verifyTampered.stdout)).toContain('artifact SHA-256 mismatch')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it('adapts verified DesktopDistributionReceipt (including .app directory tree digest), rejects tampering, and reuses idempotently', async () => {
    const dir = makeScratchDir()
    try {
      const commit = 'abcdef0123456789abcdef0123456789abcdef01'
      const version = '2.4.0'
      const appDir = join(dir, 'Settlers.app')
      mkdirSync(join(appDir, 'Contents', 'MacOS'), { recursive: true })
      const bin = join(appDir, 'Contents', 'MacOS', 'Settlers')
      writeFileSync(bin, '#!/bin/sh\necho ok\n', 'utf8')
      chmodSync(bin, 0o755)
      const appTreeSha = computePathDigest(appDir)

      const dmgPath = writeFixtureArtifact(dir, 'Settlers-2.4.0-arm64.dmg', 'NOTARIZED-DMG-BYTES')
      const msiPath = writeFixtureArtifact(dir, 'Settlers-2.4.0-x64.msi', 'AUTHENTICODE-MSI-BYTES')
      const debPath = writeFixtureArtifact(dir, 'Settlers-2.4.0-amd64.deb', 'LINUX-DEB-BYTES')

      const desktopBody: Omit<DesktopDistributionReceipt, 'receiptSha256'> = {
        schemaVersion: DESKTOP_DISTRIBUTION_SCHEMA_VERSION,
        generatedAt: '2026-12-18T01:15:00.000Z',
        mode: 'apply',
        status: 'distributed',
        reusedFromReceipt: false,
        app: { name: 'Settlers', bundleId: 'com.stacksjs.settlers', version, teamId: '3JJRNQW6B7' },
        source: { commitSha: commit, tag: `v${version}`, branch: 'main' },
        artifacts: [
          { channel: 'direct-notarized', platform: 'darwin', architecture: 'arm64', kind: 'app', path: appDir, sha256: appTreeSha, bytes: 0, signed: true, notarized: true },
          { channel: 'direct-notarized', platform: 'darwin', architecture: 'arm64', kind: 'dmg', path: dmgPath, sha256: sha256File(dmgPath).sha256, bytes: sha256File(dmgPath).bytes, signed: true, notarized: true },
          { channel: 'windows', platform: 'win32', architecture: 'x64', kind: 'msi', path: msiPath, sha256: sha256File(msiPath).sha256, bytes: sha256File(msiPath).bytes, signed: true, notarized: false },
          { channel: 'linux', platform: 'linux', architecture: 'x64', kind: 'deb', path: debPath, sha256: sha256File(debPath).sha256, bytes: sha256File(debPath).bytes, signed: true, notarized: false },
        ],
        verification: { macAppStore: null, macDirect: null, windows: [], linux: [], updateManifests: [] },
        lifecycle: [],
        deliveries: [{ channel: 'direct-notarized', store: 'github-releases', state: 'ready', referenceId: 'rel-2.4.0' }],
        errors: [],
        warnings: [],
      }
      const desktopReceipt: DesktopDistributionReceipt = {
        ...desktopBody,
        receiptSha256: computeDesktopReceiptSha256(desktopBody),
      }
      const desktopReceiptPath = writeFixtureArtifact(dir, 'desktop-distribution.json', `${JSON.stringify(desktopReceipt, null, 2)}\n`)
      const unifiedPath = join(dir, 'unified.json')

      let desktopRuns = 0
      const first = await orchestrateUnifiedRelease({
        mode: 'apply',
        version,
        source: { commit, branch: 'main' },
        platforms: ['desktop'],
        receiptPath: unifiedPath,
        runners: {
          desktop: ({ identity }) => {
            desktopRuns++
            const adapted = adaptDesktopDeliveryReceipt(desktopReceipt, identity, { subReceiptPath: desktopReceiptPath })
            return {
              outcome: adapted.outcome === 'reused' ? 'succeeded' : adapted.outcome,
              artifacts: adapted.artifacts,
              store: adapted.store,
              subReceiptPath: adapted.subReceiptPath,
              subReceiptSha256: adapted.subReceiptSha256,
              error: adapted.error,
              warnings: adapted.warnings,
            }
          },
        },
      })
      expect(first.status).toBe('succeeded')
      expect(desktopRuns).toBe(1)
      expect(first.platforms[0]!.artifacts.map(a => a.kind)).toEqual(['bundle', 'dmg', 'msi', 'deb'])

      const verified = verifyUnifiedReleaseReceipt(first, { verifyArtifactsOnDisk: true, expectedCommit: commit, expectedVersion: version })
      expect(verified.valid).toBe(true)
      expect(verified.verifiedArtifacts).toBe(4)

      // Idempotent second run reuses the desktop job & verifies the .app tree digest on disk!
      const second = await orchestrateUnifiedRelease({
        mode: 'apply',
        version,
        source: { commit, branch: 'main' },
        platforms: ['desktop'],
        receiptPath: unifiedPath,
        runners: {
          desktop: () => {
            desktopRuns++
            throw new Error('Should have been reused')
          },
        },
      })
      expect(second.status).toBe('succeeded')
      expect(second.platforms[0]!.outcome).toBe('reused')
      expect(desktopRuns).toBe(1)

      // Mutating a file inside the .app bundle invalidates on-disk receipt verification.
      writeFileSync(bin, '#!/bin/sh\necho tampered\n', 'utf8')
      const tamperedCheck = verifyUnifiedReleaseReceipt(first, { verifyArtifactsOnDisk: true })
      expect(tamperedCheck.valid).toBe(false)
      expect(tamperedCheck.errors.some(e => e.includes('artifact SHA-256 mismatch'))).toBe(true)

      // Tampering with desktop receipt contents or passing wrong commit is refused by adapter.
      const wrongIdentity = computeReleaseIdentity({ version, source: { commit: '1111111111111111111111111111111111111111' } })
      const mismatched = adaptDesktopDeliveryReceipt(desktopReceipt, wrongIdentity)
      expect(mismatched.outcome).toBe('failed')
      expect(mismatched.error).toContain('does not match release identity commit')

      const forgedReceipt: DesktopDistributionReceipt = { ...desktopReceipt, status: 'verified' }
      const forged = adaptDesktopDeliveryReceipt(forgedReceipt, first.identity)
      expect(forged.outcome).toBe('failed')
      expect(forged.error).toContain('receiptSha256 does not match')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
