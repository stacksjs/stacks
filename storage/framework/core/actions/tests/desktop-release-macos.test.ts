import type { UpdateStore } from '@stacksjs/desktop-build'
import { afterEach, describe, expect, test } from 'bun:test'
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkForDesktopUpdate, generateUpdateKeypair, macosReleasePlan, serveUpdateFeed, verifyUpdateManifestSignature } from '@stacksjs/desktop-build'
import { assertReleasable, publishPlannedReleases, publishStagedDesktopRelease, releaseSigningKey, releaseStore, stageDesktopRelease } from '../src/build/desktop-release-shared'
import { craftSupportsUpdater } from '../src/build/macos-native'
import { DEFAULT_DMG_FORMAT, imageDmg, resolveDmgFormat } from '../src/build/notarize'

/**
 * The publishing half of `buddy release:desktop` for a native macOS app:
 * which Craft can build its updater, which key signs, what refuses a release
 * before anything is uploaded, and what lands on the disk. The signing,
 * notarizing and imaging are Apple's tools and are not run here; the artifacts
 * are stand-in files, published through the same code a real release uses.
 */

const scratch: string[] = []
function temporary(): string {
  const directory = mkdtempSync(join(tmpdir(), 'stacks-macos-release-'))
  scratch.push(directory)
  return directory
}
afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const keys = generateUpdateKeypair()
const updates = { feedUrl: 'https://library.example.com/api/updates', publicKeys: { main: keys.publicKey } }

function memoryStore(): UpdateStore & { files: Map<string, string | Uint8Array> } {
  const files = new Map<string, string | Uint8Array>()
  return {
    files,
    read: async key => (typeof files.get(key) === 'string' ? files.get(key) as string : null),
    write: async (key, contents) => { files.set(key, contents) },
    publicUrl: async key => `https://cdn.example.com/${key}`,
    open: async (key) => {
      const stored = files.get(key)
      if (stored === undefined) return null
      const bytes = typeof stored === 'string' ? new TextEncoder().encode(stored) : stored
      return { size: bytes.byteLength, stream: async () => new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(bytes); controller.close() },
      }) }
    },
  }
}

describe('retaining and publishing the same desktop release', () => {
  const version = '1.4.0'
  const sourceRevision = 'b'.repeat(40)
  const prefix = 'desktop-updates'
  const folder = `${prefix}/stable/darwin-arm64`
  const updateKey = `${folder}/${version}/Library-${version}-arm64.zip`
  const diskKey = `${folder}/${version}/Library-${version}-arm64.dmg`
  const manifestKey = `${folder}/latest.json`
  const recordKey = `${prefix}/stable/release.json`

  async function checkpoint() {
    const root = temporary()
    const plan = macosReleasePlan({ output: root, appName: 'Library', version, architecture: 'arm64' })
    mkdirSync(plan.staged, { recursive: true })
    writeFileSync(plan.update, 'notarized update')
    writeFileSync(plan.dmg, 'notarized installer')
    const store = memoryStore()
    const options = { store, updates, channel: 'stable', prefix, dryRun: false, appName: 'Library', version, sourceRevision, releaseDir: join(root, 'release') }
    await stageDesktopRelease({ ...options, planned: [{ target: plan.target, directory: plan.staged, update: plan.update, downloads: [plan.dmg] }], privateKey: keys.privateKey, keyId: 'main' })
    expect(store.files.size).toBe(0)
    const restored = temporary()
    cpSync(options.releaseDir, restored, { recursive: true })
    rmSync(root, { recursive: true, force: true })
    return { store, options: { ...options, releaseDir: restored }, restored }
  }

  for (const failOn of [manifestKey, recordKey]) {
    test(`resumes from a different checkout after failure when writing ${failOn.split('/').at(-1)}`, async () => {
      const { store, options, restored } = await checkpoint()
      const manifest = readFileSync(join(restored, 'darwin-arm64', 'latest.json'), 'utf8')
      const interrupted = { ...store, write: async (key: string, bytes: string | Uint8Array) => {
        if (key === failOn) throw new Error('Publication interrupted')
        await store.write(key, bytes)
      } }
      await expect(publishStagedDesktopRelease({ ...options, store: interrupted })).rejects.toThrow('Publication interrupted')
      expect(store.files.has(updateKey)).toBe(true)
      expect(store.files.has(diskKey)).toBe(true)
      const writes: string[] = []
      const retry = { ...store, write: async (key: string, bytes: string | Uint8Array) => {
        writes.push(key)
        await store.write(key, bytes)
      } }
      await publishStagedDesktopRelease({ ...options, store: retry })
      expect(await store.read(manifestKey)).toBe(manifest)
      expect(writes).toEqual(failOn === manifestKey ? [manifestKey, recordKey] : [recordKey])
      writes.length = 0
      await publishStagedDesktopRelease({ ...options, store: retry })
      expect(writes).toEqual([])
    })
  }

  test('rejects an altered checkpoint, a different source revision, and an equal-length altered installer', async () => {
    const { store, options, restored } = await checkpoint()
    await expect(publishStagedDesktopRelease({ ...options, sourceRevision: 'a'.repeat(40) })).rejects.toThrow('source revision')
    const indexPath = join(restored, 'release-index.json')
    const original = readFileSync(indexPath, 'utf8')
    const envelope = JSON.parse(original)
    writeFileSync(indexPath, JSON.stringify({ ...envelope, index: envelope.index.replace('Library', 'Example') }))
    await expect(publishStagedDesktopRelease(options)).rejects.toThrow('index signature verification failed')
    writeFileSync(indexPath, original)
    writeFileSync(join(restored, 'darwin-arm64', diskKey.split('/').at(-1)!), 'notarized Installer')
    await expect(publishStagedDesktopRelease(options)).rejects.toThrow('staged SHA-256')
    expect(store.files.size).toBe(0)
  })

  test('rejects a conflicting remote package and a newer feed before uploading', async () => {
    const { store, options, restored } = await checkpoint()
    const manifest = readFileSync(join(restored, 'darwin-arm64', 'latest.json'), 'utf8')
    await store.write(diskKey, new TextEncoder().encode('notarized Installer'))
    await expect(publishStagedDesktopRelease(options)).rejects.toThrow('different artifact already exists')
    expect([...store.files.keys()]).toEqual([diskKey])
    store.files.clear()
    await store.write(manifestKey, manifest.replace('"1.4.0"', '"1.5.0"'))
    await expect(publishStagedDesktopRelease(options)).rejects.toThrow('already serves a newer version')
    expect([...store.files.keys()]).toEqual([manifestKey])
  })
})

