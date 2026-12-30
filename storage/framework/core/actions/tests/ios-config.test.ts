import type { MobileConfig } from '@stacksjs/types'
import { describe, expect, it } from 'bun:test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertCraftSupportsRouteConstraints, compileNativeScreens, nativeScreenFiles, nativeScreenName } from '../src/build/native-screens'
import { toCraftAndroidConfig } from '../src/build/android-config'
import { assertCraftSupportsChromeFonts, assertCraftSupportsRemoteSiteSelection, assertCraftSupportsTint } from '../src/build/ios-config'
import { assertCraftSupportsAppShortcuts, assertCraftSupportsCapabilities, assertCraftSupportsNativeFonts, CRAFT_SPLASH_LOCKUP_FLOOR, normalizeMobileUrl, portablePaths, resolveMobilePath, resolveNativeFonts, resolveSplashLaunch, resolveSwipeNavigation, toCraftIosConfig, unsupportedCraftCapabilities, validateIosMobileConfig, withActivityTypes, writeIosActivityTypes } from '../src/build/ios-config'

describe('iOS remote site selection', () => {
  const selection = { verificationPath: '/api/workspace/connection', expectedJSON: { product: 'workspace', protocol: 1 }, startPath: '/app' }
  const config = { appName: 'Workspace', bundleId: 'org.example.workspace', deploymentTarget: '17.0', remoteSiteSelection: selection }

  it('passes the opt-in configuration without adding a fixed or trusted origin', () => {
    expect(() => validateIosMobileConfig(config)).not.toThrow()
    const craft = toCraftIosConfig(config)
    expect(craft.remoteSiteSelection).toEqual(selection)
    expect(craft.devServerURL).toBeUndefined()
    expect(craft.trustedOrigins).toEqual([])
    const remoteSiteSelection = { ...selection, startPath: '/app', expectedJSON: { rootPath: '/app' } }
    expect(portablePaths({ remoteSiteSelection }, '/app/generated', '/app').remoteSiteSelection).toEqual(remoteSiteSelection)
  })

  it('requires isolated WebKit support and a dedicated web renderer', () => {
    expect(() => validateIosMobileConfig({ ...config, deploymentTarget: '16.0' })).toThrow('17.0 or later')
    for (const conflicting of [
      { url: 'https://example.org' },
      { webAssets: 'dist' },
      { fallbackWebAssets: 'offline' },
      { renderer: 'native' as const },
      { nativeScreens: { '/app': 'App.stx' } },
      { trustedOrigins: ['https://example.org'] },
      { appBoundDomains: ['example.org'] },
    ]) expect(() => validateIosMobileConfig({ ...config, ...conflicting })).toThrow('ios.remoteSiteSelection')
    expect(() => assertCraftSupportsRemoteSiteSelection(selection)).toThrow('remote site selection support')
    expect(() => assertCraftSupportsRemoteSiteSelection(selection, true)).not.toThrow()
    expect(() => assertCraftSupportsRemoteSiteSelection(undefined)).not.toThrow()
  })
})

describe('build-owned iOS shortcuts', () => {
  it('forwards parameter constraints and rejects hosts that would ignore them', () => {
    const nativeScreenConstraints = { '/:username': { username: { pattern: '[a-z]+', exclude: ['terms'], normalize: 'lowercase' as const } } }
    const nativeScreens = { '/:username': 'resources/views/profile.stx' }
    expect(toCraftIosConfig({ appName: 'HQ', bundleId: 'training.hq.app', nativeScreens, nativeScreenConstraints }).nativeScreenConstraints).toEqual(nativeScreenConstraints)
    expect(toCraftAndroidConfig({ appName: 'HQ', packageName: 'training.hq.app', renderer: 'native', nativeScreens, nativeScreenConstraints }).nativeScreenConstraints).toEqual(nativeScreenConstraints)
    expect(() => assertCraftSupportsRouteConstraints(undefined)).not.toThrow()
    for (const platform of ['ios', 'android'] as const) {
      expect(() => assertCraftSupportsRouteConstraints(nativeScreenConstraints, undefined, platform)).toThrow('nativeRouteConstraints support')
      expect(() => assertCraftSupportsRouteConstraints(nativeScreenConstraints, false, platform)).toThrow('current published craft-native')
      expect(() => assertCraftSupportsRouteConstraints(nativeScreenConstraints, true, platform)).not.toThrow()
    }
  })

  it('forwards opt-in sensors and declared background HealthKit types without enabling them by default', () => {
    const base = { appName: 'Sensors', bundleId: 'org.example.sensors' }
    const config = toCraftIosConfig({ ...base, capabilities: { barometer: true, pedometer: true, healthKit: true, healthKitBackground: true },
      healthKitBackgroundTypes: ['steps', 'sleep'], healthKitBackgroundFrequency: 'hourly' }, ['barometer', 'pedometer', 'healthKitBackground'])
    expect(config).toMatchObject({ enableBarometer: true, enablePedometer: true, enableHealthKitBackground: true, healthKitBackgroundTypes: ['steps', 'sleep'], healthKitBackgroundFrequency: 'hourly' })
    const plain = toCraftIosConfig(base)
    expect(plain.enableBarometer).toBeUndefined()
    expect(plain.enablePedometer).toBeUndefined()
    expect(plain.enableHealthKitBackground).toBeUndefined()
    expect(toCraftIosConfig({ ...base, capabilities: { barometer: false } }, ['barometer']).enableBarometer).toBe(false)
  })

  it('rejects a builder that cannot retain the configured native tint', () => {
    expect(() => assertCraftSupportsTint('#dd0f15', '0.0.377')).toThrow('>= 0.0.380')
    expect(() => assertCraftSupportsTint('#dd0f15', '0.0.380')).not.toThrow()
    expect(() => assertCraftSupportsTint(undefined, '0.0.377')).not.toThrow()
  })
  it('passes the chrome fonts to Craft and refuses a builder that would draw system titles', () => {
    const config = toCraftIosConfig({ appName: 'Club', bundleId: 'org.example.club', url: 'https://club.example/m', fontFamily: 'Brand-Regular, system-ui', headingFontFamily: 'Brand-Bold, Brand-Regular' })
    expect(config.fontFamily).toBe('Brand-Regular, system-ui')
    expect(config.headingFontFamily).toBe('Brand-Bold, Brand-Regular')
    expect('fontFamily' in toCraftIosConfig({ appName: 'HQ', bundleId: 'training.hq.app', url: 'https://hq.training/m' })).toBe(false)
    expect(() => assertCraftSupportsChromeFonts({ fontFamily: 'Brand-Regular' }, '0.0.397')).toThrow('>= 0.0.398')
    expect(() => assertCraftSupportsChromeFonts({ headingFontFamily: 'Brand-Bold' }, '0.0.398')).not.toThrow()
    expect(() => assertCraftSupportsChromeFonts({}, '0.0.300')).not.toThrow()
  })
  it('forwards native App Intents and refuses a builder that would omit them', () => {
    const shortcuts = [{ id: 'saved', title: 'Saved', symbol: 'heart.fill', url: 'example://saved', phrases: ['Saved in {app}'] }]
    const config = { ...MOBILE.ios, urlSchemes: ['example'], appShortcuts: shortcuts }
    expect(toCraftIosConfig(config).appShortcuts).toEqual(shortcuts)
    expect(() => assertCraftSupportsAppShortcuts(shortcuts, '0.0.236')).toThrow('craft-native >= 0.0.237')
    expect(() => assertCraftSupportsAppShortcuts(shortcuts, '0.0.237')).not.toThrow()
    expect(() => assertCraftSupportsAppShortcuts(undefined, '0.0.1')).not.toThrow()
  })
})

