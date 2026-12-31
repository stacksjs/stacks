import type { DesktopConfig } from '@stacksjs/types'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_APPLE_PRIVACY_MANIFEST,
  deriveReverseDnsId,
  inferDesktopProjectDefaults,
  loadMacosDesktop,
  loadWebviewDesktop,
  MACOS_TRANSPARENT_TRAFFIC_LIGHTS,
  macosScreens,
  renderHostConfig,
  resolveMacosDesktop,
  resolveWebviewDesktop,
  validateMacosDesktop,
  validateWebviewDesktop,
} from '../src/index'

const tempDirs: string[] = []

function makeProject(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-desktop-inferred-'))
  tempDirs.push(dir)

  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, content)
  }

  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

describe('inferred desktop defaults', () => {
  test('derives reverse-DNS identifiers from hosted origins and falls back to com.stacks.<slug>', () => {
    expect(deriveReverseDnsId('https://bughq.org', 'bughq', 'app')).toBe('org.bughq.app')
    expect(deriveReverseDnsId('https://www.loghq.org/dashboard', 'loghq', 'desktop')).toBe('org.loghq.desktop')
    expect(deriveReverseDnsId('http://bughq.localhost:3000', 'bughq', 'app')).toBe('com.stacks.bughq')
    expect(deriveReverseDnsId(undefined, 'my-tool', 'desktop')).toBe('com.stacks.mytool.desktop')
  })

  test('minimal config/desktop.ts infers appName, bundleId, icon, screens, urlSchemes, privacy, and updates.feedUrl', async () => {
    const root = makeProject({
      'package.json': JSON.stringify({
        name: 'bughq',
        version: '1.2.0',
        description: 'Error tracking desktop app.',
        homepage: 'https://bughq.org',
      }),
      'resources/desktop/icon.png': 'png-bytes',
      'resources/native/desktop/Main.stx': '<template><Text>Main</Text></template>',
      'resources/native/desktop/Settings.stx': '<template><Text>Settings</Text></template>',
      'app/Desktop/NativeAgent.ts': 'export default () => new Response("ok")',
    })

    const inferred = inferDesktopProjectDefaults(root, {
      APP_NAME: 'BugHQ',
      APP_URL: 'https://bughq.org',
      APPLE_TEAM_ID: '3JJRNQW6B7',
      APPLE_BUILD_NUMBER: '6',
    })

    const shared: DesktopConfig = {
      updates: {
        publicKeys: {
          main: 'ed25519-public:MCowBQYDK2VwAyEAfChxXHa_8XKS6tCGOYfywF6NHsYDsTnW-npqeu6QJvc',
        },
        channel: 'stable',
      },
      macos: {},
      webview: {},
    }

    const macos = resolveMacosDesktop(shared.macos!, '1.2.0', { shared, inferred })
    expect(validateMacosDesktop(macos)).toEqual([])
    expect(macos.appName).toBe('BugHQ')
    expect(macos.bundleId).toBe('org.bughq.app')
    expect(macos.teamId).toBe('3JJRNQW6B7')
    expect(macos.version).toBe('1.2.0')
    expect(macos.buildNumber).toBe('6')
    expect(macos.url).toBe('https://bughq.org')
    expect(macos.icon).toBe('resources/desktop/icon.png')
    expect(macos.nativeScreensDir).toBe('resources/native/desktop')
    expect(macos.nativeScreens).toEqual(['Main', 'Settings'])
    expect(macos.initialScreen).toBe('Main')
    expect(macos.urlSchemes).toEqual(['bughq'])
    expect(macos.privacy).toEqual(DEFAULT_APPLE_PRIVACY_MANIFEST)
    expect(macos.updates?.feedUrl).toBe('https://bughq.org/api/updates')
    expect(macosScreens(macos)).toEqual({
      Main: 'resources/native/desktop/Main.stx',
      Settings: 'resources/native/desktop/Settings.stx',
    })

    const webview = resolveWebviewDesktop(shared.webview!, '1.2.0', {}, { shared, inferred })
    expect(validateWebviewDesktop(webview)).toEqual([])
    expect(webview.appName).toBe('BugHQ')
    expect(webview.appId).toBe('org.bughq.desktop')
    expect(webview.version).toBe('1.2.0')
    expect(webview.buildNumber).toBe('6')
    expect(webview.description).toBe('Error tracking desktop app.')
    expect(webview.homepage).toBe('https://bughq.org')
    expect(webview.icon).toBe('resources/desktop/icon.png')
    expect(webview.urlSchemes).toEqual(['bughq'])
    expect(webview.appStore?.teamId).toBe('3JJRNQW6B7')
    expect(webview.updates?.feedUrl).toBe('https://bughq.org/api/updates')
  })

  test('explicit per-target overrides always win over shared and inferred defaults', () => {
    const root = makeProject({
      'package.json': JSON.stringify({ name: 'loghq', version: '1.0.0', homepage: 'https://loghq.org' }),
      'resources/desktop/icon.png': 'png-bytes',
      'resources/native/desktop/Main.stx': '<template />',
    })
    const inferred = inferDesktopProjectDefaults(root, { APPLE_TEAM_ID: '3JJRNQW6B7' })
    const shared: DesktopConfig = {
      appName: 'LogHQ Shared',
      bundleId: 'org.loghq.shared',
      icon: 'custom/shared-icon.png',
      urlSchemes: ['loghq-shared'],
    }

    const macos = resolveMacosDesktop({
      appName: 'LogHQ Custom',
      bundleId: 'org.loghq.custom',
      icon: 'custom/macos.icns',
      urlSchemes: [],
      nativeScreens: ['Overview'],
      nativeScreensDir: 'resources/custom',
      standalone: true,
    }, '1.0.0', { shared, inferred })

    expect(macos.appName).toBe('LogHQ Custom')
    expect(macos.bundleId).toBe('org.loghq.custom')
    expect(macos.icon).toBe('custom/macos.icns')
    expect(macos.urlSchemes).toEqual([])
    expect(macos.nativeScreens).toEqual(['Overview'])
    expect(macos.nativeScreensDir).toBe('resources/custom')
    expect(macos.url).toBe('')
    expect(validateMacosDesktop(macos)).toEqual([])

    const webview = resolveWebviewDesktop({
      appName: 'LogHQ Webview',
      appId: 'org.loghq.wv',
      urlSchemes: [],
    }, '1.0.0', {}, { shared, inferred })

    expect(webview.appName).toBe('LogHQ Webview')
    expect(webview.appId).toBe('org.loghq.wv')
    expect(webview.icon).toBe('custom/shared-icon.png')
    expect(webview.urlSchemes).toEqual([])
    expect(validateWebviewDesktop(webview)).toEqual([])
  })

  test('loadMacosDesktop and loadWebviewDesktop read minimal config/desktop.ts from disk', async () => {
    const root = makeProject({
      'package.json': JSON.stringify({ name: 'statushq', version: '2.0.0', homepage: 'https://statushq.org' }),
      'resources/desktop/icon.png': 'png',
      'resources/native/desktop/Main.stx': '<template />',
      'config/desktop.ts': `export default {
  appName: 'StatusHQ',
  macos: {},
  webview: {},
}\n`,
    })

    const macos = await loadMacosDesktop(root, '2.0.0')
    expect(macos).not.toBeNull()
    expect(macos!.appName).toBe('StatusHQ')
    expect(macos!.bundleId).toBe('org.statushq.app')
    expect(macos!.nativeScreens).toEqual(['Main'])
    expect(validateMacosDesktop(macos!)).toEqual([])

    const webview = await loadWebviewDesktop(root, '2.0.0')
    expect(webview).not.toBeNull()
    expect(webview!.appName).toBe('StatusHQ')
    expect(webview!.appId).toBe('org.statushq.desktop')
    expect(validateWebviewDesktop(webview!)).toEqual([])
  })

  test('derives inferred urlSchemes from resolved appName rather than env APP_NAME (stacksjs/stacks#3792)', async () => {
    const root = makeProject({
      'package.json': JSON.stringify({ name: 'the-open-times', version: '1.0.0', homepage: 'https://postline.app' }),
      'resources/desktop/icon.png': 'png',
      'resources/native/desktop/Main.stx': '<template />',
    })

    const inferred = inferDesktopProjectDefaults(root, {
      APP_NAME: 'The Open Times',
    })
    expect(inferred.urlScheme).toBe('theopentimes')

    // Per-target explicit appName drives urlSchemes on both macos and webview.
    const macos = resolveMacosDesktop({ appName: 'Postline' }, '1.0.0', { inferred })
    expect(macos.appName).toBe('Postline')
    expect(macos.urlSchemes).toEqual(['postline'])

    const webview = resolveWebviewDesktop({ appName: 'Postline' }, '1.0.0', {}, { inferred })
    expect(webview.appName).toBe('Postline')
    expect(webview.urlSchemes).toEqual(['postline'])

    // Shared top-level appName also drives urlSchemes when targets omit appName and urlSchemes.
    const shared: DesktopConfig = { appName: 'Postline', macos: {}, webview: {} }
    expect(resolveMacosDesktop({}, '1.0.0', { shared, inferred }).urlSchemes).toEqual(['postline'])
    expect(resolveWebviewDesktop({}, '1.0.0', {}, { shared, inferred }).urlSchemes).toEqual(['postline'])

    // Explicit urlSchemes still wins over derived appName scheme.
    expect(resolveMacosDesktop({ appName: 'Postline', urlSchemes: ['postline-beta'] }, '1.0.0', { inferred }).urlSchemes).toEqual(['postline-beta'])
    expect(resolveWebviewDesktop({ appName: 'Postline', urlSchemes: ['postline-beta'] }, '1.0.0', {}, { inferred }).urlSchemes).toEqual(['postline-beta'])
  })

  test('Pass 2 infers transparent titlebar, trafficLights, env updates, conventional assets, Assets.car CFBundleIconName, and webview agent/category', () => {
    const root = makeProject({
      'package.json': JSON.stringify({
        name: 'projectshq',
        version: '1.4.0-rc.2',
        homepage: 'https://projectshq.org',
      }),
      'resources/desktop/icon.png': 'png',
      'resources/desktop/sidebar/icon.png': 'png',
      'resources/desktop/launch-lockup.png': 'png',
      'resources/desktop/Assets.car': 'car',
      'resources/native/desktop/Main.stx': '<template />',
      'resources/native/desktop/Settings.stx': '<template />',
      'app/Desktop/Agent.ts': 'export default () => new Response("ok")',
    })

    const inferred = inferDesktopProjectDefaults(root, {
      APP_NAME: 'ProjectsHQ',
      GITHUB_RUN_NUMBER: '94',
      DESKTOP_UPDATE_PUBLIC_KEY: 'ed25519-public:MCowBQYDK2VwAyEAfChxXHa_8XKS6tCGOYfywF6NHsYDsTnW-npqeu6QJvc',
      DESKTOP_UPDATE_FEED_URL: 'https://projectshq.org/releases/macos/latest.json',
      DESKTOP_UPDATE_CHANNEL: 'rc',
    })

    const shared: DesktopConfig = {
      category: 'public.app-category.developer-tools',
      macos: {},
      webview: {},
    }

    const macos = resolveMacosDesktop(shared.macos!, '1.4.0', { shared, inferred })
    expect(validateMacosDesktop(macos)).toEqual([])
    expect(macos.version).toBe('1.4.0')
    expect(macos.buildNumber).toBe('94')
    expect(macos.category).toBe('public.app-category.developer-tools')
    expect(macos.window).toEqual({
      titlebarStyle: 'transparent',
      trafficLights: MACOS_TRANSPARENT_TRAFFIC_LIGHTS,
    })
    expect(macos.assets).toEqual({
      'sidebar': 'resources/desktop/sidebar',
      'launch-lockup.png': 'resources/desktop/launch-lockup.png',
      'Assets.car': 'resources/desktop/Assets.car',
    })
    expect(macos.infoPlist?.CFBundleIconName).toBe('AppIcon')
    expect(macos.updates).toEqual({
      feedUrl: 'https://projectshq.org/releases/macos/latest.json',
      publicKeys: { primary: 'ed25519-public:MCowBQYDK2VwAyEAfChxXHa_8XKS6tCGOYfywF6NHsYDsTnW-npqeu6QJvc' },
      channel: 'rc',
    })
    const hostCfg = JSON.parse(renderHostConfig(macos, 'developer-id')) as Record<string, unknown>
    expect(hostCfg.titlebarStyle).toBe('transparent')
    expect(hostCfg.trafficLights).toEqual([18, 18])

    // Explicit standard titlebar suppresses inferred transparent trafficLights.
    const standard = resolveMacosDesktop({ window: { titlebarStyle: 'standard' } }, '1.4.0', { shared, inferred })
    expect(standard.window).toEqual({ titlebarStyle: 'standard' })
    expect(JSON.parse(renderHostConfig(standard)).trafficLights).toBeUndefined()

    const webview = resolveWebviewDesktop(shared.webview!, '1.4.0', {}, { shared, inferred })
    expect(validateWebviewDesktop(webview)).toEqual([])
    expect(webview.agent.entry).toBe('app/Desktop/Agent.ts')
    expect(webview.macos?.bundleId).toBe('org.projectshq.desktop')
    expect(webview.macos?.category).toBe('public.app-category.developer-tools')
    expect(webview.updates?.feedUrl).toBe('https://projectshq.org/releases/macos/latest.json')
    expect(webview.updates?.channel).toBe('rc')
  })
})
