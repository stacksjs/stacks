import type { DesktopConfig, MobileConfig } from '@stacksjs/types'
import { describe, expect, test } from 'bun:test'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { ANDROID_SHELL_GITIGNORE, findAppOwnedNativeHostSources, writeAndroidShellSupport } from '../src/build/android-shell'
import { craftSupportsAudio, craftSupportsMaps, craftSupportsMedia, craftSupportsNotifications, craftSupportsTestDriver, craftSupportsUpdater, craftSupportsWebkit, macosTestDriver } from '../src/build/macos-native'
import {
  buildNativeApplication,
  ensureAndroidSdkLocalProperties,
  formatNativeBuildSummary,
  parseNativeBuildTargets,
  readNativeBuildReceipt,
  resolveAndroidSdkPath,
  verifyNativeBuildReceipt,
  verifyOfflineNativeBundle,
} from '../src/build/native-app'
import { resolveNativeAssets, stageNativeAssets, validateNativeAssets } from '../src/build/native-assets'

function createSharedGameFixture(): {
  root: string
  hostBinary: string
  desktopConfig: DesktopConfig
  mobileConfig: MobileConfig
  cleanup: () => void
} {
  const root = mkdtempSync(join(tmpdir(), 'stacks-native-game-fixture-'))
  mkdirSync(join(root, 'app/Game'), { recursive: true })
  mkdirSync(join(root, 'resources/native'), { recursive: true })
  mkdirSync(join(root, 'assets/sprites'), { recursive: true })
  mkdirSync(join(root, 'assets/audio'), { recursive: true })
  mkdirSync(join(root, 'assets/campaigns'), { recursive: true })

  writeFileSync(join(root, 'package.json'), `${JSON.stringify({ name: 'settlers-native-fixture', version: '1.2.0' }, null, 2)}\n`)

  // Pure TypeScript simulation shared across desktop and mobile targets with conservation invariant
  writeFileSync(join(root, 'app/Game/simulation.ts'), `export interface EconomyState {
  wood: number
  stone: number
  gold: number
}

export function applyHarvest(initial: EconomyState, woodDelta: number, stoneDelta: number): EconomyState {
  const next = {
    wood: initial.wood + woodDelta,
    stone: initial.stone + stoneDelta,
    gold: initial.gold,
  }
  return next
}

export function totalResources(state: EconomyState): number {
  return state.wood + state.stone + state.gold
}
`)

  // Shared STX native HUD screen (zero WebView, zero network fetch)
  writeFileSync(join(root, 'resources/native/Game.stx'), `<script>
import { applyHarvest, totalResources } from '../../app/Game/simulation'
const economy = applyHarvest({ wood: 12, stone: 8, gold: 5 }, 5, 0)
const wood = state(economy.wood)
const stone = state(economy.stone)
const total = state(totalResources(economy))
</script>
<View>
  <Text>Riverlands Settlers</Text>
  <Text>Wood: {{ wood() }}</Text>
  <Text>Stone: {{ stone() }}</Text>
  <Text>Total: {{ total() }}</Text>
</View>
`)

  writeFileSync(join(root, 'resources/native/app.ts'), `export default function bootNativeGame() {
  return { ready: true, offline: true }
}
`)

  // Bundled game assets + a forbidden .env file that must be excluded from every target
  writeFileSync(join(root, 'assets/sprites/settler.png'), 'PNG-SETTLER-SPRITE-V1')
  writeFileSync(join(root, 'assets/sprites/.env'), 'SHOULD_NEVER_BE_BUNDLED=secret')
  writeFileSync(join(root, 'assets/audio/theme.wav'), 'RIFF-THEME-AUDIO-V1')
  writeFileSync(join(root, 'assets/campaigns/riverlands.json'), '{"campaign":"riverlands","initialWood":12,"initialStone":8,"initialGold":5}')

  // On macOS, copy a real Mach-O binary so `codesign --force --sign -` and `codesign --verify --deep --strict` run for real
  const hostBinary = join(root, 'craft-host-bin')
  if (process.platform === 'darwin' && existsSync('/bin/echo'))
    copyFileSync('/bin/echo', hostBinary)
  else
    writeFileSync(hostBinary, '#!/bin/sh\necho craft-host\n', { mode: 0o755 })

  const desktopConfig: DesktopConfig = {
    macos: {
      appName: 'SettlersNative',
      bundleId: 'com.stacksjs.settlers.native',
      standalone: true,
      audio: true,
      notifications: true,
      permissions: { network: false },
      nativeScreens: { '/': 'Game' },
      nativeApp: 'resources/native/app.ts',
      assets: {
        sprites: 'assets/sprites',
        audio: 'assets/audio',
        'riverlands.json': 'assets/campaigns/riverlands.json',
      },
      output: 'out/macos',
    },
  }

  const mobileConfig: MobileConfig = {
    nativeAssets: {
      sprites: 'assets/sprites',
      audio: 'assets/audio',
      'campaigns/riverlands.json': 'assets/campaigns/riverlands.json',
    },
    ios: {
      appName: 'SettlersNative',
      bundleId: 'com.stacksjs.settlers.native',
      renderer: 'native',
      nativeScreens: { '/': 'Game' },
      nativeApp: 'resources/native/app.ts',
      output: 'out/ios',
    },
    android: {
      appName: 'SettlersNative',
      packageName: 'com.stacksjs.settlers.native',
      renderer: 'native',
      nativeScreens: { '/': 'Game' },
      nativeApp: 'resources/native/app.ts',
      output: 'out/android',
    },
  }

  return {
    root,
    hostBinary,
    desktopConfig,
    mobileConfig,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

describe('true native application build and packaging (#2957)', () => {
  test('builds macOS, iOS, and Android fixtures from shared TS+STX sources, bundles assets, keeps sources framework-owned, and launches offline without a dev server', async () => {
    const fixture = createSharedGameFixture()
    try {
      const receiptPath = join(fixture.root, 'out/native-build-receipt.json')
      const receipt = await buildNativeApplication({
        root: fixture.root,
        targets: ['macos', 'ios', 'android'],
        desktopConfig: fixture.desktopConfig,
        mobileConfig: fixture.mobileConfig,
        macosHostExecutable: fixture.hostBinary,
        macosRunCommand: process.platform === 'darwin' ? undefined : () => {},
        verifyOffline: true,
        expectedOfflineTexts: ['Riverlands Settlers', 'Wood: 17', 'Stone: 8', 'Total: 30'],
        receiptPath,
        compileAndroid: false,
        generateIosProject: false,
      })

      expect(receipt.status).toBe('succeeded')
      expect(receipt.strictNative).toBe(true)
      expect(receipt.frameworkOwnedSources).toBe(true)
      expect(receipt.targets.map(t => t.target)).toEqual(['macos', 'ios', 'android'])
      expect(verifyNativeBuildReceipt(receipt).valid).toBe(true)

      const macosTarget = receipt.targets.find(t => t.target === 'macos')!
      const iosTarget = receipt.targets.find(t => t.target === 'ios')!
      const androidTarget = receipt.targets.find(t => t.target === 'android')!

      for (const target of [macosTarget, iosTarget, androidTarget]) {
        expect(target.status).toBe('succeeded')
        expect(target.renderer).toBe('native')
        expect(target.usesWebView).toBe(false)
        expect(target.requiresDevServer).toBe(false)
        expect(target.generatedSourcesOwnedBy).toBe('craft-native')
        expect(target.bundleFiles.length).toBeGreaterThan(0)
        expect(target.assets.length).toBe(3)
        expect(target.offlineVerification?.ok).toBe(true)
        expect(target.offlineVerification?.renderCount).toBeGreaterThan(0)
        expect(target.offlineVerification?.verifiedAssets).toBe(3)
        expect(target.offlineVerification?.nodeTypes).toContain('View')
        expect(target.offlineVerification?.nodeTypes).toContain('Text')
        expect(target.offlineVerification?.nodeTypes).not.toContain('WebView')
      }

      // macOS standalone bundle layout & secret exclusion
      const macResources = join(fixture.root, 'out/macos/SettlersNative.app/Contents/Resources')
      expect(existsSync(join(macResources, 'native-screen.js'))).toBe(true)
      expect(existsSync(join(macResources, 'sprites/settler.png'))).toBe(true)
      expect(existsSync(join(macResources, 'sprites/.env'))).toBe(false)
      expect(existsSync(join(macResources, 'audio/theme.wav'))).toBe(true)
      expect(existsSync(join(macResources, 'riverlands.json'))).toBe(true)
      const macHostConfig = JSON.parse(readFileSync(join(macResources, 'craft-app.json'), 'utf8')) as Record<string, unknown>
      expect(macHostConfig.standalone).toBe(true)
      expect(macHostConfig.apiUrl).toBeUndefined()
      expect(macHostConfig.session).toBe(false)
      expect(macHostConfig.webkit).toBeUndefined()

      // iOS framework-owned sources & bundled native assets
      const iosOut = join(fixture.root, 'out/ios')
      expect(readFileSync(join(iosOut, '.gitignore'), 'utf8')).toContain('*.swift')
      expect(existsSync(join(iosOut, 'ci_scripts/ci_post_clone.sh'))).toBe(true)
      expect(existsSync(join(iosOut, 'dist/sprites/settler.png'))).toBe(true)
      expect(existsSync(join(iosOut, 'dist/sprites/.env'))).toBe(false)
      expect(existsSync(join(iosOut, 'dist/campaigns/riverlands.json'))).toBe(true)
      const iosMeta = JSON.parse(readFileSync(join(iosOut, 'stacks-mobile.json'), 'utf8')) as Record<string, unknown>
      expect(iosMeta.generatedSourcesOwnedBy).toBe('craft-native')
      expect(Array.isArray(iosMeta.nativeAssets)).toBe(true)

      // Android framework-owned sources & bundled native assets
      const androidOut = join(fixture.root, 'out/android')
      expect(readFileSync(join(androidOut, '.gitignore'), 'utf8')).toContain('app/src/main/java/**/*.kt')
      expect(existsSync(join(androidOut, 'app/src/main/assets/sprites/settler.png'))).toBe(true)
      expect(existsSync(join(androidOut, 'app/src/main/assets/sprites/.env'))).toBe(false)
      expect(existsSync(join(androidOut, 'app/src/main/assets/campaigns/riverlands.json'))).toBe(true)
      const androidMeta = JSON.parse(readFileSync(join(androidOut, 'stacks-mobile.json'), 'utf8')) as Record<string, unknown>
      expect(androidMeta.generatedSourcesOwnedBy).toBe('craft-native')
      expect(Array.isArray(androidMeta.nativeAssets)).toBe(true)

      // Persisted receipt verifies cleanly, and tampering fails loudly
      const loaded = readNativeBuildReceipt(receiptPath)
      expect(loaded.receiptSha256).toBe(receipt.receiptSha256)
      expect(verifyNativeBuildReceipt({ ...loaded, status: 'failed' }).valid).toBe(false)

      // Summary agrees with underlying receipt state
      const summary = formatNativeBuildSummary(receipt)
      expect(summary).toContain('SUCCEEDED')
      expect(summary).toContain('macos: succeeded')
      expect(summary).toContain('ios: succeeded')
      expect(summary).toContain('android: succeeded')

      // Repeated execution is deterministic (identical bundle & asset hashes, pruned stale assets)
      const secondReceipt = await buildNativeApplication({
        root: fixture.root,
        targets: ['macos', 'ios', 'android'],
        desktopConfig: fixture.desktopConfig,
        mobileConfig: fixture.mobileConfig,
        macosHostExecutable: fixture.hostBinary,
        macosRunCommand: process.platform === 'darwin' ? undefined : () => {},
        verifyOffline: true,
        expectedOfflineTexts: ['Riverlands Settlers', 'Wood: 17', 'Stone: 8', 'Total: 30'],
        compileAndroid: false,
        generateIosProject: false,
      })
      expect(secondReceipt.status).toBe('succeeded')
      expect(secondReceipt.targets.map(t => t.assets)).toEqual(receipt.targets.map(t => t.assets))

      // Removing `audio` from nativeAssets prunes stale audio files on iOS & Android rebuild
      const trimmedMobile: MobileConfig = {
        ...fixture.mobileConfig,
        nativeAssets: {
          sprites: 'assets/sprites',
          'campaigns/riverlands.json': 'assets/campaigns/riverlands.json',
        },
      }
      const thirdReceipt = await buildNativeApplication({
        root: fixture.root,
        targets: ['ios', 'android'],
        mobileConfig: trimmedMobile,
        verifyOffline: true,
        compileAndroid: false,
        generateIosProject: false,
      })
      expect(thirdReceipt.status).toBe('succeeded')
      expect(existsSync(join(iosOut, 'dist/audio/theme.wav'))).toBe(false)
      expect(existsSync(join(androidOut, 'app/src/main/assets/audio/theme.wav'))).toBe(false)
    }
    finally {
      fixture.cleanup()
    }
  }, 60000)

  test('rejects application-owned Swift/Kotlin host sources, WebView configurations, and invalid targets', async () => {
    expect(() => parseNativeBuildTargets('gameboy')).toThrow(/Unsupported native build target/)
    expect(parseNativeBuildTargets('macos,ios,macos')).toEqual(['macos', 'ios'])
    expect(parseNativeBuildTargets('all')).toEqual(['macos', 'ios', 'android'])

    const fixture = createSharedGameFixture()
    try {
      // Application-owned Swift file violates framework-owned source boundary
      writeFileSync(join(fixture.root, 'app/Game/Hack.swift'), 'import UIKit\n')
      expect(findAppOwnedNativeHostSources(fixture.root)).toEqual(['app/Game/Hack.swift'])

      const ownedViolation = await buildNativeApplication({
        root: fixture.root,
        targets: ['ios'],
        mobileConfig: fixture.mobileConfig,
        verifyOffline: false,
      })
      expect(ownedViolation.status).toBe('failed')
      expect(ownedViolation.frameworkOwnedSources).toBe(false)
      expect(ownedViolation.error).toContain('app/Game/Hack.swift')
      expect(formatNativeBuildSummary(ownedViolation)).toContain('FAILED')

      rmSync(join(fixture.root, 'app/Game/Hack.swift'))

      // Strict native mode refuses WebView on macOS, iOS, and Android
      const webviewViolation = await buildNativeApplication({
        root: fixture.root,
        targets: ['macos', 'ios', 'android'],
        desktopConfig: {
          macos: { ...fixture.desktopConfig.macos!, webkit: true },
        },
        mobileConfig: {
          ios: { ...fixture.mobileConfig.ios!, renderer: 'web', url: 'https://example.com' },
          android: { ...fixture.mobileConfig.android!, renderer: 'web', url: 'https://example.com' },
        },
        verifyOffline: false,
      })
      expect(webviewViolation.status).toBe('failed')
      expect(webviewViolation.targets.every(t => t.status === 'failed')).toBe(true)
      expect(webviewViolation.targets[0]!.error).toContain('WebView')
      expect(webviewViolation.targets[1]!.error).toContain('WebView')
      expect(webviewViolation.targets[2]!.error).toContain('WebView')
    }
    finally {
      fixture.cleanup()
    }
  })

  test('supports cooperative AbortSignal cancellation without leaving partial staged assets', async () => {
    const fixture = createSharedGameFixture()
    try {
      const controller = new AbortController()
      controller.abort()

      const cancelled = await buildNativeApplication({
        root: fixture.root,
        targets: ['macos', 'ios', 'android'],
        desktopConfig: fixture.desktopConfig,
        mobileConfig: fixture.mobileConfig,
        signal: controller.signal,
      })
      expect(cancelled.status).toBe('cancelled')
      expect(cancelled.targets).toEqual([])
      expect(existsSync(join(fixture.root, 'out'))).toBe(false)
      expect(formatNativeBuildSummary(cancelled)).toContain('CANCELLED')

      expect(() => stageNativeAssets({
        root: fixture.root,
        destination: join(fixture.root, 'out/cancelled-assets'),
        assets: { sprites: 'assets/sprites' },
        signal: controller.signal,
      })).toThrow(/cancelled/i)
      expect(existsSync(join(fixture.root, 'out/cancelled-assets'))).toBe(false)
    }
    finally {
      fixture.cleanup()
    }
  })

  test('offline bundle verifier catches bundles that call fetch(), render WebView, miss assets, or disagree with simulation state', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-offline-verify-'))
    try {
      // 1. Bundle calling fetch() during offline boot fails
      const netBundle = join(dir, 'net.js')
      writeFileSync(netBundle, 'fetch("http://localhost:3000/api/state");\n')
      const netResult = verifyOfflineNativeBundle({ bundlePath: netBundle, initialScreen: 'Game' })
      expect(netResult.ok).toBe(false)
      expect(netResult.errors.join('\n')).toContain('without a development server')

      // 2. Bundle rendering a WebView node fails strict native verification
      const webviewBundle = join(dir, 'wv.js')
      writeFileSync(webviewBundle, '__stxNativeBridge.send(JSON.stringify({ type: "RENDER", payload: { document: { id: "n0", type: "WebView", children: [] } } }));\n')
      const wvResult = verifyOfflineNativeBundle({ bundlePath: webviewBundle, initialScreen: 'Game', forbidWebView: true })
      expect(wvResult.ok).toBe(false)
      expect(wvResult.errors.join('\n')).toContain('forbidden WebView')

      // 3. Bundle with mismatched simulation text or tampered asset fails
      const okBundle = join(dir, 'ok.js')
      writeFileSync(okBundle, '__stxNativeBridge.send(JSON.stringify({ type: "RENDER", payload: { document: { id: "n0", type: "View", children: [{ id: "n1", type: "Text", children: ["Wood: 10"] }] } } }));\n')
      const assetsDir = join(dir, 'assets')
      mkdirSync(assetsDir, { recursive: true })
      writeFileSync(join(assetsDir, 'map.json'), '{"v":1}')

      const mismatch = verifyOfflineNativeBundle({
        bundlePath: okBundle,
        initialScreen: 'Game',
        assetsDir,
        expectedAssets: [{ path: 'map.json', bytes: 7, sha256: '0'.repeat(64) }],
        expectedTexts: ['Wood: 99'],
      })
      expect(mismatch.ok).toBe(false)
      expect(mismatch.errors.join('\n')).toContain('Wood: 99')
      expect(mismatch.errors.join('\n')).toContain('digest mismatch')

      // 4. Simulation bundle using structuredClone, typed pixel arrays, and RenderSurface passes offline
      const surfaceBundle = join(dir, 'surface.js')
      writeFileSync(surfaceBundle, `
        const cloned = structuredClone({ tick: 5, wood: 17 });
        const pixels = new Uint32Array(4);
        const clamped = new Uint8ClampedArray(16);
        const heights = new Int16Array(4);
        const presented = craft.renderSurface.present('settlement', pixels, 2, 2);
        __stxNativeBridge.send(JSON.stringify({
          type: 'RENDER',
          payload: {
            document: {
              id: 'n0',
              type: 'View',
              children: [
                { id: 'n1', type: 'RenderSurface', props: { surface: 'settlement' }, children: [] },
                { id: 'n2', type: 'Text', children: ['Tick: ' + cloned.tick + ' Presented: ' + presented + ' Bytes: ' + clamped.length + '/' + heights.length] },
              ],
            },
          },
        }));
      `)
      const surfaceResult = verifyOfflineNativeBundle({
        bundlePath: surfaceBundle,
        initialScreen: 'Game',
        expectedTexts: ['Tick: 5 Presented: true Bytes: 16/4'],
      })
      expect(surfaceResult.ok).toBe(true)
      expect(surfaceResult.nodeTypes).toContain('RenderSurface')
      expect(surfaceResult.errors).toEqual([])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('resolves Android SDK from env or OS default and populates local.properties', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-android-sdk-'))
    try {
      const macSdk = join(dir, 'Library/Android/sdk')
      const projectDir = join(dir, 'android-out')
      mkdirSync(macSdk, { recursive: true })
      mkdirSync(projectDir, { recursive: true })
      writeFileSync(join(projectDir, 'local.properties'), '# SDK location will be set by Android Studio\n')

      expect(resolveAndroidSdkPath({}, dir, 'darwin')).toBe(macSdk)
      expect(resolveAndroidSdkPath({ ANDROID_HOME: macSdk }, join(dir, 'none'), 'linux')).toBe(macSdk)
      expect(ensureAndroidSdkLocalProperties(projectDir, macSdk)).toBe(macSdk)
      expect(readFileSync(join(projectDir, 'local.properties'), 'utf8')).toContain(`sdk.dir=${macSdk}`)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('validates nativeAssets boundaries, symlink escapes, Android shell gitignore, and Craft macOS feature probes', () => {
    expect(validateNativeAssets({ '../up': 'a', 'native-screen.js': 'b', '.hidden/x': 'c', 'key.p8': 'd', good: '   ' })).toHaveLength(5)
    expect(resolveNativeAssets({ sprites: 'assets/sprites', audio: 'assets/audio' }, { audio: '', maps: 'assets/maps' })).toEqual({
      sprites: 'assets/sprites',
      maps: 'assets/maps',
    })

    const root = mkdtempSync(join(tmpdir(), 'stacks-assets-escape-'))
    const outside = mkdtempSync(join(tmpdir(), 'stacks-assets-outside-'))
    try {
      writeFileSync(join(outside, 'leak.txt'), 'secret')
      symlinkSync(join(outside, 'leak.txt'), join(root, 'escape.txt'))
      expect(() => stageNativeAssets({
        root,
        destination: join(root, 'dist'),
        assets: { leak: 'escape.txt' },
      })).toThrow(/escapes the project root/)

      const androidDir = join(root, 'android-out')
      writeAndroidShellSupport(androidDir)
      expect(readFileSync(join(androidDir, '.gitignore'), 'utf8')).toBe(ANDROID_SHELL_GITIGNORE)
    }
    finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }

    // Verify feature probes against the real installed craft-native/macos bundle
    const craftMacosEntry = Bun.resolveSync('craft-native/macos', resolve(dirname(import.meta.dir), '../../..'))
    const craftMacosSource = readFileSync(craftMacosEntry, 'utf8')
    expect(craftSupportsWebkit(craftMacosSource)).toBe(true)
    expect(craftSupportsUpdater(craftMacosSource)).toBe(true)
    expect(craftSupportsMaps(craftMacosSource)).toBe(true)
    expect(craftSupportsAudio(craftMacosSource)).toBe(true)
    expect(craftSupportsMedia(craftMacosSource)).toBe(true)
    expect(craftSupportsNotifications(craftMacosSource)).toBe(true)
    expect(craftSupportsTestDriver(craftMacosSource)).toBe(true)

    const legacySource = 'export function buildMacOSNative(opts) { return opts.outdir }'
    expect(craftSupportsAudio(legacySource)).toBe(false)
    expect(craftSupportsMedia(legacySource)).toBe(false)
    expect(craftSupportsNotifications(legacySource)).toBe(false)
    expect(craftSupportsTestDriver(legacySource)).toBe(false)
  })

  test('lets a test drive a development app only, never one people get', () => {
    const on = { DESKTOP_TEST_DRIVER: '1' }
    expect(macosTestDriver('development', on)).toBe(true)
    expect(macosTestDriver('development', {})).toBe(false)
    expect(macosTestDriver('developer-id', {})).toBe(false)
    expect(() => macosTestDriver('developer-id', on)).toThrow('for development builds only, not developer-id')
    expect(() => macosTestDriver('app-store', on)).toThrow('for development builds only, not app-store')
    // Unset is what a Store build passes for "no updater".
    expect(() => macosTestDriver(undefined, on)).toThrow('for development builds only, not app-store')
  })
})