/** The shape Craft's template emits: nested dicts, the root dict last. */
const CRAFT_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleIdentifier</key>
    <string>org.example.app</string>
    <key>NSAppTransportSecurity</key>
    <dict>
        <key>NSExceptionDomains</key>
        <dict>
            <key>localhost</key>
            <dict>
                <key>NSExceptionAllowsInsecureHTTPLoads</key>
                <true/>
            </dict>
        </dict>
    </dict>
</dict>
</plist>
`

const MOBILE: MobileConfig = {
  ios: { appName: 'Example', bundleId: 'org.example.app', url: 'example.com' },
  spotlight: {
    kinds: { trail: { slots: 2, route: '/trail/:id' } },
    activityTypes: ['favorites'],
  },
}

describe('iOS mobile build configuration', () => {
  it('turns the card scanner on, and floors it at the first craft-native that has it', () => {
    const base = { appName: 'Club', bundleId: 'org.example.club', url: 'https://example.org/m' }
    expect(toCraftIosConfig({ ...base, capabilities: { cardScanner: true } }).enableCardScanner).toBe(true)
    expect(() => assertCraftSupportsCapabilities({ cardScanner: true }, '0.0.600', 'fixture')).toThrow('ios.capabilities.cardScanner (needs >= 0.0.605)')
    expect(() => assertCraftSupportsCapabilities({ cardScanner: true }, '0.0.605', 'fixture')).not.toThrow()
  })

  it('requires an explicit opt-in to generate the notification attachment extension', () => {
    const base = { appName: 'HQ', bundleId: 'training.hq.app', url: 'https://hq.training/m' }
    expect(toCraftIosConfig(base).enableNotificationAttachments).toBeUndefined()
    expect(toCraftIosConfig({ ...base, capabilities: { pushNotifications: true } }).enableNotificationAttachments).toBeUndefined()
    expect(toCraftIosConfig({ ...base, capabilities: { pushNotifications: true, notificationAttachments: true } }).enableNotificationAttachments).toBe(true)
    expect(toCraftIosConfig({ ...base, capabilities: { pushNotifications: true, notificationAttachments: false } }).enableNotificationAttachments).toBe(false)
    expect(() => assertCraftSupportsCapabilities({ notificationAttachments: true }, '0.0.451', 'fixture')).toThrow('ios.capabilities.notificationAttachments (needs >= 0.0.464)')
    expect(() => assertCraftSupportsCapabilities({ notificationAttachments: true }, '0.0.464', 'fixture')).not.toThrow()
    expect(() => assertCraftSupportsCapabilities({ notificationAttachments: false }, '0.0.451', 'fixture')).not.toThrow()
  })

  it('maps Stacks capabilities onto Craft feature flags', () => {
    const config = toCraftIosConfig({
      appName: 'WildLoop',
      bundleId: 'org.wildloop.app',
      url: 'wildloop.org',
      associatedDomains: ['applinks:wildloop.org'],
      deviceFamilies: ['iphone'],
      watchDeploymentTarget: '9.0',
      capabilities: { backgroundLocation: true, geolocation: true, haptics: true, camera: false, liveActivities: true, watchApp: true, localNetwork: true },
    })

    expect(config.devServerURL).toBe('https://wildloop.org')
    expect(config.enableGeolocation).toBe(true)
    expect(config.enableHaptics).toBe(true)
    expect(config.enableCamera).toBe(false)
    expect(config.enableBackgroundLocation).toBe(true)
    expect(config.enableLiveActivities).toBe(true)
    expect(config.enableWatchApp).toBe(true)
    expect(config.enableLocalNetwork).toBe(true)
    expect(config.watchosVersion).toBe('9.0')
    expect(config.trustedOrigins).toEqual(['https://wildloop.org'])
    expect(config.associatedDomains).toEqual(['applinks:wildloop.org'])
    expect(config.deviceFamilies).toEqual(['iphone'])
  })

  it('turns Apple Music on and carries the app\'s own purpose strings', () => {
    const base = { appName: 'HQ.training', bundleId: 'training.hq.app', url: 'https://hq.training/m' }
    const craft = toCraftIosConfig({
      ...base,
      usageDescriptions: { NSAppleMusicUsageDescription: 'Shows the song playing during a workout.' },
      capabilities: { appleMusic: true },
    })
    expect(craft.enableAppleMusic).toBe(true)
    expect(craft.usageDescriptions).toEqual({ NSAppleMusicUsageDescription: 'Shows the song playing during a workout.' })
    // Unset, Craft's defaults stand: no key at all.
    const plain = toCraftIosConfig(base)
    expect('enableAppleMusic' in plain).toBe(false)
    expect('usageDescriptions' in plain).toBe(false)
  })

  it('carries the purpose strings in other languages to Craft', () => {
    const localized = { de: { NSCameraUsageDescription: 'Zeigt dem Kurier deine Tür.' }, nl: { NSCameraUsageDescription: 'Laat de koerier je deur zien.' } }
    const craft = toCraftIosConfig({ appName: 'Tipami', bundleId: 'org.tipami.app', url: 'https://tipami.org/', localizedUsageDescriptions: localized })
    expect(craft.localizedUsageDescriptions).toEqual(localized)
    expect('localizedUsageDescriptions' in toCraftIosConfig({ appName: 'Tipami', bundleId: 'org.tipami.app', url: 'https://tipami.org/' })).toBe(false)
  })

  it('turns the heart-rate strap on, in the app\'s own words', () => {
    const craft = toCraftIosConfig({
      appName: 'HQ.training',
      bundleId: 'training.hq.app',
      url: 'https://hq.training/m',
      usageDescriptions: { NSBluetoothAlwaysUsageDescription: 'Shows your heart rate from your strap during a workout.' },
      capabilities: { heartRate: true },
    })
    expect(craft.enableHeartRate).toBe(true)
    expect(craft.usageDescriptions).toEqual({ NSBluetoothAlwaysUsageDescription: 'Shows your heart rate from your strap during a workout.' })
    expect('enableHeartRate' in toCraftIosConfig({ appName: 'HQ.training', bundleId: 'training.hq.app', url: 'https://hq.training/m' })).toBe(false)
  })

  // stacksjs/stacks#3146: Craft shipped the host, and no app could switch it on.
  it('turns the shake gesture on, and floors it at the first craft-native that has it', () => {
    const base = { appName: 'HQ.training', bundleId: 'training.hq.app', url: 'https://hq.training/m' }
    expect(toCraftIosConfig({ ...base, capabilities: { shakeGesture: true } }).enableShakeGesture).toBe(true)
    expect('enableShakeGesture' in toCraftIosConfig(base)).toBe(false)
    expect(unsupportedCraftCapabilities({ shakeGesture: true }, '0.0.424')).toEqual([{ capability: 'shakeGesture', needs: '0.0.435' }])
    expect(unsupportedCraftCapabilities({ shakeGesture: true }, '0.0.435')).toEqual([])
  })

  // stacksjs/stacks#3148: native screens add passes through stx's craft.wallet.
  it('turns Apple Wallet on for native screens', () => {
    const base = { appName: 'Club', bundleId: 'org.example.club', url: 'https://club.example/m' }
    expect(toCraftIosConfig({ ...base, capabilities: { wallet: true } }).enableWallet).toBe(true)
    expect('enableWallet' in toCraftIosConfig(base)).toBe(false)
  })

  it('keeps sound playing with the screen locked only when the app asks', () => {
    const base = { appName: 'HQ.training', bundleId: 'training.hq.app', url: 'https://hq.training/m' }
    expect(toCraftIosConfig({ ...base, capabilities: { backgroundAudio: true } }).enableBackgroundAudio).toBe(true)
    expect('enableBackgroundAudio' in toCraftIosConfig(base)).toBe(false)
  })

  it('turns Apple Watch workout scheduling on', () => {
    const craft = toCraftIosConfig({
      appName: 'HQ.training',
      bundleId: 'training.hq.app',
      url: 'https://hq.training/m',
      capabilities: { scheduledWorkouts: true },
    })
    expect(craft.enableScheduledWorkouts).toBe(true)
    expect('enableScheduledWorkouts' in toCraftIosConfig({ appName: 'HQ.training', bundleId: 'training.hq.app', url: 'https://hq.training/m' })).toBe(false)
  })

  it('passes native screens, the first-frame tabs and shared storage through to Craft', () => {
    const config = toCraftIosConfig({
      appName: 'HQ.training',
      bundleId: 'training.hq.app',
      url: 'https://hq.training/m',
      nativeScreens: { '/m': 'Today' },
      tabs: [{ id: '/m', title: 'Today', symbol: 'sun.max' }, { id: '/m/calendar', title: 'Calendar', symbol: 'calendar' }],
      shareStorage: { auth_token: 'auth.token' },
    })

    expect(config.nativeScreens).toEqual({ '/m': 'Today' })
    expect(config.tabs?.map(tab => tab.id)).toEqual(['/m', '/m/calendar'])
    expect(config.shareStorage).toEqual({ auth_token: 'auth.token' })
    // An app without them sends none, rather than empty keys Craft must reason about.
    const plain = toCraftIosConfig({ appName: 'Plain', bundleId: 'org.example.plain', url: 'https://example.org' })
    expect('nativeScreens' in plain).toBe(false)
    expect('tabs' in plain).toBe(false)
  })

  it('compiles each native screen once, from resources/native, before Craft copies the bundle in', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stacks-native-'))
    await Bun.write(join(root, 'resources/native/Today.stx'), '<View />')
    const calls: Array<Record<string, unknown>> = []
    const result = await compileNativeScreens(
      { nativeScreens: { '/m': 'Today', '/m/today': 'Today' } },
      root,
      join(root, 'out'),
      async (options) => {
        calls.push(options)
        return { outFile: options.outFile }
      },
    )

    expect(calls).toHaveLength(1)
    expect(calls[0]!.screens).toEqual({ Today: join(root, 'resources/native/Today.stx') })
    expect(calls[0]!.minify).toBe(true)
    expect(result?.outFile).toBe(join(root, 'out', 'native-screens.js'))
    expect(await compileNativeScreens({}, root, join(root, 'out'), async () => { throw new Error('not called') })).toBeNull()
    expect(() => nativeScreenFiles({ nativeScreens: { '/m/calendar': 'Calendar' } }, root)).toThrow('Calendar')
  })

  it('opens a web view as a native screen, named after its path, beside screens of the old kind', async () => {
    // One source: a route can name the web page's own view instead of a
    // separately written screen, and an app moves over a route at a time.
    const root = await mkdtemp(join(tmpdir(), 'stacks-native-views-'))
    await Bun.write(join(root, 'resources/native/Today.stx'), '<View />')
    await Bun.write(join(root, 'resources/views/calendar.stx'), '<div>Calendar</div>')
    await Bun.write(join(root, 'resources/views/gym/classes.stx'), '<div>Classes</div>')
    const nativeScreens = { '/m': 'Today', '/m/calendar': 'resources/views/calendar.stx', '/calendar': 'resources/views/calendar.stx', '/gym/classes': 'resources/views/gym/classes.stx' }
    expect(nativeScreenName('resources/views/gym/classes.stx')).toBe('views-gym-classes')
    expect(nativeScreenName('Today')).toBe('Today')
    expect(nativeScreenFiles({ nativeScreens }, root)).toEqual({
      'Today': join(root, 'resources/native/Today.stx'),
      'views-calendar': join(root, 'resources/views/calendar.stx'),
      'views-gym-classes': join(root, 'resources/views/gym/classes.stx'),
    })
    const routes = { '/m': 'Today', '/m/calendar': 'views-calendar', '/calendar': 'views-calendar', '/gym/classes': 'views-gym-classes' }
    expect(toCraftIosConfig({ appName: 'HQ', bundleId: 'training.hq.app', url: 'https://hq.training/m', nativeScreens }).nativeScreens).toEqual(routes)
    expect(toCraftAndroidConfig({ appName: 'HQ', packageName: 'training.hq.app', url: 'https://hq.training/m', renderer: 'native', nativeScreens } as any).nativeScreens).toEqual(routes)
    expect(() => nativeScreenFiles({ nativeScreens: { '/missing': 'resources/views/missing.stx' } }, root)).toThrow('resources/views/missing.stx')
  })

  it('gives the web views the keys the page shares with the Keychain', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stacks-native-share-'))
    await Bun.write(join(root, 'resources/views/account.stx'), '<div>Account</div>')
    const calls: Array<Record<string, unknown>> = []
    const compile = async (options: Record<string, unknown>) => {
      calls.push(options)
      return options.routesDir ? { routes: { Account: join(String(options.routesDir), 'Account.js') } } : { outFile: String(options.outFile) }
    }
    const config = { nativeScreens: { '/account': 'resources/views/account.stx' }, shareStorage: { auth_token: 'auth.token' } }
    await compileNativeScreens(config, root, join(root, 'out'), compile)
    await compileNativeScreens(config, root, join(root, 'routes'), compile, 'ios', { routes: true })
    expect(calls.map(call => call.shareStorage)).toEqual([{ auth_token: 'auth.token' }, { auth_token: 'auth.token' }])
    await compileNativeScreens({ nativeScreens: config.nativeScreens }, root, join(root, 'none'), compile)
    expect('shareStorage' in calls[2]!).toBe(false)
  })

  it('compiles a bundle per route for a Craft that runs each screen from its own file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stacks-native-routes-'))
    await Bun.write(join(root, 'resources/native/Today.stx'), '<View />')
    const output = join(root, 'out')
    await Bun.write(join(output, 'native-screens.js'), 'stale one-file bundle')
    const calls: Array<Record<string, unknown>> = []
    const result = await compileNativeScreens({ nativeScreens: { '/m': 'Today' } }, root, output, async (options) => {
      calls.push(options)
      return { routes: { Today: join(String(options.routesDir), 'Today.js') } }
    }, 'ios', { routes: true })
    expect(calls[0]!.routesDir).toBe(join(output, 'native-screens'))
    expect(calls[0]!.outFile).toBeUndefined()
    expect(result?.outFile).toBe(join(output, 'native-screens'))
    // Craft must not find the last build's one-file bundle beside the routes.
    expect(await Bun.file(join(output, 'native-screens.js')).exists()).toBe(false)

    // An stx without routesDir answers the one-file code; it is written instead.
    const fallback = await compileNativeScreens({ nativeScreens: { '/m': 'Today' } }, root, output, async () => ({ code: 'one-file bundle' }), 'ios', { routes: true })
    expect(fallback?.outFile).toBe(join(output, 'native-screens.js'))
    expect(await Bun.file(join(output, 'native-screens.js')).text()).toBe('one-file bundle')
  })

  it('ships the screens\' messages a language at a time only to a Craft that reads them', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stacks-native-messages-'))
    await Bun.write(join(root, 'resources/native/Today.stx'), '<View />')
    const output = join(root, 'out')
    const calls: Array<Record<string, unknown>> = []
    const compile = async (options: Record<string, unknown>) => {
      calls.push(options)
      return options.routesDir ? { routes: { Today: join(String(options.routesDir), 'Today.js') } } : { outFile: String(options.outFile) }
    }
    const config = { nativeScreens: { '/m': 'Today' }, nativeMessages: { dir: 'resources/lang/messages', languages: ['en', 'de'] } }
    await compileNativeScreens(config, root, output, compile, 'ios', { routes: true, runtime: true, messages: true })
    expect(calls[0]!.sharedRuntime).toBe(true)
    expect(calls[0]!.messages).toEqual({ dir: 'resources/lang/messages', languages: ['en', 'de'] })
    // A Craft that does not read them: every language stays in the code.
    await compileNativeScreens(config, root, output, compile, 'ios', { routes: true, runtime: true })
    expect('messages' in calls[1]!).toBe(false)
    // One that does not evaluate the shared runtime gets self-contained route files.
    await compileNativeScreens(config, root, output, compile, 'ios', { routes: true, messages: true })
    expect('sharedRuntime' in calls[2]!).toBe(false)
    expect('messages' in calls[2]!).toBe(false)
    await compileNativeScreens(config, root, output, compile, 'ios')
    expect('messages' in calls[3]!).toBe(false)
  })

  it('builds an all-native app: its renderer, and the app script compiled beside the screens', async () => {
    const config = toCraftIosConfig({
      appName: 'HQ.training',
      bundleId: 'training.hq.app',
      url: 'https://hq.training/m',
      renderer: 'native',
      nativeScreens: { '/m': 'Today' },
      nativeApp: 'resources/native/app.ts',
    })
    expect(config.renderer).toBe('native')
    // Craft runs the bundle's app script under stx's route name.
    expect(config.nativeApp).toBe('__app')
    // The site stays: the start path and the API come from it.
    expect(config.devServerURL).toBe('https://hq.training/m')
    const web = toCraftIosConfig({ appName: 'Web', bundleId: 'org.example.web', url: 'https://example.org' })
    expect('renderer' in web).toBe(false)
    expect('nativeApp' in web).toBe(false)

    const root = await mkdtemp(join(tmpdir(), 'stacks-native-app-'))
    await Bun.write(join(root, 'resources/native/Today.stx'), '<View />')
    await Bun.write(join(root, 'resources/native/app.ts'), 'export default () => {}\n')
    const calls: Array<Record<string, unknown>> = []
    await compileNativeScreens({ nativeScreens: { '/m': 'Today' }, nativeApp: 'resources/native/app.ts' }, root, join(root, 'out'), async (options) => {
      calls.push(options)
      return { outFile: options.outFile }
    })
    expect(calls[0]!.app).toBe(join(root, 'resources/native/app.ts'))
    await expect(compileNativeScreens({ nativeScreens: { '/m': 'Today' }, nativeApp: 'resources/native/missing.ts' }, root, join(root, 'out'), async options => ({ outFile: options.outFile }))).rejects.toThrow('missing.ts')
    await expect(compileNativeScreens({ nativeApp: 'resources/native/app.ts' }, root, join(root, 'out'), async options => ({ outFile: options.outFile }))).rejects.toThrow('nativeScreens')
  })

  it('passes where native screens run their JavaScript through to Craft', () => {
    const base = { appName: 'HQ.training', bundleId: 'training.hq.app', url: 'https://hq.training/m', renderer: 'native' as const, nativeScreens: { '/m': 'Today' } }
    expect(toCraftIosConfig({ ...base, nativeScriptThread: 'background' }).nativeScriptThread).toBe('background')
    // Unset, Craft keeps screens on the main thread.
    expect('nativeScriptThread' in toCraftIosConfig(base)).toBe(false)
  })

  it('refuses an all-native app with no screens, or with a web view\'s assets', () => {
    const base = { appName: 'HQ.training', bundleId: 'training.hq.app', url: 'https://hq.training/m', renderer: 'native' as const }
    expect(() => validateIosMobileConfig(base)).toThrow('nativeScreens')
    expect(() => validateIosMobileConfig({ ...base, nativeScreens: { '/m': 'Today' } })).not.toThrow()
    expect(() => validateIosMobileConfig({ ...base, url: undefined, nativeScreens: { '/': 'Home' } })).not.toThrow()
    expect(() => validateIosMobileConfig({ ...base, url: undefined, nativeScreens: { '/m': 'Today' } })).toThrow("needs ios.url or a '/' entry")
    expect(() => validateIosMobileConfig({ ...base, url: undefined, webAssets: 'dist', nativeScreens: { '/m': 'Today' } })).toThrow('webAssets')
    expect(() => validateIosMobileConfig({ ...base, nativeScreens: { '/m': 'Today' }, fallbackWebAssets: 'offline' })).toThrow('fallbackWebAssets')
    expect(() => validateIosMobileConfig({ ...base, renderer: 'flutter' as any })).toThrow('renderer')
  })

  it('passes the appearance and the dark background through to Craft', () => {
    const config = toCraftIosConfig({
      appName: 'HQ.training',
      bundleId: 'training.hq.app',
      url: 'https://hq.training/m',
      appearance: 'system',
      backgroundColor: '#f8fafc',
      tintColor: '#dd0f15',
      backgroundColorDark: '#020617',
      swipeNavigation: true,
    })

    expect(config.appearance).toBe('system')
    expect(config.tintColor).toBe('#dd0f15')
    expect(config.backgroundColorDark).toBe('#020617')
    expect(config.swipeNavigation).toBe(true)
    expect(config.devServerURL).toBe('https://hq.training/m')
    expect(config.trustedOrigins).toEqual(['https://hq.training'])
    // Unset options are absent, never undefined: Craft would let an
    // undefined erase its default.
    expect('darkMode' in config).toBe(false)
    expect(Object.values(config).includes(undefined)).toBe(false)
  })

  it('passes the native-feel options through to Craft under its own names', () => {
    const config = toCraftIosConfig({
      appName: 'HQ.training',
      bundleId: 'training.hq.app',
      url: 'https://hq.training/m',
      associatedDomains: ['applinks:hq.training', 'webcredentials:hq.training'],
      backgroundRefresh: { enabled: true, identifier: 'training.hq.app.refresh', minimumIntervalMinutes: 30 },
      allowsLinkPreview: false,
      keyboardAccessory: false,
      disableZoom: true,
      splashMaxSeconds: 2,
      requestTimeoutSeconds: 8,
    })

    expect(config.associatedDomains).toEqual(['applinks:hq.training', 'webcredentials:hq.training'])
    expect(config.backgroundRefresh).toEqual({ enabled: true, identifier: 'training.hq.app.refresh', minimumIntervalMinutes: 30 })
    expect(config.allowsLinkPreview).toBe(false)
    expect(config.keyboardAccessory).toBe(false)
    expect(config.disableZoom).toBe(true)
    expect(config.splashMaxSeconds).toBe(2)
    expect(config.requestTimeoutSeconds).toBe(8)
  })

  it('leaves the native-feel options to Craft\'s defaults when unset', () => {
    const config = toCraftIosConfig({ appName: 'Example', bundleId: 'org.example.app', url: 'example.com' })
    for (const key of ['backgroundRefresh', 'allowsLinkPreview', 'keyboardAccessory', 'disableZoom', 'splashMaxSeconds', 'requestTimeoutSeconds'])
      expect(key in config).toBe(false)
  })

  /**
   * The stx router swipes back itself, dragging the previous screen in under
   * the finger. With WebKit's history gesture on as well, the two fought over
   * every edge swipe, so it is off unless an app asks for it.
   */
  it('leaves WebKit\'s swipe off for the router\'s own, unless asked for', () => {
    expect(toCraftIosConfig({ appName: 'Example', bundleId: 'org.example.app', url: 'example.com' }).swipeNavigation).toBe(false)
    expect(resolveSwipeNavigation({ swipeBack: 'router' })).toBe(false)
    expect(resolveSwipeNavigation({ swipeBack: 'webview' })).toBe(true)
    // An app that set it before keeps what it set.
    expect(resolveSwipeNavigation({ swipeNavigation: true })).toBe(true)
    expect(resolveSwipeNavigation({ swipeBack: 'webview', swipeNavigation: false })).toBe(false)
  })

  it('rejects timings and background refresh settings Craft cannot use', () => {
    const base = { appName: 'Example', bundleId: 'org.example.app', url: 'https://example.com' }
    expect(() => validateIosMobileConfig({ ...base, splashMaxSeconds: 0 })).toThrow('ios.splashMaxSeconds')
    expect(() => validateIosMobileConfig({ ...base, requestTimeoutSeconds: -1 })).toThrow('ios.requestTimeoutSeconds')
    expect(() => validateIosMobileConfig({ ...base, backgroundRefresh: { enabled: true, identifier: 'refresh' } })).toThrow('background refresh identifier')
    expect(() => validateIosMobileConfig({ ...base, backgroundRefresh: { enabled: true, minimumIntervalMinutes: 0 } })).toThrow('minimumIntervalMinutes')
    expect(() => validateIosMobileConfig({ ...base, splashMaxSeconds: 3, backgroundRefresh: { enabled: true, identifier: 'org.example.app.refresh' } })).not.toThrow()
  })

  /**
   * Declaring app-bound domains is only half of what iOS needs. Service
   * workers, and so offline support, are granted only to a web view that has
   * also opted into the restriction, and `IosMobileConfig` exposed the domains
   * without the opt-in: `WKAppBoundDomains` landed in Info.plist and changed
   * nothing, so a service worker silently never registered
   * (stacksjs/stacks#2878).
   *
   * Craft's config key drops the `s` that Apple's
   * `limitsNavigationsToAppBoundDomains` has. That is Craft's spelling, not a
   * typo, and correcting it here would send a key Craft does not read.
   */
  it('carries the app-bound navigation limit through to Craft', () => {
    const config = toCraftIosConfig({
      appName: 'HQ.training',
      bundleId: 'training.hq.app',
      url: 'https://hq.training',
      appBoundDomains: ['hq.training'],
      limitNavigationsToAppBoundDomains: true,
    })

    expect(config.appBoundDomains).toEqual(['hq.training'])
    expect(config.limitNavigationsToAppBoundDomains).toBe(true)
  })

  it('leaves the limit out when unset, and keeps an explicit false', () => {
    // Absent rather than undefined, like every other option: Craft releases
    // before 0.0.101 let an undefined erase their default. `false` is a
    // decision, though, so it has to survive the same pruning pass - an app
    // whose web view legitimately navigates off its own domains needs to be
    // able to say so.
    const unset = toCraftIosConfig({
      appName: 'HQ.training',
      bundleId: 'training.hq.app',
      url: 'https://hq.training',
    })
    expect('limitNavigationsToAppBoundDomains' in unset).toBe(false)

    const off = toCraftIosConfig({
      appName: 'HQ.training',
      bundleId: 'training.hq.app',
      url: 'https://hq.training',
      limitNavigationsToAppBoundDomains: false,
    })
    expect(off.limitNavigationsToAppBoundDomains).toBe(false)
  })

  /**
   * Declaring app-bound domains is the only reason to list them, and listing
   * them without the restriction gets the plist key and none of the APIs. So
   * the declaration turns it on (stacksjs/stacks#2878).
   */
  it('turns the limit on for an app that declares app-bound domains', () => {
    const config = toCraftIosConfig({
      appName: 'HQ.training',
      bundleId: 'training.hq.app',
      url: 'https://hq.training',
      appBoundDomains: ['hq.training'],
    })

    expect(config.limitNavigationsToAppBoundDomains).toBe(true)
  })

  it('does not turn it on from trustedOrigins, or from an empty declaration', () => {
    // `trustedOrigins` is seeded from `config.url` for every app, so keying
    // the default on it would confine every Craft web view on upgrade rather
    // than the ones that asked. `appBoundDomains: []` declares none, which is
    // a statement and not an absence.
    const origins = toCraftIosConfig({
      appName: 'HQ.training',
      bundleId: 'training.hq.app',
      url: 'https://hq.training',
      trustedOrigins: ['https://cdn.hq.training'],
    })
    expect('limitNavigationsToAppBoundDomains' in origins).toBe(false)

    const none = toCraftIosConfig({
      appName: 'HQ.training',
      bundleId: 'training.hq.app',
      url: 'https://hq.training',
      appBoundDomains: [],
    })
    expect('limitNavigationsToAppBoundDomains' in none).toBe(false)
  })

  it('lets an explicit false beat the default', () => {
    // The escape hatch for an app whose web view legitimately navigates off
    // its own domains: without this it would start being blocked by an
    // upgrade it did not ask for.
    const config = toCraftIosConfig({
      appName: 'HQ.training',
      bundleId: 'training.hq.app',
      url: 'https://hq.training',
      appBoundDomains: ['hq.training'],
      limitNavigationsToAppBoundDomains: false,
    })

    expect(config.limitNavigationsToAppBoundDomains).toBe(false)
  })

  it('rejects insecure production URLs and malformed associated domains', () => {
    expect(() => validateIosMobileConfig({
      appName: 'WildLoop',
      bundleId: 'org.wildloop.app',
      url: 'http://wildloop.org',
    })).toThrow('must use HTTPS')
    expect(() => validateIosMobileConfig({
      appName: 'WildLoop',
      bundleId: 'org.wildloop.app',
      url: 'https://wildloop.org',
      associatedDomains: ['https://wildloop.org'],
    })).toThrow('Invalid iOS associated domain')
  })

  it('normalizes URLs and project-relative asset paths', () => {
    expect(normalizeMobileUrl('https://wildloop.org/')).toBe('https://wildloop.org')
    expect(resolveMobilePath('/project', 'dist/mobile')).toBe('/project/dist/mobile')
  })

  it('requires exactly one web source', () => {
    expect(() => validateIosMobileConfig({
      appName: 'WildLoop',
      bundleId: 'org.wildloop.app',
      url: 'wildloop.org',
      webAssets: 'dist',
    })).toThrow('either ios.url or ios.webAssets')
  })

  it('allows a bundled offline fallback only for remote applications', () => {
    expect(() => validateIosMobileConfig({
      appName: 'WildLoop',
      bundleId: 'org.wildloop.app',
      url: 'wildloop.org',
      fallbackWebAssets: 'dist',
    })).not.toThrow()
    expect(() => validateIosMobileConfig({
      appName: 'WildLoop',
      bundleId: 'org.wildloop.app',
      webAssets: 'dist',
      fallbackWebAssets: 'fallback',
    })).toThrow('fallbackWebAssets requires ios.url')
  })

  it('requires a supported watchOS target for companion apps', () => {
    expect(() => validateIosMobileConfig({
      appName: 'WildLoop',
      bundleId: 'org.wildloop.app',
      url: 'wildloop.org',
      watchDeploymentTarget: '8.0',
      capabilities: { watchApp: true },
    })).toThrow('watchOS 9.0 or newer')
  })

  it('requires at least one supported Apple device family', () => {
    expect(() => validateIosMobileConfig({
      appName: 'WildLoop',
      bundleId: 'org.wildloop.app',
      url: 'wildloop.org',
      deviceFamilies: [],
    })).toThrow('iphone and/or ipad')
  })
})

describe('the activity types a tapped entry needs declared', () => {
  it('declares them in the root dictionary, not a nested one', () => {
    const plist = withActivityTypes(CRAFT_PLIST, ['org.example.app.favorites'])

    expect(plist).toContain('    <key>NSUserActivityTypes</key>')
    expect(plist).toContain('        <string>org.example.app.favorites</string>')
    // Still well-formed, and the declaration is inside the document's own dict.
    expect(plist.split('<dict>')).toHaveLength(plist.split('</dict>').length)
    expect(plist.trimEnd().endsWith('</dict>\n</plist>')).toBe(true)
    expect(plist.indexOf('NSUserActivityTypes')).toBeGreaterThan(plist.indexOf('NSAppTransportSecurity'))
  })

  it('replaces what an earlier build declared instead of stacking a second list', () => {
    const once = withActivityTypes(CRAFT_PLIST, ['org.example.app.trail-slot-0', 'org.example.app.trail-slot-1'])
    const again = withActivityTypes(once, ['org.example.app.trail-slot-0'])

    expect(again.split('<key>NSUserActivityTypes</key>')).toHaveLength(2)
    expect(again).not.toContain('trail-slot-1')
    expect(withActivityTypes(once, ['org.example.app.trail-slot-0', 'org.example.app.trail-slot-1'])).toBe(once)
  })

  it('takes the key back out for a build that indexes nothing', () => {
    const once = withActivityTypes(CRAFT_PLIST, ['org.example.app.trail-slot-0'])
    expect(withActivityTypes(once, [])).not.toContain('NSUserActivityTypes')
    expect(withActivityTypes(CRAFT_PLIST, [])).toBe(CRAFT_PLIST)
  })

  it('escapes a bundle id that would not be XML', () => {
    expect(withActivityTypes(CRAFT_PLIST, ['org.ex&ample.app.favorites'])).toContain('org.ex&amp;ample.app.favorites')
  })

  it('refuses a file that is not a plist, rather than appending to it', () => {
    expect(() => withActivityTypes('not a plist', ['org.example.app.favorites'])).toThrow(/root dictionary/)
  })

  it('writes every slot and every donated action into the generated project', async () => {
    const output = await mkdtemp(join(tmpdir(), 'ios-plist-'))
    expect(writeIosActivityTypes(output, MOBILE)).toBeNull()

    await writeFile(join(output, 'Info.plist'), CRAFT_PLIST)
    expect(writeIosActivityTypes(output, MOBILE)).toEqual([
      'org.example.app.favorites',
      'org.example.app.trail-slot-0',
      'org.example.app.trail-slot-1',
    ])

    const written = await Bun.file(join(output, 'Info.plist')).text()
    expect(written).toContain('<string>org.example.app.trail-slot-1</string>')
  })

  it('writes nothing for an app that configured no index', async () => {
    const output = await mkdtemp(join(tmpdir(), 'ios-plist-'))
    await writeFile(join(output, 'Info.plist'), CRAFT_PLIST)

    expect(writeIosActivityTypes(output, {})).toBeNull()
    expect(writeIosActivityTypes(output, { ios: MOBILE.ios })).toBeNull()
    expect(await Bun.file(join(output, 'Info.plist')).text()).toBe(CRAFT_PLIST)
  })
})

describe('the generated project\'s records', () => {
  it('keeps bundled font sources and licenses portable to another checkout', () => {
    const records = portablePaths({
      nativeFonts: {
        'Allura-Regular': {
          src: '/Users/a/app/public/assets/fonts/allura/Allura-Regular.ttf',
          license: '/Users/a/app/public/assets/fonts/allura/OFL.txt',
        },
      },
    }, '/Users/a/app/storage/framework/mobile/ios', '/Users/a/app')
    expect(records.nativeFonts['Allura-Regular']).toEqual({
      src: '../../../../public/assets/fonts/allura/Allura-Regular.ttf',
      license: '../../../../public/assets/fonts/allura/OFL.txt',
    })
  })

  it('name the app\'s files relative to the project folder, not the machine', () => {
    const records = portablePaths({
      appIconPath: '/Users/a/app/public/icon.png',
      splashImagePath: '/Users/a/app/public/splash.svg',
      splashImagePathDark: '/Users/a/app/public/splash-dark.svg',
      nativeBundle: '/Users/a/app/storage/framework/mobile/ios/native-screens.js',
      devServerURL: 'https://hq.training/m',
      source: { kind: 'bundled', path: '/Users/a/app/dist/mobile' },
      outsidePath: '/opt/elsewhere/file.png',
      name: '/Users/a/app/not-a-path-key',
    }, '/Users/a/app/storage/framework/mobile/ios', '/Users/a/app')
    expect(records.appIconPath).toBe('../../../../public/icon.png')
    expect(records.splashImagePath).toBe('../../../../public/splash.svg')
    expect(records.splashImagePathDark).toBe('../../../../public/splash-dark.svg')
    expect(records.nativeBundle).toBe('native-screens.js')
    expect(records.source.path).toBe('../../../../dist/mobile')
    expect(records.devServerURL).toBe('https://hq.training/m')
    expect(records.outsidePath).toBe('/opt/elsewhere/file.png')
    expect(records.name).toBe('/Users/a/app/not-a-path-key')
  })
})

describe('a capability the installed Craft cannot build', () => {
  it('is named with the version that first supports it', () => {
    expect(unsupportedCraftCapabilities({ scheduledWorkouts: true, healthKit: true }, '0.0.162')).toEqual([
      { capability: 'scheduledWorkouts', needs: '0.0.163' },
    ])
    expect(unsupportedCraftCapabilities({ scheduledWorkouts: true }, '0.0.163')).toEqual([])
    expect(unsupportedCraftCapabilities({ scheduledWorkouts: false }, '0.0.150')).toEqual([])
    expect(unsupportedCraftCapabilities(undefined, '0.0.100')).toEqual([])
  })

  it('fails the build instead of leaving it out of the app', () => {
    const source = '/app/node_modules/@stacksjs/mobile/node_modules/craft-native/package.json'
    expect(() => assertCraftSupportsCapabilities({ scheduledWorkouts: true, backgroundAudio: true, heartRate: true }, '0.0.161', source))
      .toThrow('craft-native 0.0.161 (/app/node_modules/@stacksjs/mobile/node_modules/craft-native/package.json), which would build the app without ios.capabilities.backgroundAudio (needs >= 0.0.162), ios.capabilities.scheduledWorkouts (needs >= 0.0.163). Install craft-native >= 0.0.163')
    expect(() => assertCraftSupportsCapabilities({ scheduledWorkouts: true }, '0.0.164', source)).not.toThrow()
  })
})

describe('native font packaging configuration', () => {
  it('forwards font declarations on both platforms and resolves sources against the app root', () => {
    const fonts = { 'Allura-Regular': { src: 'fonts/Allura.ttf', license: 'fonts/OFL.txt' } }
    expect(toCraftIosConfig({ appName: 'HQ', bundleId: 'training.hq.app', nativeFonts: fonts }).nativeFonts).toEqual(fonts)
    expect(resolveNativeFonts(fonts, '/app')).toEqual({ 'Allura-Regular': { src: '/app/fonts/Allura.ttf', license: '/app/fonts/OFL.txt' } })
    expect(resolveNativeFonts(undefined, '/app')).toBeUndefined()
  })

  it('refuses builders that would silently omit the requested fonts', () => {
    const fonts = { 'Allura-Regular': { src: 'fonts/Allura.ttf' } }
    expect(() => assertCraftSupportsNativeFonts(fonts, '0.0.228')).toThrow('nativeFonts needs craft-native >= 0.0.229')
    expect(() => assertCraftSupportsNativeFonts(fonts)).toThrow('nativeFonts needs')
    expect(() => assertCraftSupportsNativeFonts(fonts, '0.0.229')).not.toThrow()
    expect(() => assertCraftSupportsNativeFonts({}, '0.0.1')).not.toThrow()
  })
})

it('enables native passkeys only on builders with the system-sheet capability', () => {
  const config = toCraftIosConfig({ appName: 'Example', bundleId: 'org.example.app', url: 'https://example.com', associatedDomains: ['webcredentials:example.com'], capabilities: { passkeys: true } })
  expect(config.enablePasskeys).toBe(true)
  expect(config.associatedDomains).toEqual(['webcredentials:example.com'])
  expect(() => assertCraftSupportsCapabilities({ passkeys: true }, '0.0.450', 'fixture')).toThrow('ios.capabilities.passkeys')
  expect(() => assertCraftSupportsCapabilities({ passkeys: true }, '0.0.451', 'fixture')).not.toThrow()
})

it('refuses passkeys without a webcredentials associated domain', () => {
  const base = { appName: 'Example', bundleId: 'org.example.app', url: 'https://example.com', capabilities: { passkeys: true } }
  expect(() => validateIosMobileConfig(base)).toThrow('webcredentials:')
  expect(() => validateIosMobileConfig({ ...base, associatedDomains: ['applinks:example.com'] })).toThrow('webcredentials:')
  expect(() => validateIosMobileConfig({ ...base, associatedDomains: ['applinks:example.com', 'webcredentials:example.com'] })).not.toThrow()
  expect(() => validateIosMobileConfig({ ...base, capabilities: { passkeys: false } })).not.toThrow()
})

describe('the signed-out launch gate (Craft nativeGate)', () => {
  const base = { appName: 'Example', bundleId: 'org.example.app', url: 'https://example.com/m/today' }
  const gate = { token: 'auth.token', redirect: '/m/login', publicPaths: ['/m/login'] }

  it('reaches the Craft config as declared', () => {
    expect(toCraftIosConfig({ ...base, nativeGate: gate }).nativeGate).toEqual(gate)
  })

  it('leaves the Craft config unchanged when none is declared', () => {
    const config = toCraftIosConfig(base)
    expect('nativeGate' in config).toBe(false)
  })

  it('is a gate Craft itself accepts, by the names Craft reads', async () => {
    const { hybridConfigProblems } = await import('craft-native/ios') as { hybridConfigProblems: (config: Record<string, unknown>) => string[] }
    const config = toCraftIosConfig({ ...base, nativeGate: gate })
    expect(hybridConfigProblems(config).filter(problem => problem.includes('nativeGate'))).toEqual([])
    // And Craft does read it: a redirect outside publicPaths is its error.
    const wrong = toCraftIosConfig({ ...base, nativeGate: { redirect: '/m/login', publicPaths: ['/m/start'] } })
    expect(hybridConfigProblems(wrong).some(problem => problem.includes('nativeGate.redirect'))).toBe(true)
  })
})

describe('iOS splash lockup, waitsForReady, and preloadRoutes', () => {
  const base = { appName: 'Example', bundleId: 'org.example.app', url: 'https://example.com' }

  it('resolves splash lockup paths, backgrounds, waitsForReady, and deduplicated preloadRoutes', () => {
    const resolved = resolveSplashLaunch({
      background: '#ffffff',
      backgroundDark: '#0b0d10',
      lockup: {
        image: 'resources/mobile/lockup.svg',
        imageDark: 'resources/mobile/lockup-dark.svg',
        markX: 4,
        markY: 2,
        nameStart: 40,
      },
      waitsForReady: true,
      preloadRoutes: ['/settings', '/notifications', '/settings'],
    }, '/app', CRAFT_SPLASH_LOCKUP_FLOOR)

    expect(resolved).toEqual({
      splashBackgroundColor: '#ffffff',
      splashBackgroundColorDark: '#0b0d10',
      splashLockup: {
        imagePath: '/app/resources/mobile/lockup.svg',
        imagePathDark: '/app/resources/mobile/lockup-dark.svg',
        markX: 4,
        markY: 2,
        nameStart: 40,
      },
      splashWaitsForReady: true,
      splashPreloadRoutes: ['/settings', '/notifications'],
    })

    const portable = portablePaths(resolved, '/app/storage/framework/mobile/ios', '/app')
    expect(portable.splashLockup?.imagePath).toBe('../../../../resources/mobile/lockup.svg')
    expect(portable.splashLockup?.imagePathDark).toBe('../../../../resources/mobile/lockup-dark.svg')
  })

  it('omits unset splash launch keys and ignores false or undefined splash configs', () => {
    expect(resolveSplashLaunch(undefined, '/app', '0.0.604')).toEqual({})
    expect(resolveSplashLaunch(false, '/app', '0.0.604')).toEqual({})
    const minimal = resolveSplashLaunch({ waitsForReady: true }, '/app', '0.0.604')
    expect(minimal).toEqual({ splashWaitsForReady: true })
    expect('splashLockup' in minimal).toBe(false)
    expect('splashBackgroundColor' in minimal).toBe(false)
    expect('splashPreloadRoutes' in minimal).toBe(false)
  })

  it('enforces the Craft version floor and validates hex colors, lockup image, and preloadRoutes', () => {
    expect(() => resolveSplashLaunch({ waitsForReady: true }, '/app', '0.0.603')).toThrow(`craft-native >= ${CRAFT_SPLASH_LOCKUP_FLOOR}`)
    expect(() => resolveSplashLaunch({ lockup: { image: 'lockup.png' } }, '/app', '0.0.603')).toThrow(`craft-native >= ${CRAFT_SPLASH_LOCKUP_FLOOR}`)
    expect(() => resolveSplashLaunch({ lockup: { image: ' ' } }, '/app', '0.0.604')).toThrow('ios.splash.lockup.image')
    expect(() => resolveSplashLaunch({ preloadRoutes: ['settings'] }, '/app', '0.0.604')).toThrow('must start with "/"')
    expect(() => validateIosMobileConfig({ ...base, splash: { background: 'white' } })).toThrow('ios.splash.background')
    expect(() => validateIosMobileConfig({ ...base, splash: { backgroundDark: '#123' } })).toThrow('ios.splash.backgroundDark')
    expect(() => validateIosMobileConfig({ ...base, splash: { lockup: { image: '' } } })).toThrow('ios.splash.lockup.image')
    expect(() => validateIosMobileConfig({ ...base, splash: { preloadRoutes: ['settings'] } })).toThrow('must start with "/"')
    expect(() => validateIosMobileConfig({
      ...base,
      splash: { background: '#ffffff', backgroundDark: '#000000', waitsForReady: true, preloadRoutes: ['/settings'] },
    })).not.toThrow()
  })
})

