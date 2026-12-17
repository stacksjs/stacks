import type { CommandRunner } from '../src/ios-upload'
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import {
  computePathDigest,
  generateUpdateKeypair,
  signUpdateManifest,
  verifyAndInstallDesktopUpdate,
} from '@stacksjs/desktop-build'
import {
  DesktopDistributionError,
  executeDesktopDistribution,
  formatDesktopDistributionSummary,
  readDesktopDistributionReceipt,
  verifyDesktopDistributionReceipt,
  verifyLinuxDesktopArtifact,
  verifyMacosAppBundle,
  verifyMacosDmg,
  verifyMacosPackage,
  verifyWindowsSignedArtifact,
} from '../src/desktop-distribution'
import { sha256File } from '../src/ios-appstore-delivery'

const tempDirs: string[] = []
const COMMIT = '0123456789abcdef0123456789abcdef01234567'

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeFakeMachO(filePath: string, payload = 'macho-body'): void {
  // 64-bit little-endian Mach-O magic (0xCFFAEDFE big-endian read)
  const magic = Buffer.from([0xCF, 0xFA, 0xED, 0xFE])
  writeFileSync(filePath, Buffer.concat([magic, Buffer.from(payload)]))
  chmodSync(filePath, 0o755)
}

function makeFakeAppBundle(root: string, options: {
  name?: string
  bundleId?: string
  version?: string
  buildNumber?: string
  embeddedProfile?: boolean
  helperBinary?: boolean
} = {}): string {
  const appPath = join(root, `${options.name ?? 'Settlers'}.app`)
  mkdirSync(join(appPath, 'Contents', 'MacOS'), { recursive: true })
  mkdirSync(join(appPath, 'Contents', 'Helpers'), { recursive: true })
  writeFileSync(join(appPath, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>${options.bundleId ?? 'com.stacksjs.settlers'}</string>
  <key>CFBundleShortVersionString</key><string>${options.version ?? '1.2.0'}</string>
  <key>CFBundleVersion</key><string>${options.buildNumber ?? '42'}</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>CFBundleExecutable</key><string>Settlers</string>
</dict></plist>\n`)
  writeFakeMachO(join(appPath, 'Contents', 'MacOS', 'Settlers'), 'main-host')
  if (options.helperBinary !== false)
    writeFakeMachO(join(appPath, 'Contents', 'Helpers', 'craft-runtime'), 'craft-helper')
  if (options.embeddedProfile)
    writeFileSync(join(appPath, 'Contents', 'embedded.provisionprofile'), 'FAKE-PROFILE-BYTES')
  return appPath
}

function makeFakePkg(filePath: string): string {
  writeFileSync(filePath, Buffer.concat([Buffer.from('xar!'), Buffer.from('signed-pkg-payload')]))
  return filePath
}

function makeFakeDmg(filePath: string): string {
  writeFileSync(filePath, Buffer.from('koly-fake-dmg-bytes-1.2.0'))
  return filePath
}

function makeFakeMsi(filePath: string): string {
  const oleHeader = Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1])
  writeFileSync(filePath, Buffer.concat([oleHeader, Buffer.from('msi-installer-data')]))
  return filePath
}

function makeFakeExe(filePath: string): string {
  writeFileSync(filePath, Buffer.concat([Buffer.from('MZ'), Buffer.from('pe-executable-data')]))
  return filePath
}

function makeFakeAppImage(filePath: string, executable = true): string {
  const elf = Buffer.from([0x7F, 0x45, 0x4C, 0x46])
  writeFileSync(filePath, Buffer.concat([elf, Buffer.from('appimage-payload')]))
  chmodSync(filePath, executable ? 0o755 : 0o644)
  return filePath
}

function makeFakeDeb(filePath: string): string {
  writeFileSync(filePath, Buffer.concat([Buffer.from('!<arch>\n'), Buffer.from('debian-binary')]))
  return filePath
}

function makeFakeRpm(filePath: string): string {
  const rpmLead = Buffer.from([0xED, 0xAB, 0xEE, 0xDB])
  writeFileSync(filePath, Buffer.concat([rpmLead, Buffer.from('rpm-payload')]))
  return filePath
}

function makeSigningRunner(options: {
  mode?: 'mas' | 'direct'
  teamId?: string
  bundleId?: string
  sandbox?: boolean
  hardenedRuntime?: boolean
  failNested?: string
  notarized?: boolean
  winValid?: boolean
  winTimestamped?: boolean
  winPublisher?: string
  gpgGood?: boolean
} = {}): CommandRunner {
  const mode = options.mode ?? 'mas'
  const teamId = options.teamId ?? '3JJRNQW6B7'
  const bundleId = options.bundleId ?? 'com.stacksjs.settlers'
  const sandbox = options.sandbox ?? (mode === 'mas')
  const hardened = options.hardenedRuntime ?? true
  const notarized = options.notarized ?? true
  const winValid = options.winValid ?? true
  const winTimestamped = options.winTimestamped ?? true
  const winPublisher = options.winPublisher ?? 'Stacks Corp'
  const gpgGood = options.gpgGood ?? true

  return async (argv) => {
    const cmd = argv[0] ?? ''
    if (cmd === 'codesign' && argv.includes('--verify')) {
      const target = argv[argv.length - 1] ?? ''
      if (options.failNested && target.includes(options.failNested))
        return { code: 1, output: `${target}: code object is not signed at all` }
      return { code: 0, output: `${target}: valid on disk\n${target}: satisfies its Designated Requirement` }
    }
    if (cmd === 'codesign' && argv.includes('-dvv')) {
      const authority = mode === 'mas'
        ? `Apple Distribution: Stacks Corp (${teamId})`
        : `Developer ID Application: Stacks Corp (${teamId})`
      const flags = hardened ? '0x10000(runtime)' : '0x0(none)'
      return {
        code: 0,
        output: [
          `Identifier=${bundleId}`,
          `CodeDirectory v=20500 size=512 flags=${flags} hashes=10+7`,
          `Authority=${authority}`,
          'Authority=Apple Worldwide Developer Relations Certification Authority',
          'Authority=Apple Root CA',
          `TeamIdentifier=${teamId}`,
        ].join('\n'),
      }
    }
    if (cmd === 'codesign' && argv.includes('--entitlements')) {
      return {
        code: 0,
        output: `<?xml version="1.0"?><plist version="1.0"><dict><key>com.apple.security.app-sandbox</key><${sandbox ? 'true' : 'false'}/><key>com.apple.security.network.client</key><true/></dict></plist>`,
      }
    }
    if (cmd === 'pkgutil' && argv.includes('--check-signature')) {
      const installerAuth = mode === 'mas'
        ? `3rd Party Mac Developer Installer: Stacks Corp (${teamId})`
        : `Developer ID Installer: Stacks Corp (${teamId})`
      return {
        code: 0,
        output: `Package "Settlers.pkg":\n   Status: signed by a developer certificate issued by Apple for distribution\n   Certificate Chain:\n    1. ${installerAuth}\n    2. Apple Worldwide Developer Relations Certification Authority\n    3. Apple Root CA`,
      }
    }
    if (cmd === 'xcrun' && argv[1] === 'stapler') {
      return notarized
        ? { code: 0, output: 'The validate action worked!' }
        : { code: 65, output: 'The staple and validate action failed! Error 65.' }
    }
    if (cmd === 'spctl') {
      return notarized
        ? { code: 0, output: 'accepted\nsource=Notarized Developer ID' }
        : { code: 3, output: 'rejected\nsource=Unnotarized Developer ID' }
    }
    if (cmd === 'signtool.exe') {
      if (!winValid)
        return { code: 1, output: 'SignTool Error: No signature found.' }
      return {
        code: 0,
        output: [
          `Signing Certificate Chain:\n    Issued to: ${winPublisher}`,
          ...(winTimestamped ? ['The signature is timestamped: Fri Dec 18 01:00:00 2026', 'Timestamp Verified by: DigiCert Trusted G4 TimeStamping RSA4096 SHA256'] : []),
          'Successfully verified: artifact',
        ].join('\n'),
      }
    }
    if (cmd === 'powershell.exe') {
      if (!winValid)
        return { code: 0, output: 'STATUS=NotSigned\n' }
      return {
        code: 0,
        output: `STATUS=Valid\nSUBJECT=CN=${winPublisher}, O=${winPublisher}, C=US\n${winTimestamped ? 'TIMESTAMP=CN=DigiCert Timestamp 2026\n' : ''}`,
      }
    }
    if (cmd === 'dpkg-deb') {
      return { code: 0, output: 'Package: settlers\nVersion: 1.2.0\nArchitecture: amd64\n' }
    }
    if (cmd === 'rpm' && argv[1] === '-K') {
      return { code: 0, output: 'Settlers.rpm: digests OK' }
    }
    if (cmd === 'rpm' && argv[1] === '-qp') {
      return { code: 0, output: 'settlers|1.2.0|x86_64\n' }
    }
    if (cmd === 'gpg') {
      return gpgGood
        ? { code: 0, output: 'gpg: Good signature from "Stacks Release Signing <release@stacksjs.com>" [ultimate]' }
        : { code: 1, output: 'gpg: BAD signature from "Unknown"' }
    }
    return { code: 0, output: '' }
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('desktop signing, verification, and distribution (stacksjs/stacks#2059)', () => {
  test('verifies Mac App Store .app (nested Mach-O, sandbox, embedded profile) and .pkg installer', async () => {
    const dir = makeTempDir('stacks-dist-mas-')
    const appPath = makeFakeAppBundle(dir, { embeddedProfile: true })
    const pkgPath = makeFakePkg(join(dir, 'Settlers-1.2.0-42.pkg'))
    const run = makeSigningRunner({ mode: 'mas', sandbox: true })

    const appRes = await verifyMacosAppBundle({
      appPath,
      channel: 'mac-app-store',
      expectedBundleId: 'com.stacksjs.settlers',
      expectedVersion: '1.2.0',
      expectedBuildNumber: '42',
      expectedTeamId: '3JJRNQW6B7',
      run,
    })
    expect(appRes.valid).toBe(true)
    expect(appRes.sandboxEnabled).toBe(true)
    expect(appRes.embeddedProfilePresent).toBe(true)
    expect(appRes.nestedBinaries).toHaveLength(2)
    expect(appRes.nestedBinaries.every(b => b.verified)).toBe(true)

    const pkgRes = await verifyMacosPackage({
      packagePath: pkgPath,
      channel: 'mac-app-store',
      expectedTeamId: '3JJRNQW6B7',
      run,
    })
    expect(pkgRes.valid).toBe(true)
    expect(pkgRes.xarHeaderValid).toBe(true)
    expect(pkgRes.signed).toBe(true)
    expect(pkgRes.teamIdentifier).toBe('3JJRNQW6B7')
  })

  test('rejects Mac App Store .app when nested Mach-O is unsigned, sandbox is off, or profile is missing', async () => {
    const dir = makeTempDir('stacks-dist-mas-bad-')
    const appPath = makeFakeAppBundle(dir, { embeddedProfile: false })
    const run = makeSigningRunner({ mode: 'mas', sandbox: false, failNested: 'craft-runtime' })

    const appRes = await verifyMacosAppBundle({
      appPath,
      channel: 'mac-app-store',
      expectedBundleId: 'com.stacksjs.settlers',
      expectedTeamId: '3JJRNQW6B7',
      run,
    })
    expect(appRes.valid).toBe(false)
    expect(appRes.errors.some(e => e.includes('craft-runtime'))).toBe(true)
    expect(appRes.errors.some(e => e.includes('app-sandbox'))).toBe(true)
    expect(appRes.errors.some(e => e.includes('embedded.provisionprofile'))).toBe(true)
  })

  test('verifies direct-notarized macOS .app + .dmg and rejects unstapled or non-hardened builds', async () => {
    const dir = makeTempDir('stacks-dist-direct-')
    const appPath = makeFakeAppBundle(dir)
    const dmgPath = makeFakeDmg(join(dir, 'Settlers-1.2.0-arm64.dmg'))

    const okRun = makeSigningRunner({ mode: 'direct', hardenedRuntime: true, notarized: true })
    const okApp = await verifyMacosAppBundle({ appPath, channel: 'direct-notarized', expectedTeamId: '3JJRNQW6B7', run: okRun })
    const okDmg = await verifyMacosDmg({ dmgPath, expectedTeamId: '3JJRNQW6B7', run: okRun })
    expect(okApp.valid).toBe(true)
    expect(okApp.hardenedRuntime).toBe(true)
    expect(okApp.notarized).toBe(true)
    expect(okDmg.valid).toBe(true)
    expect(okDmg.notarized).toBe(true)

    const badRun = makeSigningRunner({ mode: 'direct', hardenedRuntime: false, notarized: false })
    const badApp = await verifyMacosAppBundle({ appPath, channel: 'direct-notarized', expectedTeamId: '3JJRNQW6B7', run: badRun })
    const badDmg = await verifyMacosDmg({ dmgPath, expectedTeamId: '3JJRNQW6B7', run: badRun })
    expect(badApp.valid).toBe(false)
    expect(badApp.errors.some(e => e.includes('hardened runtime'))).toBe(true)
    expect(badApp.errors.some(e => e.includes('Notarization ticket'))).toBe(true)
    expect(badDmg.valid).toBe(false)
    expect(badDmg.errors.some(e => e.includes('Gatekeeper'))).toBe(true)
  })

  test('verifies Windows .msi and .exe Authenticode signatures (signtool & powershell) and rejects invalid/untimestamped/corrupt', async () => {
    const dir = makeTempDir('stacks-dist-win-')
    const msiPath = makeFakeMsi(join(dir, 'Settlers-1.2.0-x64.msi'))
    const exePath = makeFakeExe(join(dir, 'Settlers.exe'))
    const corruptMsi = join(dir, 'broken.msi')
    writeFileSync(corruptMsi, 'NOT-AN-OLE-FILE')

    const validSigntool = await verifyWindowsSignedArtifact({
      artifactPath: msiPath,
      expectedPublisher: 'Stacks Corp',
      verifier: 'signtool',
      run: makeSigningRunner({ winValid: true, winTimestamped: true, winPublisher: 'Stacks Corp' }),
    })
    expect(validSigntool.valid).toBe(true)
    expect(validSigntool.formatHeaderValid).toBe(true)
    expect(validSigntool.signed).toBe(true)
    expect(validSigntool.timestamped).toBe(true)

    const validPs = await verifyWindowsSignedArtifact({
      artifactPath: exePath,
      expectedPublisher: 'Stacks Corp',
      verifier: 'powershell',
      run: makeSigningRunner({ winValid: true, winTimestamped: true, winPublisher: 'Stacks Corp' }),
    })
    expect(validPs.valid).toBe(true)
    expect(validPs.kind).toBe('exe')

    const noTimestamp = await verifyWindowsSignedArtifact({
      artifactPath: msiPath,
      expectedPublisher: 'Stacks Corp',
      run: makeSigningRunner({ winValid: true, winTimestamped: false }),
    })
    expect(noTimestamp.valid).toBe(false)
    expect(noTimestamp.errors.some(e => e.includes('timestamp'))).toBe(true)

    const unsigned = await verifyWindowsSignedArtifact({
      artifactPath: corruptMsi,
      expectedPublisher: 'Stacks Corp',
      run: makeSigningRunner({ winValid: false }),
    })
    expect(unsigned.valid).toBe(false)
    expect(unsigned.formatHeaderValid).toBe(false)
    expect(unsigned.errors.some(e => e.includes('OLE Compound File'))).toBe(true)
    expect(unsigned.errors.some(e => e.includes('Authenticode verification failed'))).toBe(true)
  })

  test('verifies Linux AppImage, DEB, and RPM artifacts including metadata and detached GPG signatures', async () => {
    const dir = makeTempDir('stacks-dist-linux-')
    const appImage = makeFakeAppImage(join(dir, 'Settlers-1.2.0-x64.AppImage'), true)
    const nonExecAppImage = makeFakeAppImage(join(dir, 'NonExec.AppImage'), false)
    const deb = makeFakeDeb(join(dir, 'Settlers-1.2.0-amd64.deb'))
    const rpm = makeFakeRpm(join(dir, 'Settlers-1.2.0-x86_64.rpm'))
    const sig = join(dir, 'Settlers-1.2.0-x64.AppImage.asc')
    writeFileSync(sig, '-----BEGIN PGP SIGNATURE-----\nFAKE\n-----END PGP SIGNATURE-----\n')

    const run = makeSigningRunner({ gpgGood: true })

    const okAi = await verifyLinuxDesktopArtifact({
      artifactPath: appImage,
      expectedSha256: sha256File(appImage).sha256,
      signaturePath: sig,
      requireGpgSignature: true,
      run,
    })
    expect(okAi.valid).toBe(true)
    expect(okAi.executable).toBe(true)
    expect(okAi.gpgVerified).toBe(true)
    expect(okAi.gpgSigner).toContain('Stacks Release Signing')

    const badAi = await verifyLinuxDesktopArtifact({
      artifactPath: nonExecAppImage,
      signaturePath: sig,
      run: makeSigningRunner({ gpgGood: false }),
    })
    expect(badAi.valid).toBe(false)
    expect(badAi.errors.some(e => e.includes('not marked executable'))).toBe(true)
    expect(badAi.errors.some(e => e.includes('GPG signature verification failed'))).toBe(true)

    const okDeb = await verifyLinuxDesktopArtifact({
      artifactPath: deb,
      expectedVersion: '1.2.0',
      expectedArchitecture: 'amd64',
      inspectMetadata: true,
      run,
    })
    expect(okDeb.valid).toBe(true)
    expect(okDeb.packageName).toBe('settlers')

    const okRpm = await verifyLinuxDesktopArtifact({
      artifactPath: rpm,
      expectedVersion: '1.2.0',
      expectedArchitecture: 'x86_64',
      inspectMetadata: true,
      run,
    })
    expect(okRpm.valid).toBe(true)
    expect(okRpm.packageVersion).toBe('1.2.0')
  })

  test('executeDesktopDistribution produces verifiable multi-platform receipt, reuses idempotently, and detects tampering', async () => {
    const dir = makeTempDir('stacks-dist-full-')
    const appPath = makeFakeAppBundle(dir, { embeddedProfile: true })
    const pkgPath = makeFakePkg(join(dir, 'Settlers-1.2.0-42.pkg'))
    const dmgPath = makeFakeDmg(join(dir, 'Settlers-1.2.0-arm64.dmg'))
    const msiPath = makeFakeMsi(join(dir, 'Settlers-1.2.0-x64.msi'))
    const appImagePath = makeFakeAppImage(join(dir, 'Settlers-1.2.0-x64.AppImage'), true)
    const receiptPath = join(dir, 'receipts', 'desktop-distribution.json')

    // Signed Ed25519 update manifest bound to commit + AppImage SHA-256
    const pair = generateUpdateKeypair('release-2026')
    const aiDigest = sha256File(appImagePath)
    const manifest = signUpdateManifest({
      version: '1.2.0',
      platform: 'linux',
      architecture: 'x64',
      url: 'https://releases.stacksjs.com/Settlers-1.2.0-x64.AppImage',
      sha256: aiDigest.sha256,
      size: aiDigest.bytes,
      publishedAt: '2026-12-18T01:00:00.000Z',
      sourceRevision: COMMIT,
    }, pair.privateKey, pair.keyId)

    // Real rollback lifecycle check on a temp AppImage
    const liveAppImage = makeFakeAppImage(join(dir, 'live.AppImage'), true)
    const stagedUpdate = makeFakeAppImage(join(dir, 'staged-v1.2.0.AppImage'), true)
    writeFileSync(stagedUpdate, Buffer.concat([Buffer.from([0x7F, 0x45, 0x4C, 0x46]), Buffer.from('broken-v1.2.0')]))
    const rollbackEvidence = await verifyAndInstallDesktopUpdate({
      staged: stagedUpdate,
      manifest: { version: '1.2.0', url: manifest.url },
      installation: { kind: 'linux-appimage', path: liveAppImage, executable: liveAppImage },
      verifyInstalled: async () => { throw new Error('simulated post-update launch failure') },
    })
    expect(rollbackEvidence.status).toBe('rolled-back')
    expect(rollbackEvidence.restoredDigest).toBe(rollbackEvidence.previousDigest)

    // Combined runner handles MAS (.app/.pkg) and Direct (.dmg) and Windows/Linux
    let deliverCalls = 0
    const run: CommandRunner = async (argv, opts) => {
      const target = argv[argv.length - 1] ?? ''
      const mode = target.endsWith('.dmg') ? 'direct' : 'mas'
      return makeSigningRunner({ mode, sandbox: true, hardenedRuntime: true, notarized: true })(argv, opts)
    }

    const first = await executeDesktopDistribution({
      mode: 'apply',
      app: { name: 'Settlers', bundleId: 'com.stacksjs.settlers', version: '1.2.0', buildNumber: '42', teamId: '3JJRNQW6B7' },
      source: { commitSha: COMMIT, tag: 'v1.2.0', branch: 'main' },
      macAppStore: {
        appPath,
        packagePath: pkgPath,
        deliver: async ({ mode }) => {
          deliverCalls++
          return { channel: 'mac-app-store', store: 'app-store-connect', state: mode === 'plan' ? 'planned' : 'uploaded', referenceId: 'build-42' }
        },
      },
      macDirect: { dmgPath },
      windows: [{ artifactPath: msiPath, expectedPublisher: 'Stacks Corp' }],
      linux: [{ artifactPath: appImagePath }],
      updateManifests: [{ manifest, trustedKeys: { [pair.keyId]: pair.publicKey }, artifactPath: appImagePath }],
      lifecycle: [rollbackEvidence],
      receiptPath,
      run,
    })

    expect(first.status).toBe('distributed')
    expect(first.reusedFromReceipt).toBe(false)
    expect(first.artifacts).toHaveLength(5)
    expect(deliverCalls).toBe(1)
    expect(formatDesktopDistributionSummary(first)).toContain('DISTRIBUTED')

    const verified = verifyDesktopDistributionReceipt(first, {
      verifyArtifactsOnDisk: true,
      expectedCommit: COMMIT,
      expectedVersion: '1.2.0',
      expectedBundleId: 'com.stacksjs.settlers',
    })
    expect(verified.valid).toBe(true)
    expect(verified.verifiedArtifacts).toBe(5)

    // Second invocation reuses verified receipt idempotently without calling store delivery again!
    const second = await executeDesktopDistribution({
      mode: 'apply',
      app: { name: 'Settlers', bundleId: 'com.stacksjs.settlers', version: '1.2.0', buildNumber: '42', teamId: '3JJRNQW6B7' },
      source: { commitSha: COMMIT, tag: 'v1.2.0', branch: 'main' },
      macAppStore: {
        appPath,
        packagePath: pkgPath,
        deliver: async () => {
          deliverCalls++
          return { channel: 'mac-app-store', store: 'app-store-connect', state: 'uploaded' }
        },
      },
      receiptPath,
      run,
    })
    expect(second.reusedFromReceipt).toBe(true)
    expect(deliverCalls).toBe(1)

    // Tampering with an on-disk artifact breaks verification!
    writeFileSync(dmgPath, 'TAMPERED-DMG')
    const diskCheck = verifyDesktopDistributionReceipt(readDesktopDistributionReceipt(receiptPath)!, { verifyArtifactsOnDisk: true })
    expect(diskCheck.valid).toBe(false)
    expect(diskCheck.errors.some(e => e.includes('SHA-256 mismatch'))).toBe(true)
  })

  test('rejects undecrypted environment secrets and honours AbortSignal cancellation', async () => {
    const dir = makeTempDir('stacks-dist-guards-')
    const msiPath = makeFakeMsi(join(dir, 'Settlers.msi'))

    await expect(executeDesktopDistribution({
      app: { name: 'Settlers', bundleId: 'com.stacksjs.settlers', version: '1.2.0' },
      source: { commitSha: COMMIT },
      env: { DESKTOP_UPDATE_PRIVATE_KEY: 'encrypted:BAAAA-fake-ciphertext' },
      windows: [{ artifactPath: msiPath }],
    })).rejects.toThrow(DesktopDistributionError)

    const controller = new AbortController()
    controller.abort()
    const cancelled = await executeDesktopDistribution({
      app: { name: 'Settlers', bundleId: 'com.stacksjs.settlers', version: '1.2.0' },
      source: { commitSha: COMMIT },
      windows: [{ artifactPath: msiPath }],
      signal: controller.signal,
    })
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.errors.some(e => e.includes('Cancelled'))).toBe(true)
  })

  test.skipIf(process.platform !== 'darwin')('exercises real macOS codesign on host and rejects ad-hoc signed .app for release', async () => {
    const dir = makeTempDir('stacks-dist-native-darwin-')
    const appPath = join(dir, 'NativeCheck.app')
    mkdirSync(join(appPath, 'Contents', 'MacOS'), { recursive: true })
    writeFileSync(join(appPath, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.stacksjs.nativecheck</string>
  <key>CFBundleShortVersionString</key><string>1.0.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>CFBundleExecutable</key><string>NativeCheck</string>
</dict></plist>\n`)
    // Copy a tiny real system Mach-O binary (/usr/bin/true) so real codesign signs an actual Mach-O executable.
    const trueBytes = readFileSync('/usr/bin/true')
    const binPath = join(appPath, 'Contents', 'MacOS', 'NativeCheck')
    writeFileSync(binPath, trueBytes)
    chmodSync(binPath, 0o755)

    const sign = Bun.spawnSync(['codesign', '--force', '--deep', '--sign', '-', appPath], { stdout: 'pipe', stderr: 'pipe' })
    expect(sign.exitCode).toBe(0)

    const result = await verifyMacosAppBundle({
      appPath,
      channel: 'direct-notarized',
      expectedBundleId: 'com.stacksjs.nativecheck',
      expectedVersion: '1.0.0',
      requireNotarized: false,
    })

    // Real codesign verified the Mach-O seal, identified the nested binary, and rejected ad-hoc signing for release!
    expect(result.codesignVerified).toBe(true)
    expect(result.nestedBinaries.length).toBeGreaterThanOrEqual(1)
    expect(result.nestedBinaries[0]!.verified).toBe(true)
    expect(result.treeSha256).toBe(computePathDigest(appPath))
    expect(result.valid).toBe(false)
    expect(result.errors.some(e => e.includes('ad hoc'))).toBe(true)
    expect(result.errors.some(e => e.includes('Developer ID Application'))).toBe(true)
  }, 30_000)
})
