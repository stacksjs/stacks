import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync, gzipSync } from 'node:zlib'
import {
  buildHomeAppLauncher,
  bundleForHomeApp,
  compressHomeAppBundleZstd,
  extractHomeAppBinary,
  HOME_APP_ASSETS,
  HOME_APP_FULL_APP_PRUNED_PACKAGES,
  HOME_APP_PRUNED_PACKAGES,
  HOME_APP_REPO,
  HOME_APP_TAG,
  HOME_APP_VERSION,
  homeAppTarget,
  homeAppTargetFor,
  patchPeSubsystemGui,
  resolveHomeAppRuntime,
  sha256File,
} from '../src/home-app'
import type { HomeAppAsset } from '../src/home-app'
import { staticFileResponse } from '../src/agent'
import { assembleWebviewMacosApp, resolveWebviewDesktop } from '../src/webview-app'
import { renderWebviewEntry } from '../src/webview-launcher'

const tempDirs: string[] = []

function makeTempDir(prefix = 'stacks-home-app-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Build a valid minimal ZIP archive containing a single deflated or stored entry. */
function makeSingleEntryZip(entryName: string, content: Uint8Array, compress = true): Uint8Array {
  const nameBytes = Buffer.from(entryName, 'utf8')
  const payload = compress ? deflateRawSync(content) : Buffer.from(content)
  const method = compress ? 8 : 0

  // Local file header (30 bytes + name + payload)
  const local = Buffer.alloc(30 + nameBytes.length + payload.length)
  local.writeUInt32LE(0x04034B50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(0, 6)
  local.writeUInt16LE(method, 8)
  local.writeUInt32LE(0, 14) // CRC unused by extractor (SHA-256 verified instead)
  local.writeUInt32LE(payload.length, 18)
  local.writeUInt32LE(content.length, 22)
  local.writeUInt16LE(nameBytes.length, 26)
  local.writeUInt16LE(0, 28)
  nameBytes.copy(local, 30)
  payload.copy(local, 30 + nameBytes.length)

  // Central directory header (46 bytes + name)
  const central = Buffer.alloc(46 + nameBytes.length)
  central.writeUInt32LE(0x02014B50, 0)
  central.writeUInt16LE(20, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(0, 8)
  central.writeUInt16LE(method, 10)
  central.writeUInt32LE(0, 16)
  central.writeUInt32LE(payload.length, 20)
  central.writeUInt32LE(content.length, 24)
  central.writeUInt16LE(nameBytes.length, 28)
  central.writeUInt16LE(0, 30)
  central.writeUInt16LE(0, 32)
  central.writeUInt16LE(0, 34)
  central.writeUInt16LE(0, 36)
  central.writeUInt32LE(0, 38)
  central.writeUInt32LE(0, 42) // local header offset
  nameBytes.copy(central, 46)

  // End of central directory record (22 bytes)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054B50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(central.length, 12)
  eocd.writeUInt32LE(local.length, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([local, central, eocd])
}

describe('home-app runtime metadata and archive resolution (#3770)', () => {
  test('pins published home-lang/home release archives with valid SHA-256 digests', () => {
    expect(HOME_APP_REPO).toBe('home-lang/home')
    expect(HOME_APP_VERSION).toBe('0.1.1')
    expect(HOME_APP_TAG).toBe('v0.1.1')

    for (const [target, asset] of Object.entries(HOME_APP_ASSETS)) {
      const expectedArchive = target === 'windows-x64' ? 'home-windows-x64.zip' : `home-${target}.tar.gz`
      expect(asset.releaseTag).toMatch(/^v\d+\.\d+\.\d+$/)
      expect(asset.url).toBe(`https://github.com/${HOME_APP_REPO}/releases/download/${asset.releaseTag}/${expectedArchive}`)
      expect(asset.url).not.toContain('home-app-v0.3.6')
      expect(asset.sha256).toMatch(/^[a-f0-9]{64}$/)
      expect(asset.archiveSha256).toMatch(/^[a-f0-9]{64}$/)
      expect(asset.archiveEntry).toBe(target === 'windows-x64' ? 'home.exe' : 'home')
      expect(asset.archiveFormat).toBe(target === 'windows-x64' ? 'zip' : 'tar.gz')
    }
  })

  test('extractHomeAppBinary extracts target entry from tar.gz archives (with or without leading ./)', async () => {
    const payload = Buffer.from('#!/bin/sh\necho home-ok\n')
    const tarGz = await new Bun.Archive({ './home': payload, './README.txt': Buffer.from('ignore') }, { compress: 'gzip' }).bytes()
    const asset: HomeAppAsset = {
      filename: 'home-linux-x64',
      url: 'https://example.invalid/home-linux-x64.tar.gz',
      sha256: sha256Hex(payload),
      archiveFormat: 'tar.gz',
      archiveSha256: sha256Hex(tarGz),
      archiveEntry: 'home',
      releaseTag: 'v0.1.0',
    }

    const extracted = await extractHomeAppBinary(tarGz, asset)
    expect(extracted.equals(payload)).toBe(true)
  })

  test('extractHomeAppBinary extracts stored and deflated entries from zip archives', async () => {
    const payload = Buffer.from('MZ-fake-home-windows-binary-'.repeat(64))

    for (const compress of [true, false]) {
      const zipBytes = makeSingleEntryZip('home.exe', payload, compress)
      const asset: HomeAppAsset = {
        filename: 'home-windows-x64.exe',
        url: 'https://example.invalid/home-windows-x64.zip',
        sha256: sha256Hex(payload),
        archiveFormat: 'zip',
        archiveSha256: sha256Hex(zipBytes),
        archiveEntry: 'home.exe',
        releaseTag: 'v0.1.0',
      }
      const extracted = await extractHomeAppBinary(zipBytes, asset)
      expect(extracted.equals(payload)).toBe(true)
    }
  })

  test('extractHomeAppBinary rejects archives missing the expected binary entry', async () => {
    const tarGz = await new Bun.Archive({ './something-else': Buffer.from('nope') }, { compress: 'gzip' }).bytes()
    const asset: HomeAppAsset = {
      filename: 'home-darwin-arm64',
      url: 'https://example.invalid/home.tar.gz',
      sha256: '0'.repeat(64),
      archiveFormat: 'tar.gz',
      archiveEntry: 'home',
    }
    await expect(extractHomeAppBinary(tarGz, asset)).rejects.toThrow('did not contain expected executable "home"')
  })

  test('resolveHomeAppRuntime downloads, verifies archive + binary SHA-256, caches, and reuses cache', async () => {
    const cacheDir = makeTempDir('stacks-home-cache-')
    const binaryBytes = Buffer.from('#!/bin/sh\necho home-runtime\n')
    const archiveBytes = await new Bun.Archive({ home: binaryBytes }, { compress: 'gzip' }).bytes()
    const asset: HomeAppAsset = {
      filename: 'home-darwin-arm64',
      url: 'https://example.invalid/releases/download/v0.1.1/home-darwin-arm64.tar.gz',
      sha256: sha256Hex(binaryBytes),
      archiveFormat: 'tar.gz',
      archiveSha256: sha256Hex(archiveBytes),
      archiveEntry: 'home',
      releaseTag: 'v0.1.1',
    }

    let fetchCount = 0
    const fetcher = async (url: string): Promise<Response> => {
      fetchCount++
      expect(url).toBe(asset.url)
      return new Response(archiveBytes, { status: 200 })
    }

    const first = await resolveHomeAppRuntime('darwin-arm64', { cacheDir, env: {}, fetch: fetcher, asset })
    expect(fetchCount).toBe(1)
    expect(existsSync(first)).toBe(true)
    expect(sha256File(first)).toBe(asset.sha256)
    expect(readFileSync(first).equals(binaryBytes)).toBe(true)
    if (process.platform !== 'win32')
      expect(statSync(first).mode & 0o111).toBeGreaterThan(0)

    // Second call hits the verified cache without downloading again.
    const second = await resolveHomeAppRuntime('darwin-arm64', { cacheDir, env: {}, fetch: fetcher, asset })
    expect(second).toBe(first)
    expect(fetchCount).toBe(1)

    // Corrupting the cached binary evicts it and re-downloads cleanly.
    writeFileSync(first, 'corrupted')
    const third = await resolveHomeAppRuntime('darwin-arm64', { cacheDir, env: {}, fetch: fetcher, asset })
    expect(third).toBe(first)
    expect(fetchCount).toBe(2)
    expect(sha256File(third)).toBe(asset.sha256)
  })

  test('resolveHomeAppRuntime rejects archive SHA-256 mismatch before extraction and binary SHA-256 mismatch', async () => {
    const cacheDir = makeTempDir('stacks-home-badhash-')
    const binaryBytes = Buffer.from('good-binary')
    const archiveBytes = await new Bun.Archive({ home: binaryBytes }, { compress: 'gzip' }).bytes()

    const badArchiveAsset: HomeAppAsset = {
      filename: 'home-darwin-arm64',
      url: 'https://example.invalid/home.tar.gz',
      sha256: sha256Hex(binaryBytes),
      archiveFormat: 'tar.gz',
      archiveSha256: 'f'.repeat(64),
      archiveEntry: 'home',
      releaseTag: 'v0.1.1',
    }
    await expect(resolveHomeAppRuntime('darwin-arm64', {
      cacheDir,
      env: {},
      asset: badArchiveAsset,
      fetch: async () => new Response(archiveBytes, { status: 200 }),
    })).rejects.toThrow('SHA-256 mismatch')

    const badBinaryAsset: HomeAppAsset = {
      filename: 'home-darwin-arm64',
      url: 'https://example.invalid/home.tar.gz',
      sha256: 'a'.repeat(64),
      archiveFormat: 'tar.gz',
      archiveSha256: sha256Hex(archiveBytes),
      archiveEntry: 'home',
      releaseTag: 'v0.1.1',
    }
    await expect(resolveHomeAppRuntime('darwin-arm64', {
      cacheDir,
      env: {},
      asset: badBinaryAsset,
      fetch: async () => new Response(archiveBytes, { status: 200 }),
    })).rejects.toThrow('Extracted binary SHA-256 mismatch')
  })

  test('resolveHomeAppRuntime respects env override and surfaces actionable 404 guidance', async () => {
    const dir = makeTempDir('stacks-home-env-')
    const localBin = join(dir, 'custom-home')
    const content = Buffer.from('local-home-binary')
    writeFileSync(localBin, content)

    const fromEnv = await resolveHomeAppRuntime('darwin-arm64', {
      cacheDir: dir,
      env: { HOME_APP_RUNTIME_DARWIN_ARM64: localBin },
    })
    expect(fromEnv).toBe(localBin)

    await expect(resolveHomeAppRuntime('darwin-arm64', {
      cacheDir: dir,
      env: { HOME_APP_RUNTIME: localBin },
      verifyEnvHash: true,
    })).rejects.toThrow('SHA-256 mismatch')

    await expect(resolveHomeAppRuntime('darwin-arm64', {
      cacheDir: dir,
      env: {},
      fetch: async () => new Response('Not Found', { status: 404 }),
    })).rejects.toThrow(/HTTP 404.*DESKTOP_AGENT_RUNTIME=bun/)
  })
})

describe('an app launcher on Home', () => {
  test('names the published runtime for a platform', () => {
    expect(homeAppTarget('darwin', 'arm64')).toBe('darwin-arm64')
    expect(homeAppTarget('win32', 'x64')).toBe('windows-x64')
    expect(() => homeAppTarget('darwin', 'x64')).toThrow('DESKTOP_RUNTIME=bun')
  })

  test('ships the runtime unmodified beside a script that keeps every import', async () => {
    const root = makeTempDir()
    const add = (file: string, text: string) => {
      mkdirSync(join(root, file, '..'), { recursive: true })
      writeFileSync(join(root, file), text)
    }
    // The agents Stacks writes leave this package out. An app that imports it needs it.
    add('node_modules/@stacksjs/database/package.json', JSON.stringify({ name: '@stacksjs/database', exports: { bun: './bun.js', browser: './browser.js' } }))
    add('node_modules/@stacksjs/database/bun.js', 'module.exports.migrate = name => `migrated ${name}`')
    add('node_modules/@stacksjs/database/browser.js', 'throw new Error("made for browsers")')
    add('launcher.ts', `
      import { basename } from 'node:path'
      const { migrate } = require('@stacksjs/database')
      globalThis.launched = await Promise.resolve(migrate(basename('/data/app.sqlite')))
    `)
    add('home', 'the runtime')

    const outfile = join(root, 'dist/stacks-desktop')
    const built = await buildHomeAppLauncher({ entry: join(root, 'launcher.ts'), outfile, resourcesDir: join(root, 'dist/resources'), root, runtime: join(root, 'home') })
    expect(readFileSync(outfile, 'utf8')).toBe('the runtime')
    expect(statSync(outfile).mode & 0o111).not.toBe(0)
    expect(built.executableBytes).toBe('the runtime'.length)

    const script = new TextDecoder().decode(Bun.zstdDecompressSync(readFileSync(join(root, 'dist/resources/launcher.bundle.js.zst'))))
    const scope = globalThis as { launched?: string, __home_require?: NodeJS.Require }
    scope.__home_require = require
    try {
      await (0, eval)(script)
      expect(scope.launched).toBe('migrated app.sqlite')
    }
    finally {
      delete scope.launched
      delete scope.__home_require
    }
  })

  test('serves precompressed static .gz views with gzip negotiation and transparent decompression', async () => {
    const dir = makeTempDir('stacks-gz-views-')
    const html = `<!doctype html><html><body>${'Settlers III '.repeat(400)}</body></html>`
    writeFileSync(join(dir, 'play.html.gz'), gzipSync(Buffer.from(html), { level: 9 }))
    writeFileSync(join(dir, 'clip.mp3'), Buffer.from('ID3'))
    writeFileSync(join(dir, 'clip.vtt'), 'WEBVTT\n')

    const gzRes = staticFileResponse(dir, '/play', { acceptGzip: true })
    expect(gzRes).not.toBeNull()
    expect(gzRes!.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(gzRes!.headers.get('content-encoding')).toBe('gzip')
    expect(gzRes!.headers.get('cache-control')).toBe('no-store')

    const plainRes = staticFileResponse(dir, '/play', { acceptGzip: false })
    expect(plainRes).not.toBeNull()
    expect(plainRes!.headers.get('content-encoding')).toBeNull()
    expect(await plainRes!.text()).toBe(html)

    expect(staticFileResponse(dir, '/clip.mp3')?.headers.get('content-type')).toBe('audio/mpeg')
    expect(staticFileResponse(dir, '/clip.vtt')?.headers.get('content-type')).toBe('text/vtt; charset=utf-8')
  })

  test('renders static-views webview entry and assembles Home macOS .app with zstd launcher and gzipped views', () => {
    const root = makeTempDir('stacks-webview-home-')
    const views = join(root, 'views')
    mkdirSync(views, { recursive: true })
    const bigHtml = `<!doctype html><script>${'console.log("settlers");'.repeat(400)}</script>`
    writeFileSync(join(views, 'index.html'), bigHtml)
    writeFileSync(join(views, 'small.txt'), 'tiny')

    const entry = renderWebviewEntry({
      manifest: { appName: 'Demo', appId: 'org.example.demo', version: '1.0.0', runtime: 'beside', window: { title: 'Demo', width: 1280, height: 800 } },
      staticViewsDirRelative: '../Resources/views',
    })
    expect(entry).toContain(`kind: 'static'`)
    expect(entry).toContain(`"../Resources/views"`)
    expect(entry).not.toContain(`with { type: 'file' }`)

    const agent = join(root, 'home-bin')
    const runtime = join(root, 'craft-bin')
    writeFileSync(agent, 'home-exe')
    writeFileSync(runtime, 'craft-exe')
    const zst = compressHomeAppBundleZstd('console.log("ok")')
    const config = resolveWebviewDesktop({ appName: 'Demo', appId: 'org.example.demo', agent: { runtime: 'home' } }, '1.0.0')
    const calls: string[][] = []
    const assembled = assembleWebviewMacosApp({
      config,
      root,
      agent,
      runtime,
      output: join(root, 'out'),
      launcherBundleZst: zst,
      staticViewsDir: views,
      compressStaticViews: true,
      run: (cmd) => { calls.push(cmd) },
    })

    expect(existsSync(join(assembled.appPath, 'Contents/Resources/launcher.bundle.js.zst'))).toBe(true)
    expect(existsSync(join(assembled.appPath, 'Contents/Resources/views/index.html.gz'))).toBe(true)
    expect(existsSync(join(assembled.appPath, 'Contents/Resources/views/index.html'))).toBe(false)
    expect(existsSync(join(assembled.appPath, 'Contents/Resources/views/small.txt'))).toBe(true)
    expect(assembled.staticViews?.savedBytes).toBeGreaterThan(5000)
    expect(calls.length).toBe(2)
  })

  test('maps desktop targets to published Home runtimes and keeps core packages for full apps', () => {
    expect(homeAppTargetFor('darwin-arm64')).toBe('darwin-arm64')
    expect(homeAppTargetFor('linux-x64')).toBe('linux-x64')
    expect(homeAppTargetFor('win32-x64')).toBe('windows-x64')
    expect(homeAppTargetFor('darwin-x64')).toBeUndefined()

    const kept = ['@stacksjs/config', '@stacksjs/server', '@stacksjs/router', '@stacksjs/database', '@stacksjs/orm']
    for (const pkg of kept) {
      expect(HOME_APP_PRUNED_PACKAGES.some(re => re.test(pkg))).toBe(true)
      expect(HOME_APP_FULL_APP_PRUNED_PACKAGES.some(re => re.test(pkg))).toBe(false)
    }
    expect(HOME_APP_FULL_APP_PRUNED_PACKAGES.some(re => re.test('@stacksjs/ts-cloud'))).toBe(true)
    expect(HOME_APP_FULL_APP_PRUNED_PACKAGES.some(re => re.test('@stacksjs/stx'))).toBe(true)
  })

  test('bundleForHomeApp shims zlib brotli, installs process.getBuiltinModule, and inlines text migrations', async () => {
    const root = makeTempDir('stacks-home-full-bundle-')
    writeFileSync(join(root, '001.sql'), 'CREATE TABLE items (id INTEGER PRIMARY KEY);')
    writeFileSync(join(root, 'entry.ts'), `
      import zlib from 'node:zlib'
      import sql from './001.sql' with { type: 'text' }
      globalThis.__homeFullTest = {
        sql,
        hasBrotli: typeof zlib.brotliCompress === 'function' && typeof zlib.brotliDecompressSync === 'function',
        hasBuiltinFn: typeof process.getBuiltinModule === 'function',
      }
    `)
    const js = await bundleForHomeApp(join(root, 'entry.ts'), join(root, 'out/app'), {
      root,
      prunePackages: HOME_APP_FULL_APP_PRUNED_PACKAGES,
    })
    const scope = globalThis as { __homeFullTest?: { sql: string, hasBrotli: boolean, hasBuiltinFn: boolean }, __home_require?: NodeJS.Require }
    scope.__home_require = ((id: string) => id === 'node:zlib' ? { gzipSync } : require(id)) as NodeJS.Require
    try {
      await (0, eval)(js)
      expect(scope.__homeFullTest).toEqual({
        sql: 'CREATE TABLE items (id INTEGER PRIMARY KEY);',
        hasBrotli: true,
        hasBuiltinFn: true,
      })
    }
    finally {
      delete scope.__homeFullTest
      delete scope.__home_require
    }
  })

  test('patchPeSubsystemGui switches PE32+ Console subsystem to Windows GUI and ignores non-PE input', () => {
    const pe = Buffer.alloc(0x100)
    pe.write('MZ', 0, 'ascii')
    pe.writeUInt32LE(0x40, 0x3C)
    pe.write('PE\0\0', 0x40, 'ascii')
    pe.writeUInt16LE(0x20B, 0x40 + 24) // PE32+
    pe.writeUInt32LE(0x12345678, 0x40 + 24 + 64)
    pe.writeUInt16LE(3, 0x40 + 24 + 68) // CONSOLE
    expect(patchPeSubsystemGui(pe)).toBe(true)
    expect(pe.readUInt16LE(0x40 + 24 + 68)).toBe(2) // WINDOWS_GUI
    expect(pe.readUInt32LE(0x40 + 24 + 64)).toBe(0)
    expect(patchPeSubsystemGui(Buffer.from('not-a-pe'))).toBe(false)
  })
})
