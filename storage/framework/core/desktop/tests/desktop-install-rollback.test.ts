import type { DesktopUpdateManifest } from '../src/updater'
import type { RunUpdateCommand } from '../src/update-install'
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  computePathDigest,
  createDesktopUpdater,
  replaceAppImageWithVerification,
  signtoolVerifyArgs,
  signUpdateManifest,
  swapMacosBundleWithVerification,
  verifyAndInstallDesktopUpdate,
  generateUpdateKeypair,
} from '../src'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeFakeMacosBundle(parent: string, name: string, version: string, extraFile?: string): string {
  const appDir = join(parent, name)
  mkdirSync(join(appDir, 'Contents', 'MacOS'), { recursive: true })
  mkdirSync(join(appDir, 'Contents', 'Resources'), { recursive: true })
  writeFileSync(join(appDir, 'Contents', 'Info.plist'), `<plist><string>${version}</string></plist>\n`)
  const bin = join(appDir, 'Contents', 'MacOS', 'Game')
  writeFileSync(bin, `#!/bin/sh\necho "version=${version}"\n`)
  chmodSync(bin, 0o755)
  symlinkSync('MacOS/Game', join(appDir, 'Contents', 'CurrentBin'))
  if (extraFile)
    writeFileSync(join(appDir, 'Contents', 'Resources', extraFile), `payload-${version}\n`)
  return appDir
}