describe('craftSupportsUpdater', () => {
  test('recognises the option in source and once minified', () => {
    expect(craftSupportsUpdater('const updater = options.updater ? ["-D", "CRAFT_UPDATER"] : []')).toBe(true)
    expect(craftSupportsUpdater('e.updater&&t.push("-D","CRAFT_UPDATER")')).toBe(true)
    expect(craftSupportsUpdater('const { outdir, webkit, updater } = options')).toBe(true)
  })

  test('a Craft that only mentions an updater in a comment, or takes webkit alone, does not count', () => {
    expect(craftSupportsUpdater('/** The host has no updater. */ const web = options.webkit ? [] : []')).toBe(false)
  })
})

describe('the key a release signs with', () => {
  test('is the private half of a key the app trusts, named by its id', () => {
    expect(releaseSigningKey({ ...updates, publicKeys: { old: generateUpdateKeypair().publicKey, main: keys.publicKey } }, 'macos.updates', keys.privateKey)).toEqual({ privateKey: keys.privateKey, keyId: 'main' })
  })

  test('a missing key and a key the app does not trust are both refused, naming the section', () => {
    expect(() => releaseSigningKey(updates, 'macos.updates', '')).toThrow(/DESKTOP_UPDATE_PRIVATE_KEY is not set/)
    expect(() => releaseSigningKey(updates, 'macos.updates', generateUpdateKeypair().privateKey)).toThrow(/does not match any key in macos\.updates\.publicKeys/)
  })
})

