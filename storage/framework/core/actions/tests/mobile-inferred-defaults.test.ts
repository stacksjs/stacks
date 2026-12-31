import type { MobileConfig } from '@stacksjs/types'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_IOS_PRIVACY_MANIFEST,
  MOBILE_DEFAULTS,
  resolveAndroidMobileConfig,
  resolveIosMobileConfig,
} from '@stacksjs/mobile'
import { toCraftAndroidConfig, validateAndroidMobileConfig } from '../src/build/android-config'
import { toCraftIosConfig, validateIosMobileConfig } from '../src/build/ios-config'
import { probeMobileProjectDefaults } from '../src/build/mobile-project-defaults'

const tempDirs: string[] = []

function makeProject(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-mobile-inferred-'))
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

describe('inferred mobile defaults', () => {
  test('minimal shared HQ MobileConfig resolves cleanly for both iOS and Android without duplication', () => {
    const root = makeProject({
      'package.json': JSON.stringify({ name: 'bughq', version: '1.2.0', homepage: 'https://bughq.org' }),
      'resources/desktop/icon.png': 'png',
      'resources/native/mobile/Issues.stx': '<template />',
      'resources/native/mobile/Quotas.stx': '<template />',
      'resources/native/mobile/Settings.stx': '<template />',
    })

    const mobile: MobileConfig = {
      url: 'https://bughq.org',
      tintColor: '#D7585E',
      backgroundColor: '#fff8f7',
      backgroundColorDark: '#1e0e13',
      nativeScreens: { '/': 'Issues', '/quotas': 'Quotas', '/settings': 'Settings' },
      tabs: [
        { id: '/', title: 'Issues', symbol: 'ladybug.fill' },
        { id: '/quotas', title: 'Quotas', symbol: 'gauge.with.dots.needle.67percent' },
        { id: '/settings', title: 'Settings', symbol: 'gearshape.fill' },
      ],
      splash: { logo: 'resources/desktop/launch-logo.png', waitsForReady: true },
      capabilities: { haptics: true, share: true, secureStorage: true, clipboard: true, deepLinks: true },
      ios: { testFlightGroups: ['Team'] },
      android: {},
    }

    const env = { APP_NAME: 'BugHQ', APPLE_TEAM_ID: '3JJRNQW6B7', APPLE_BUILD_NUMBER: '6' }
    const inferred = probeMobileProjectDefaults(root)

    const ios = resolveIosMobileConfig(mobile, { env, inferred })
    expect(() => validateIosMobileConfig(ios)).not.toThrow()
    expect(ios.appName).toBe('BugHQ')
    expect(ios.bundleId).toBe('org.bughq.app')
    expect(ios.version).toBe('1.2.0')
    expect(ios.buildNumber).toBe('6')
    expect(ios.teamId).toBe('3JJRNQW6B7')
    expect(ios.deploymentTarget).toBe(MOBILE_DEFAULTS.iosDeploymentTarget)
    expect(ios.renderer).toBe('native')
    expect(ios.nativeScreensDir).toBe('resources/native/mobile')
    expect(ios.appearance).toBe('system')
    expect(ios.darkMode).toBe(true)
    expect(ios.appIcon).toBe('resources/desktop/icon.png')
    expect(ios.urlSchemes).toEqual(['bughq'])
    expect(ios.orientations).toEqual(MOBILE_DEFAULTS.orientations)
    expect(ios.privacy).toEqual(DEFAULT_IOS_PRIVACY_MANIFEST)
    expect(ios.splash).toMatchObject({
      logo: 'resources/desktop/launch-logo.png',
      waitsForReady: true,
      preloadRoutes: ['/quotas', '/settings'],
    })

    const craftIos = toCraftIosConfig(ios)
    expect(craftIos.appName).toBe('BugHQ')
    expect(craftIos.bundleId).toBe('org.bughq.app')
    expect(craftIos.enableHaptics).toBe(true)
    expect(craftIos.enableDeepLinks).toBe(true)

    const android = resolveAndroidMobileConfig(mobile, { env, inferred })
    expect(() => validateAndroidMobileConfig(android)).not.toThrow()
    expect(android.appName).toBe('BugHQ')
    expect(android.packageName).toBe('org.bughq.app')
    expect(android.version).toBe('1.2.0')
    expect(android.versionCode).toBe(1)
    expect(android.minSdk).toBe(MOBILE_DEFAULTS.androidMinSdk)
    expect(android.targetSdk).toBe(MOBILE_DEFAULTS.androidTargetSdk)
    expect(android.renderer).toBe('native')
    expect(android.nativeScreensDir).toBe('resources/native/mobile')
    expect(android.backgroundColor).toBe('#fff8f7')
    expect(android.backgroundColorDark).toBe('#1e0e13')
    expect(android.tintColor).toBe('#D7585E')
    expect(android.appIcon).toBe('resources/desktop/icon.png')
    expect(android.urlSchemes).toEqual(['bughq'])
    expect(android.capabilities?.haptics).toBe(true)

    const craftAndroid = toCraftAndroidConfig(android)
    expect(craftAndroid.packageName).toBe('org.bughq.app')
    expect(craftAndroid.enableShare).toBe(true)
  })

  test('infers iOS 17.0 for remoteSiteSelection without injecting APP_URL and minSdk 30 for healthServices', () => {
    const mobile: MobileConfig = {
      appName: 'Postline',
      bundleId: 'org.stacksjs.postline',
      ios: {
        remoteSiteSelection: {
          verificationPath: '/api/workspace/connection',
          expectedJSON: { product: 'postline' },
          startPath: '/composer',
        },
      },
      android: {
        url: 'https://postline.app',
        capabilities: { healthServices: true },
      },
    }

    const ios = resolveIosMobileConfig(mobile, { env: { APP_URL: 'https://postline.app' } })
    expect(() => validateIosMobileConfig(ios)).not.toThrow()
    expect(ios.deploymentTarget).toBe('17.0')
    expect(ios.url).toBeUndefined()

    const android = resolveAndroidMobileConfig(mobile)
    expect(() => validateAndroidMobileConfig(android)).not.toThrow()
    expect(android.minSdk).toBe(30)
  })

  test('explicit platform overrides beat shared and inferred defaults', () => {
    const mobile: MobileConfig = {
      appName: 'SharedApp',
      bundleId: 'org.shared.app',
      url: 'https://shared.example.com',
      renderer: 'native',
      nativeScreens: { '/': 'Home' },
      tabs: [{ id: '/', title: 'Home' }],
      urlSchemes: ['shared'],
      capabilities: { haptics: true, share: true },
      splash: { logo: 'shared.png', waitsForReady: true },
      ios: {
        appName: 'Custom iOS',
        bundleId: 'org.custom.ios',
        deploymentTarget: '18.0',
        renderer: 'web',
        urlSchemes: [],
        splash: false,
        capabilities: { haptics: false, biometric: true },
      },
      android: {
        appName: 'Custom Android',
        packageName: 'org.custom.android',
        versionCode: 42,
        minSdk: 28,
        targetSdk: 36,
        capabilities: { share: false },
      },
    }

    const ios = resolveIosMobileConfig(mobile)
    expect(ios.appName).toBe('Custom iOS')
    expect(ios.bundleId).toBe('org.custom.ios')
    expect(ios.deploymentTarget).toBe('18.0')
    expect(ios.renderer).toBe('web')
    expect(ios.urlSchemes).toEqual([])
    expect(ios.splash).toBe(false)
    expect(ios.capabilities).toEqual({ haptics: false, share: true, biometric: true })
    expect(() => validateIosMobileConfig(ios)).not.toThrow()

    const android = resolveAndroidMobileConfig(mobile)
    expect(android.appName).toBe('Custom Android')
    expect(android.packageName).toBe('org.custom.android')
    expect(android.versionCode).toBe(42)
    expect(android.minSdk).toBe(28)
    expect(android.targetSdk).toBe(36)
    expect(android.capabilities).toEqual({ haptics: true, share: false })
    expect(() => validateAndroidMobileConfig(android)).not.toThrow()
  })

  test('Pass 2 probes icon-phone.png and launch-logo.png, cascades backgroundRefresh and tintColor -> notificationColor/splash.accent, and reads GITHUB_RUN_NUMBER', () => {
    const root = makeProject({
      'package.json': JSON.stringify({ name: 'projectshq', version: '1.0.0', homepage: 'https://projectshq.org' }),
      'resources/desktop/icon.png': 'desktop-png',
      'resources/desktop/icon-phone.png': 'phone-png',
      'resources/desktop/launch-logo.png': 'splash-png',
      'resources/native/mobile/Boards.stx': '<template />',
    })

    const inferred = probeMobileProjectDefaults(root)
    expect(inferred.appIcon).toBe('resources/desktop/icon-phone.png')
    expect(inferred.splashLogo).toBe('resources/desktop/launch-logo.png')

    const mobile: MobileConfig = {
      appName: 'ProjectsHQ',
      tintColor: '#4a52d6',
      backgroundRefresh: { enabled: true, minimumIntervalMinutes: 120 },
      nativeScreens: { '/': 'Boards' },
      tabs: [{ id: '/', title: 'Projects' }],
      ios: {},
      android: {},
    }

    const env = { GITHUB_RUN_NUMBER: '90' }
    const ios = resolveIosMobileConfig(mobile, { env, inferred })
    expect(() => validateIosMobileConfig(ios)).not.toThrow()
    expect(ios.appIcon).toBe('resources/desktop/icon-phone.png')
    expect(ios.buildNumber).toBe('90')
    expect(ios.backgroundRefresh).toEqual({ enabled: true, minimumIntervalMinutes: 120 })
    expect(ios.splash).toEqual({ logo: 'resources/desktop/launch-logo.png', accent: '#4a52d6' })

    const android = resolveAndroidMobileConfig(mobile, { env, inferred })
    expect(() => validateAndroidMobileConfig(android)).not.toThrow()
    expect(android.appIcon).toBe('resources/desktop/icon-phone.png')
    expect(android.versionCode).toBe(90)
    expect(android.notificationColor).toBe('#4a52d6')
    expect(android.backgroundRefresh).toEqual({ enabled: true, minimumIntervalMinutes: 120 })
    expect(android.splash).toEqual({ logo: 'resources/desktop/launch-logo.png', accent: '#4a52d6' })

    // Explicit splash: false opts out even when launch-logo.png exists on disk.
    const noSplash = resolveIosMobileConfig({ ...mobile, splash: false }, { env, inferred })
    expect(noSplash.splash).toBe(false)
  })
})