function makeSignedCodesignRunner(identities: Record<string, { teamId: string, identifier: string, valid?: boolean }>): RunUpdateCommand {
  return (command) => {
    const target = command[command.length - 1] ?? ''
    const match = Object.entries(identities).find(([key]) => target.includes(key))?.[1]
      ?? { teamId: '3JJRNQW6B7', identifier: 'com.stacksjs.game', valid: true }
    if (command[0] === 'codesign' && command.includes('--verify')) {
      return match.valid === false
        ? { exitCode: 1, stdout: '', stderr: 'code object is not signed at all' }
        : { exitCode: 0, stdout: '', stderr: `${target}: valid on disk` }
    }
    if (command[0] === 'codesign' && command.includes('-dv')) {
      return {
        exitCode: 0,
        stdout: '',
        stderr: `Identifier=${match.identifier}\nTeamIdentifier=${match.teamId}\n`,
      }
    }
    return { exitCode: 0, stdout: '', stderr: '' }
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('desktop verified install and rollback (stacksjs/stacks#2059)', () => {
  test('computePathDigest is deterministic across files and .app directory trees', () => {
    const dir = makeTempDir('stacks-digest-')
    const a = makeFakeMacosBundle(join(dir, 'one'), 'Settlers.app', '1.0.0', 'map.bin')
    const b = makeFakeMacosBundle(join(dir, 'two'), 'Settlers.app', '1.0.0', 'map.bin')
    const c = makeFakeMacosBundle(join(dir, 'three'), 'Settlers.app', '1.0.1', 'map.bin')

    expect(computePathDigest(a)).toBe(computePathDigest(b))
    expect(computePathDigest(a)).not.toBe(computePathDigest(c))
  })

  test('macOS bundle update commits cleanly when post-install verification passes and cleans up scratch', async () => {
    const dir = makeTempDir('stacks-macos-ok-')
    const bundle = makeFakeMacosBundle(dir, 'Settlers.app', '1.0.0')
    const archive = join(dir, 'Settlers-1.1.0-arm64.zip')
    writeFileSync(archive, 'fake-zip-v1.1.0')
    const beforeDigest = computePathDigest(bundle)

    const verifiedPaths: string[] = []
    const result = await swapMacosBundleWithVerification({
      archive,
      bundle,
      run: makeSignedCodesignRunner({}),
      extract: (_src, into) => {
        makeFakeMacosBundle(into, 'Settlers.app', '1.1.0', 'riverlands.pak')
      },
      verifyInstalled: async (installedPath, ctx) => {
        verifiedPaths.push(installedPath)
        expect(ctx.kind).toBe('macos-bundle')
        expect(ctx.previousBackupPath).toBeDefined()
        expect(readFileSync(join(installedPath, 'Contents', 'Info.plist'), 'utf8')).toContain('1.1.0')
      },
    })

    expect(result.rolledBack).toBe(false)
    expect(result.cancelled).toBe(false)
    expect(result.previousDigest).toBe(beforeDigest)
    expect(result.installedDigest).toBe(computePathDigest(bundle))
    expect(result.installedDigest).not.toBe(beforeDigest)
    expect(verifiedPaths).toEqual([bundle])
    expect(result.steps.map(s => `${s.name}:${s.status}`)).toEqual([
      'snapshot-previous:passed',
      'extract-update:passed',
      'verify-signature:passed',
      'swap-bundle:passed',
      'verify-installed:passed',
    ])
    // Only the bundle and the input archive remain; zero .previous / .update / .failed leftovers.
    expect(readdirSync(dir).sort()).toEqual(['Settlers-1.1.0-arm64.zip', 'Settlers.app'])
  })

  test('macOS bundle update rolls back byte-for-byte when post-install launch verification fails', async () => {
    const dir = makeTempDir('stacks-macos-rb-')
    const bundle = makeFakeMacosBundle(dir, 'Settlers.app', '1.0.0', 'original.dat')
    const archive = join(dir, 'Settlers-1.1.0-arm64.zip')
    writeFileSync(archive, 'fake-zip-v1.1.0-bad')
    const beforeDigest = computePathDigest(bundle)

    const result = await verifyAndInstallDesktopUpdate({
      staged: archive,
      manifest: { version: '1.1.0', url: 'https://releases.stacksjs.com/Settlers-1.1.0-arm64.zip' },
      installation: { kind: 'macos-bundle', path: bundle, executable: join(bundle, 'Contents/MacOS/Game') },
      run: makeSignedCodesignRunner({}),
      extract: (_src, into) => {
        makeFakeMacosBundle(into, 'Settlers.app', '1.1.0', 'corrupt.dat')
      },
      verifyInstalled: async () => {
        throw new Error('New bundle crashed during launch smoke probe (exit 139)')
      },
    })

    expect(result.status).toBe('rolled-back')
    expect(result.rolledBack).toBe(true)
    expect(result.error).toContain('exit 139')
    expect(result.previousDigest).toBe(beforeDigest)
    expect(result.restoredDigest).toBe(beforeDigest)
    expect(computePathDigest(bundle)).toBe(beforeDigest)
    expect(readFileSync(join(bundle, 'Contents', 'Info.plist'), 'utf8')).toContain('1.0.0')
    expect(result.steps.map(s => `${s.name}:${s.status}`)).toEqual([
      'snapshot-previous:passed',
      'extract-update:passed',
      'verify-signature:passed',
      'swap-bundle:passed',
      'verify-installed:failed',
      'rollback-bundle:rolled-back',
    ])
    expect(readdirSync(dir).sort()).toEqual(['Settlers-1.1.0-arm64.zip', 'Settlers.app'])
  })

  test('macOS bundle update honours AbortSignal cancellation before swap and during verification', async () => {
    const dir = makeTempDir('stacks-macos-cancel-')
    const bundle = makeFakeMacosBundle(dir, 'Settlers.app', '1.0.0')
    const archive = join(dir, 'Settlers-1.1.0-arm64.zip')
    writeFileSync(archive, 'fake-zip')
    const beforeDigest = computePathDigest(bundle)

    // Pre-aborted signal returns cancelled without extracting or modifying bundle.
    const preAborted = new AbortController()
    preAborted.abort()
    const preResult = await verifyAndInstallDesktopUpdate({
      staged: archive,
      manifest: { version: '1.1.0', url: 'https://releases.stacksjs.com/Settlers-1.1.0-arm64.zip' },
      installation: { kind: 'macos-bundle', path: bundle, executable: join(bundle, 'Contents/MacOS/Game') },
      signal: preAborted.signal,
    })
    expect(preResult.status).toBe('cancelled')
    expect(computePathDigest(bundle)).toBe(beforeDigest)

    // Aborted mid-verification triggers byte-identical rollback and cleans up scratch.
    const midAbort = new AbortController()
    const midResult = await swapMacosBundleWithVerification({
      archive,
      bundle,
      run: makeSignedCodesignRunner({}),
      extract: (_src, into) => {
        makeFakeMacosBundle(into, 'Settlers.app', '1.1.0')
      },
      signal: midAbort.signal,
      verifyInstalled: async () => {
        midAbort.abort()
      },
    })
    expect(midResult.rolledBack).toBe(true)
    expect(midResult.cancelled).toBe(true)
    expect(midResult.restoredDigest).toBe(beforeDigest)
    expect(computePathDigest(bundle)).toBe(beforeDigest)
    expect(readdirSync(dir).sort()).toEqual(['Settlers-1.1.0-arm64.zip', 'Settlers.app'])
  })

  test('macOS bundle update refuses mismatched signing team before touching running bundle', async () => {
    const dir = makeTempDir('stacks-macos-mismatch-')
    const bundle = makeFakeMacosBundle(dir, 'Settlers.app', '1.0.0')
    const archive = join(dir, 'Settlers-1.1.0-arm64.zip')
    writeFileSync(archive, 'fake-zip')
    const beforeDigest = computePathDigest(bundle)

    await expect(swapMacosBundleWithVerification({
      archive,
      bundle,
      run: makeSignedCodesignRunner({
        '.update-': { teamId: 'EVILTEAM99', identifier: 'com.stacksjs.game', valid: true },
        'Settlers.app': { teamId: '3JJRNQW6B7', identifier: 'com.stacksjs.game', valid: true },
      }),
      extract: (_src, into) => {
        makeFakeMacosBundle(into, 'Settlers.app', '1.1.0')
      },
    })).rejects.toThrow(/EVILTEAM99.*3JJRNQW6B7/)

    expect(computePathDigest(bundle)).toBe(beforeDigest)
    expect(readdirSync(dir).sort()).toEqual(['Settlers-1.1.0-arm64.zip', 'Settlers.app'])
  })

  test('Linux AppImage update verifies, sets executable mode, and rolls back byte-for-byte on failure', async () => {
    const dir = makeTempDir('stacks-linux-appimage-')
    const appImage = join(dir, 'Settlers.AppImage')
    const stagedBad = join(dir, 'staged-bad.AppImage')
    const stagedGood = join(dir, 'staged-good.AppImage')
    writeFileSync(appImage, '#!/bin/sh\necho v1.0.0\n')
    chmodSync(appImage, 0o755)
    writeFileSync(stagedBad, '#!/bin/sh\nexit 1\n')
    writeFileSync(stagedGood, '#!/bin/sh\necho v1.1.0\n')
    const beforeDigest = computePathDigest(appImage)

    // Failing verification rolls back to exact previous bytes and permissions.
    const failed = await replaceAppImageWithVerification({
      staged: stagedBad,
      appImage,
      verifyInstalled: async () => {
        throw new Error('AppImage health check exited 1')
      },
    })
    expect(failed.rolledBack).toBe(true)
    expect(failed.restoredDigest).toBe(beforeDigest)
    expect(computePathDigest(appImage)).toBe(beforeDigest)
    expect(statSync(appImage).mode & 0o111).toBeGreaterThan(0)

    // Passing verification commits the new AppImage and cleans up backup/temp files.
    const ok = await verifyAndInstallDesktopUpdate({
      staged: stagedGood,
      manifest: { version: '1.1.0', url: 'https://releases.stacksjs.com/Settlers-1.1.0-x64.AppImage' },
      installation: { kind: 'linux-appimage', path: appImage, executable: appImage },
      verifyInstalled: async (installedPath) => {
        expect(readFileSync(installedPath, 'utf8')).toContain('v1.1.0')
      },
      spawn: () => {},
    })
    expect(ok.status).toBe('installed')
    expect(ok.rolledBack).toBe(false)
    expect(ok.installedDigest).toBe(computePathDigest(stagedGood))
    expect(statSync(appImage).mode & 0o111).toBeGreaterThan(0)
    expect(readdirSync(dir).sort()).toEqual(['Settlers.AppImage', 'staged-bad.AppImage', 'staged-good.AppImage'])
  })

  test('Windows MSI update enforces Authenticode trust fail-closed and generates signtool verify arguments', async () => {
    expect(signtoolVerifyArgs('C:\\releases\\Settlers.msi')).toEqual(['signtool.exe', 'verify', '/pa', '/v', 'C:\\releases\\Settlers.msi'])

    const dir = makeTempDir('stacks-win-msi-')
    const msi = join(dir, 'Settlers-1.1.0-x64.msi')
    writeFileSync(msi, 'fake-msi-payload')
    const spawned: string[][] = []

    const validRun: RunUpdateCommand = () => ({
      exitCode: 0,
      stdout: 'Valid\nCN=Stacks Corp, O=Stacks Corp, C=US\n',
      stderr: '',
    })

    const result = await verifyAndInstallDesktopUpdate({
      staged: msi,
      manifest: { version: '1.1.0', url: 'https://releases.stacksjs.com/Settlers-1.1.0-x64.msi' },
      installation: { kind: 'windows-msi', executable: 'C:\\Program Files\\Settlers\\Settlers.exe' },
      run: validRun,
      spawn: cmd => spawned.push(cmd),
      pid: 4321,
    })
    expect(result.status).toBe('installing')
    expect(result.installedDigest).toBe(computePathDigest(msi))
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.join(' ')).toContain('msiexec /i')

    const mismatchedRun: RunUpdateCommand = (_cmd, opts) => {
      const target = opts?.env?.STACKS_SIGNER_FILE ?? ''
      return target.endsWith('.exe')
        ? { exitCode: 0, stdout: 'Valid\nCN=Stacks Corp\n', stderr: '' }
        : { exitCode: 0, stdout: 'Valid\nCN=Untrusted Publisher\n', stderr: '' }
    }

    await expect(verifyAndInstallDesktopUpdate({
      staged: msi,
      manifest: { version: '1.1.0', url: 'https://releases.stacksjs.com/Settlers-1.1.0-x64.msi' },
      installation: { kind: 'windows-msi', executable: 'C:\\Program Files\\Settlers\\Settlers.exe' },
      run: mismatchedRun,
      spawn: () => {},
      pid: 4321,
    })).rejects.toThrow(/Untrusted Publisher/)
  })

  test('createDesktopUpdater rolls back and reports error when verifyInstalled rejects a staged AppImage update', async () => {
    const dir = makeTempDir('stacks-updater-e2e-')
    const updatesDir = join(dir, 'updates')
    const appImage = join(dir, 'Settlers.AppImage')
    writeFileSync(appImage, '#!/bin/sh\necho original-v1.0.0\n')
    chmodSync(appImage, 0o755)
    const beforeDigest = computePathDigest(appImage)

    const payload = Buffer.from('#!/bin/sh\necho broken-v1.1.0\n')
    const pair = generateUpdateKeypair('release-2026')
    const manifest: DesktopUpdateManifest = signUpdateManifest({
      version: '1.1.0',
      platform: 'linux',
      architecture: 'x64',
      url: 'https://updates.stacksjs.com/Settlers-1.1.0-x64.AppImage',
      sha256: computePathDigest(writeTempPayload(dir, payload)),
      size: payload.byteLength,
      publishedAt: '2026-12-18T00:00:00.000Z',
      sourceRevision: '0123456789abcdef0123456789abcdef01234567',
    }, pair.privateKey, pair.keyId)

    const fetcher = async (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('.AppImage'))
        return new Response(payload, { status: 200 })
      return new Response(JSON.stringify(manifest), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    const updater = createDesktopUpdater({
      currentVersion: '1.0.0',
      feedUrl: 'https://updates.stacksjs.com/feed',
      trustedKeys: { [pair.keyId]: pair.publicKey },
      updatesDir,
      target: { platform: 'linux', architecture: 'x64' },
      installation: { kind: 'linux-appimage', path: appImage, executable: appImage },
      fetcher,
      verifyInstalled: async () => {
        throw new Error('Smoke check failed: renderer did not report ready')
      },
    })

    const checked = await updater.check()
    expect(checked.state).toBe('available')

    const installed = await updater.install()
    expect(installed.state).toBe('error')
    expect(installed.error).toContain('renderer did not report ready')
    // Original AppImage is preserved byte-for-byte on disk after rollback.
    expect(computePathDigest(appImage)).toBe(beforeDigest)
  })
})

function writeTempPayload(dir: string, payload: Buffer): string {
  const file = join(dir, 'payload-for-hash.bin')
  writeFileSync(file, payload)
  return file
}

test('an interrupted AppImage install keeps earlier recovery files even if staging fails', async () => {
  const dir = makeTempDir('stacks-recovery-')
  const appImage = join(dir, 'Game.AppImage')
  writeFileSync(appImage, 'running')
  for (const label of ['previous', 'failed', 'update'])
    writeFileSync(`${appImage}.${label}-${process.pid}`, label)

  await expect(replaceAppImageWithVerification({ appImage, staged: join(dir, 'missing') })).rejects.toThrow()
  for (const label of ['previous', 'failed', 'update'])
    expect(readFileSync(`${appImage}.${label}-${process.pid}`, 'utf8')).toBe(label)
})

test('another installer cannot replace an AppImage while its smoke check is pending', async () => {
  const dir = makeTempDir('stacks-overlap-')
  const appImage = join(dir, 'Game.AppImage')
  const staged = join(dir, 'next')
  writeFileSync(appImage, 'original')
  writeFileSync(staged, 'candidate')
  const gate = Promise.withResolvers<void>()
  const pending = replaceAppImageWithVerification({ appImage, staged, verifyInstalled: () => gate.promise })
  try {
    await expect(replaceAppImageWithVerification({ appImage, staged })).rejects.toThrow('in progress')
    const alias = join(dir, 'alias')
    symlinkSync(dir, alias, 'dir')
    await expect(replaceAppImageWithVerification({ appImage: join(alias, 'Game.AppImage'), staged })).rejects.toThrow('in progress')
  }
  finally {
    gate.reject(new Error('smoke check failed'))
    await pending
  }
  expect(readFileSync(appImage, 'utf8')).toBe('original')
  expect((await replaceAppImageWithVerification({ appImage, staged })).rolledBack).toBe(false)
})

test('a smoke check that leaves no application behind restores the previous install', async () => {
  const dir = makeTempDir('stacks-missing-candidate-')
  const bundle = makeFakeMacosBundle(dir, 'Game.app', '1.0.0')
  const original = computePathDigest(bundle)
  const result = await swapMacosBundleWithVerification({
    bundle,
    archive: 'fixture.zip',
    run: makeSignedCodesignRunner({}),
    extract: (archive, into) => { makeFakeMacosBundle(into, 'Game.app', '1.1.0') },
    verifyInstalled: path => rmSync(path, { recursive: true }),
  })
  expect(result.rolledBack).toBe(true)
  expect(computePathDigest(bundle)).toBe(original)
})

test('cancellation during a successful Windows preflight prevents launching the MSI', async () => {
  const controller = new AbortController()
  const staged = join(makeTempDir('stacks-msi-cancel-'), 'update.msi')
  writeFileSync(staged, 'fixture')
  const commands: string[][] = []
  const result = await verifyAndInstallDesktopUpdate({
    staged,
    manifest: { version: '2.0.0', url: 'https://example.test/update.msi' },
    installation: { kind: 'windows-msi', executable: 'Game.exe' },
    signal: controller.signal,
    run: () => ({ exitCode: 0, stdout: 'Valid\nCN=Example\n', stderr: '' }),
    spawn: command => commands.push(command),
    verifyInstalled: () => controller.abort(),
  })
  expect(commands).toEqual([])
  expect(result).toMatchObject({ status: 'cancelled', rolledBack: false })
})

test('AppImage rollback preserves the original executable mode', async () => {
  const dir = makeTempDir('stacks-mode-')
  const appImage = join(dir, 'Game.AppImage')
  const staged = join(dir, 'update')
  writeFileSync(appImage, 'old', { mode: 0o700 })
  writeFileSync(staged, 'next')
  await replaceAppImageWithVerification({
    appImage,
    staged,
    verifyInstalled: () => { throw new Error('failed') },
  })
  expect(statSync(appImage).mode & 0o777).toBe(0o700)
})

test.each(['permissions', 'directory', 'symlink'])('AppImage verification rejects a broken executable after a change to %s', async (change) => {
  const dir = makeTempDir('stacks-verify-')
  const appImage = join(dir, 'Game.AppImage')
  const staged = join(dir, 'next')
  writeFileSync(appImage, 'original', { mode: 0o700 })
  writeFileSync(staged, 'candidate', { mode: 0o755 })
  const result = await replaceAppImageWithVerification({
    appImage,
    staged,
    verifyInstalled: (path) => {
      if (change === 'permissions')
        return chmodSync(path, 0o644)
      rmSync(path)
      if (change === 'directory')
        mkdirSync(path)
      else
        symlinkSync(staged, path)
    },
  })
  expect(result.rolledBack).toBe(true)
  expect(readFileSync(appImage, 'utf8')).toBe('original')
  expect(statSync(appImage).mode & 0o777).toBe(0o700)
})