describe('what refuses a release before it is made', () => {
  const destination = (store: UpdateStore, overrides: Partial<typeof updates> = {}) => ({ store, updates: { ...updates, ...overrides }, channel: 'stable', prefix: 'desktop-updates', dryRun: false })

  test('a feed on this machine: no installed app could download from it', async () => {
    await expect(assertReleasable(destination(memoryStore(), { feedUrl: 'http://127.0.0.1:3000/api/updates' }), 'macos.updates', 'darwin-arm64', '1.4.0', 'Library-1.4.0-arm64.zip')).rejects.toThrow(/darwin-arm64: .*on this machine.*Set macos\.updates\.feedUrl/)
  })

  test('a version the feed already serves, or an older one', async () => {
    const store = memoryStore()
    const root = temporary()
    const plan = macosReleasePlan({ output: root, appName: 'Library', version: '1.4.0', architecture: 'arm64' })
    mkdirSync(plan.staged, { recursive: true })
    writeFileSync(plan.update, 'the app')
    writeFileSync(plan.dmg, 'the image')
    await publishPlannedReleases({ ...destination(store), planned: [{ target: plan.target, directory: plan.staged, update: plan.update, downloads: [plan.dmg] }], appName: 'Library', version: '1.4.0', sourceRevision: 'a'.repeat(40), privateKey: keys.privateKey, keyId: 'main', releaseDir: join(root, 'release') })
    await expect(assertReleasable(destination(store), 'macos.updates', 'darwin-arm64', '1.4.0', 'Library-1.4.0-arm64.zip')).rejects.toThrow(/1\.4\.0 is already published/)
    await expect(assertReleasable(destination(store), 'macos.updates', 'darwin-arm64', '1.3.9', 'Library-1.3.9-arm64.zip')).rejects.toThrow(/newer than 1\.3\.9/)
    await expect(assertReleasable(destination(store), 'macos.updates', 'darwin-arm64', '1.5.0', 'Library-1.5.0-arm64.zip')).resolves.toBeUndefined()
    // Another architecture has its own manifest.
    await expect(assertReleasable(destination(store), 'macos.updates', 'darwin-x64', '1.4.0', 'Library-1.4.0-x64.zip')).resolves.toBeUndefined()
  })
})

describe('publishing a macos release', () => {
  async function release(options: { dryRun?: boolean, channel?: string, notes?: string } = {}) {
    const root = temporary()
    const plan = macosReleasePlan({ output: root, appName: 'Library', version: '1.4.0', architecture: 'arm64' })
    mkdirSync(plan.staged, { recursive: true })
    writeFileSync(plan.update, 'the zipped app')
    writeFileSync(plan.dmg, 'the disk image')
    const store = options.dryRun ? await releaseStore(updates, true) : memoryStore()
    const published = await publishPlannedReleases({
      store, updates, channel: options.channel ?? 'stable', prefix: 'desktop-updates', dryRun: options.dryRun === true,
      planned: [{ target: plan.target, directory: plan.staged, update: plan.update, downloads: [plan.dmg] }],
      appName: 'Library', version: '1.4.0', sourceRevision: 'b'.repeat(40), privateKey: keys.privateKey, keyId: 'main', notes: options.notes, releaseDir: join(root, 'release'),
    })
    return { root, plan, store, published }
  }

  test('lands in the web view layout: the zip and DMG under the version, latest.json and release.json beside them', async () => {
    const { store, published } = await release({ notes: 'Faster search.' })
    expect([...(store as ReturnType<typeof memoryStore>).files.keys()].sort()).toEqual([
      'desktop-updates/stable/darwin-arm64/1.4.0/Library-1.4.0-arm64.dmg',
      'desktop-updates/stable/darwin-arm64/1.4.0/Library-1.4.0-arm64.zip',
      'desktop-updates/stable/darwin-arm64/latest.json',
      'desktop-updates/stable/release.json',
    ])
    const manifest = published[0]!.manifest
    expect(manifest).toMatchObject({ version: '1.4.0', platform: 'darwin', architecture: 'arm64', sourceRevision: 'b'.repeat(40), signingKeyId: 'main', notes: 'Faster search.' })
    expect(manifest.url).toBe('https://library.example.com/api/updates/files/stable/darwin-arm64/1.4.0/Library-1.4.0-arm64.zip')
    expect(manifest.size).toBe('the zipped app'.length)
    expect(() => verifyUpdateManifestSignature(manifest, updates.publicKeys)).not.toThrow()
    const record = JSON.parse(await store.read('desktop-updates/stable/release.json') as string)
    expect(record.targets).toHaveLength(1)
    expect(record.targets[0].update.format).toBe('zip')
    expect(record.targets[0].downloads.map((item: { name: string, format: string }) => [item.name, item.format])).toEqual([['Library-1.4.0-arm64.dmg', 'dmg']])
  })

  test('preserves the signed manifest for every target before the first upload', async () => {
    const root = temporary()
    const planned = (['arm64', 'x64'] as const).map((architecture) => {
      const plan = macosReleasePlan({ output: root, appName: 'Library', version: '1.4.0', architecture })
      mkdirSync(plan.staged, { recursive: true })
      writeFileSync(plan.update, `update ${architecture}`)
      writeFileSync(plan.dmg, `disk image ${architecture}`)
      return { target: plan.target, directory: plan.staged, update: plan.update, downloads: [plan.dmg] }
    })
    const store = memoryStore()
    let checked = false
    const interrupted = { ...store, write: async () => {
      for (const item of planned) {
        const manifest = JSON.parse(readFileSync(join(item.directory, 'latest.json'), 'utf8'))
        verifyUpdateManifestSignature(manifest, updates.publicKeys)
        expect(manifest.sourceRevision).toBe('b'.repeat(40))
      }
      checked = true
      throw new Error('Interrupted before upload')
    } }
    await expect(publishPlannedReleases({
      store: interrupted, updates, channel: 'stable', prefix: 'desktop-updates', dryRun: false,
      planned, appName: 'Library', version: '1.4.0', sourceRevision: 'b'.repeat(40),
      privateKey: keys.privateKey, keyId: 'main', releaseDir: join(root, 'release'),
    })).rejects.toThrow('Interrupted before upload')
    expect(checked).toBe(true)
    expect(store.files.size).toBe(0)
  })

  test('the feed then serves it to an older app, and to no app that already runs it', async () => {
    const { store } = await release()
    const feed = await serveUpdateFeed({ store, platform: 'darwin', architecture: 'arm64', currentVersion: '1.3.0' })
    const offered = await checkForDesktopUpdate({ currentVersion: '1.3.0', manifestUrl: `${updates.feedUrl}/darwin/arm64`, trustedKeys: updates.publicKeys, target: { platform: 'darwin', architecture: 'arm64' }, fetcher: async () => feed })
    expect(offered?.version).toBe('1.4.0')
    expect((await serveUpdateFeed({ store, platform: 'darwin', architecture: 'arm64', currentVersion: '1.4.0' })).status).toBe(204)
    expect((await serveUpdateFeed({ store, platform: 'darwin', architecture: 'x64' })).status).toBe(404)
  })

  test('--channel publishes beside the stable channel, not over it', async () => {
    const { store } = await release({ channel: 'beta' })
    expect([...(store as ReturnType<typeof memoryStore>).files.keys()].every(key => key.startsWith('desktop-updates/beta/'))).toBe(true)
  })

  test('a dry run uploads nothing and leaves the signed manifest and release.json in the release folder', async () => {
    const { root, plan, published } = await release({ dryRun: true })
    const local = JSON.parse(readFileSync(join(plan.staged, 'latest.json'), 'utf8'))
    expect(local).toEqual(published[0]!.manifest)
    expect(() => verifyUpdateManifestSignature(local, updates.publicKeys)).not.toThrow()
    expect(JSON.parse(readFileSync(join(root, 'release/release.json'), 'utf8')).version).toBe('1.4.0')
  })

  test('DMG compression defaults to ULMO (LZMA) and honours explicit or env overrides', () => {
    const previous = process.env.DESKTOP_DMG_FORMAT
    try {
      delete process.env.DESKTOP_DMG_FORMAT
      expect(DEFAULT_DMG_FORMAT).toBe('ULMO')
      expect(resolveDmgFormat()).toBe('ULMO')
      expect(resolveDmgFormat('UDZO')).toBe('UDZO')
      process.env.DESKTOP_DMG_FORMAT = 'ulfo'
      expect(resolveDmgFormat()).toBe('ULFO')
      expect(resolveDmgFormat('UDZO')).toBe('UDZO')
      process.env.DESKTOP_DMG_FORMAT = 'bogus'
      expect(resolveDmgFormat()).toBe('ULMO')
    }
    finally {
      if (previous === undefined) delete process.env.DESKTOP_DMG_FORMAT
      else process.env.DESKTOP_DMG_FORMAT = previous
    }
  })

  // APFS, hdiutil's default, doubles the image of an app with thousands of small files.
  test.skipIf(process.platform !== 'darwin')('the disk image is HFS+ and holds the app beside an Applications link', async () => {
    const staging = temporary()
    mkdirSync(join(staging, 'Small.app/Contents'), { recursive: true })
    writeFileSync(join(staging, 'Small.app/Contents/file'), 'app')
    const output = temporary()
    const dmgPath = join(output, 'Small.dmg')
    await imageDmg({ staging, volumeName: 'Small', dmgPath })

    const mount = join(output, 'mount')
    mkdirSync(mount)
    const attached = Bun.spawnSync(['hdiutil', 'attach', '-nobrowse', '-readonly', '-mountpoint', mount, dmgPath])
    expect(attached.exitCode).toBe(0)
    try {
      expect(attached.stdout.toString()).toContain('Apple_HFS')
      expect(readFileSync(join(mount, 'Small.app/Contents/file'), 'utf8')).toBe('app')
      expect(lstatSync(join(mount, 'Applications')).isSymbolicLink()).toBe(true)
    }
    finally {
      Bun.spawnSync(['hdiutil', 'detach', '-force', mount])
    }
  }, 60_000)
})
