import { describe, expect, test } from 'bun:test'
import {
  acceleratorProblem,
  hostArguments,
  ICONSET_SIZES,
  macosOutputDirectory,
  macosScreens,
  renderHostConfig,
  renderMacosEntitlements,
  renderMacosInfoPlist,
  renderPrivacyManifest,
  resolveMacosDesktop,
  resolveMacosPrewarmWindows,
  resolveMacosSplash,
  validateMacosDesktop,
} from '../src/index'

const base = {
  appName: 'Library',
  bundleId: 'com.stacksjs.library',
  teamId: '3JJRNQW6B7',
  url: 'https://library.example.com/',
  nativeScreens: ['Main', 'Settings'],
}

describe('resolveMacosDesktop', () => {
  test('fills the defaults a Mac App Store app needs', () => {
    const resolved = resolveMacosDesktop(base, '1.2.3-beta.1')
    expect(resolved.version).toBe('1.2.3-beta.1')
    expect(resolved.buildNumber).toBe('1.2.3')
    expect(resolved.category).toBe('public.app-category.productivity')
    expect(resolved.minimumSystemVersion).toBe('13.0')
    expect(resolved.sandbox).toBe(true)
    expect(resolved.initialScreen).toBe('Main')
    expect(resolved.executable).toBe('Library')
  })

  test('the first screen opens when there is no Main', () => {
    expect(resolveMacosDesktop({ ...base, nativeScreens: { Home: 'resources/native/Home.stx' } }).initialScreen).toBe('Home')
  })
})

describe('validateMacosDesktop', () => {
  test('accepts a complete config', () => {
    expect(validateMacosDesktop(resolveMacosDesktop(base, '1.0.0'))).toEqual([])
  })

  test('names every mistake that would otherwise surface as an App Store rejection', () => {
    const errors = validateMacosDesktop(resolveMacosDesktop({ ...base, bundleId: 'library', teamId: 'abc', category: 'Productivity', url: 'ftp://x', nativeScreens: [] }, 'one'))
    expect(errors.join('\n')).toContain('bundleId')
    expect(errors.join('\n')).toContain('teamId')
    expect(errors.join('\n')).toContain('category')
    expect(errors.join('\n')).toContain('url')
    expect(errors.join('\n')).toContain('nativeScreens')
    expect(errors.join('\n')).toContain('version')
  })

  test('a runtime resource is a plain name the build does not already write', () => {
    const agent = (resources: Record<string, string>) => validateMacosDesktop(resolveMacosDesktop({ ...base, agent: { resources } }, '1.0.0')).join('\n')
    expect(agent({ 'lists': 'data/lists', 'rules.json': 'data/rules.json' })).toBe('')
    expect(agent({ '../up': 'x' })).toContain('"../up"')
    expect(agent({ 'a/b': 'x' })).toContain('"a/b"')
    expect(agent({ '.hidden': 'x' })).toContain('".hidden"')
    expect(agent({ 'native-screen.js': 'x' })).toContain('"native-screen.js"')
    expect(agent({ web: 'x' })).toContain('"web"')
    expect(agent({ lists: ' ' })).toContain('macos.agent.resources.lists')
  })

  test('an initial screen has to exist', () => {
    expect(validateMacosDesktop(resolveMacosDesktop({ ...base, initialScreen: 'Nope' }, '1.0.0')).join()).toContain('initialScreen')
  })
})

describe('macosScreens', () => {
  test('names resolve inside the screens directory', () => {
    expect(macosScreens({ nativeScreens: ['Main'], nativeScreensDir: 'ui' })).toEqual({ Main: 'ui/Main.stx' })
    expect(macosScreens({ nativeScreens: { Main: 'resources/views/app.stx' } })).toEqual({ Main: 'resources/views/app.stx' })
  })

  test('auto-detects route-map nativeScreens and populates both screens and routes', () => {
    const resolved = resolveMacosDesktop({
      ...base,
      nativeScreens: { '/': 'Home', '/places/:slug': 'Place', '/settings': 'Settings' },
      nativeApp: 'resources/native/app.ts',
    }, '1.0.0')

    expect(macosScreens(resolved)).toEqual({
      Home: 'resources/native/Home.stx',
      Place: 'resources/native/Place.stx',
      Settings: 'resources/native/Settings.stx',
    })
    expect(resolved.initialScreen).toBe('Home')
    expect(resolved.routes).toEqual({ '/': 'Home', '/places/:slug': 'Place', '/settings': 'Settings' })
    expect(validateMacosDesktop(resolved)).toEqual([])

    const hostCfg = JSON.parse(renderHostConfig(resolved))
    expect(hostCfg.route).toBe('Home')
    expect(hostCfg.routes).toEqual({ '/': 'Home', '/places/:slug': 'Place', '/settings': 'Settings' })
    expect(hostCfg.nativeApp).toBe(true)
  })
})

describe('host settings', () => {
  const config = resolveMacosDesktop({ ...base, window: { width: 1000, titlebarStyle: 'transparent' } }, '1.0.0')
  test('a Finder launch reads them from the bundle, with no session handshake', () => {
    const parsed = JSON.parse(renderHostConfig(config))
    expect(parsed).toMatchObject({ apiUrl: 'https://library.example.com', title: 'Library', route: 'Main', session: false, titlebarStyle: 'transparent', width: 1000, minHeight: 520 })
  })

  test('a development run gets the same as flags', () => {
    const args = hostArguments(config, '/tmp/native-screen.js')
    expect(args).toContain('--no-session')
    expect(args.slice(0, 4)).toEqual(['--api-url', 'https://library.example.com', '--native-bundle', '/tmp/native-screen.js'])
  })
})

describe('menu-bar apps', () => {
  const menuBar = {
    ...base,
    nativeScreens: ['Main', 'QuickGeocode'],
    menuBarOnly: true,
    statusItems: [{
      id: 'geocode',
      icon: 'mappin.and.ellipse',
      tooltip: 'Quick geocode',
      popover: { screen: 'QuickGeocode', width: 320, height: 420 },
      menu: [{ id: 'open-studio', label: 'Open Studio' }, { separator: true }, { id: 'quit', label: 'Quit' }],
    }],
    globalShortcuts: [{ id: 'summon', accelerator: 'CommandOrControl+Shift+Space' }],
  }

  test('the host reads the mode, its items with popovers by route, and the shortcuts', () => {
    const config = resolveMacosDesktop(menuBar, '1.0.0')
    expect(validateMacosDesktop(config)).toEqual([])
    const parsed = JSON.parse(renderHostConfig(config))
    expect(parsed.menuBarOnly).toBe(true)
    expect(parsed.statusItems).toEqual([{
      id: 'geocode',
      icon: 'mappin.and.ellipse',
      tooltip: 'Quick geocode',
      popover: { route: 'QuickGeocode', width: 320, height: 420 },
      menu: [{ id: 'open-studio', label: 'Open Studio' }, { separator: true }, { id: 'quit', label: 'Quit' }],
    }])
    expect(parsed.globalShortcuts).toEqual([{ id: 'summon', accelerator: 'CommandOrControl+Shift+Space' }])
    expect(hostArguments(config, '/tmp/native-screen.js')).toContain('--menu-bar-only')
  })

  test('a menu-bar app has no Dock icon, and an ordinary one says nothing about it', () => {
    expect(renderMacosInfoPlist(resolveMacosDesktop(menuBar, '1.0.0')).xml).toContain('<key>LSUIElement</key><true/>')
    expect(renderMacosInfoPlist(resolveMacosDesktop(base, '1.0.0')).xml).not.toContain('LSUIElement')
    const parsed = JSON.parse(renderHostConfig(resolveMacosDesktop(base, '1.0.0')))
    for (const key of ['menuBarOnly', 'statusItems', 'globalShortcuts']) expect(parsed[key]).toBeUndefined()
  })

  test('names each mistake in the items and shortcuts', () => {
    const errors = validateMacosDesktop(resolveMacosDesktop({
      ...base,
      menuBarOnly: true,
      statusItems: [
        { id: 'a', popover: { screen: 'Missing', width: -1 }, menu: [{ label: 'No id' }] },
        { id: 'a', title: 'Again' },
      ],
      globalShortcuts: [{ id: 's', accelerator: 'k' }, { id: 's', accelerator: 'hyper+k' }, { id: 't', accelerator: 'cmd+' }],
    }, '1.0.0')).join('\n')
    expect(errors).toContain('macos.statusItems[0] needs an icon or a title')
    expect(errors).toContain('macos.statusItems[0].popover.screen "Missing"')
    expect(errors).toContain('macos.statusItems[0].popover.width')
    expect(errors).toContain('macos.statusItems[0].menu[0] needs an id and a label')
    expect(errors).toContain('macos.statusItems[1]: the id "a" is used twice')
    expect(errors).toContain('macos.globalShortcuts[0].accelerator needs cmd, ctrl or alt')
    expect(errors).toContain('macos.globalShortcuts[1]: the id "s" is used twice')
    expect(errors).toContain('"hyper", which is not a modifier')
    expect(errors).toContain('macos.globalShortcuts[2].accelerator is not a shortcut')
    expect(validateMacosDesktop(resolveMacosDesktop({ ...base, menuBarOnly: true }, '1.0.0')).join()).toContain('menuBarOnly needs at least one')
  })

  test('accelerators follow the host\'s rules', () => {
    for (const ok of ['cmd+shift+k', 'CommandOrControl+Shift+Space', 'ctrl+alt+f', 'f5', 'alt+up', 'cmd+plus', 'cmd+,'])
      expect(acceleratorProblem(ok)).toBeNull()
    for (const bad of ['k', 'shift+k', 'cmd+wat', 'super+hyper+k', '', 'cmd++'])
      expect(acceleratorProblem(bad)).not.toBeNull()
  })
})

describe('Info.plist', () => {
  test('carries identity, category and the minimum system', () => {
    const { xml } = renderMacosInfoPlist(resolveMacosDesktop(base, '1.0.0'), { iconFile: 'AppIcon' })
    expect(xml).toContain('<key>CFBundleIdentifier</key><string>com.stacksjs.library</string>')
    expect(xml).toContain('<key>CFBundleExecutable</key><string>Library</string>')
    expect(xml).toContain('public.app-category.productivity')
    expect(xml).toContain('<key>LSMinimumSystemVersion</key><string>13.0</string>')
    expect(xml).toContain('<key>CFBundleIconFile</key><string>AppIcon</string>')
    expect(xml).toContain('ITSAppUsesNonExemptEncryption')
  })

  test('declares URL schemes and usage descriptions, and keeps the keys it owns', () => {
    const { xml, ignored } = renderMacosInfoPlist(resolveMacosDesktop({ ...base, urlSchemes: ['library'], usageDescriptions: { NSCalendarsUsageDescription: 'Show to-dos with dates' }, infoPlist: { CFBundleIdentifier: 'evil' } }, '1.0.0'))
    expect(xml).toContain('<string>library</string>')
    expect(xml).toContain('NSCalendarsUsageDescription')
    expect(xml).not.toContain('evil')
    expect(ignored).toContain('CFBundleIdentifier')
  })

  test('escapes names that would break the document', () => {
    expect(renderMacosInfoPlist(resolveMacosDesktop({ ...base, appName: 'Tom & Jerry' }, '1.0.0')).xml).toContain('Tom &amp; Jerry')
  })
})

describe('entitlements', () => {
  test('a development build is sandboxed with outbound network and nothing that needs a profile', () => {
    const xml = renderMacosEntitlements(resolveMacosDesktop(base, '1.0.0'), 'development')
    expect(xml).toContain('com.apple.security.app-sandbox')
    expect(xml).toContain('com.apple.security.network.client')
    expect(xml).not.toContain('application-identifier')
    expect(xml).not.toContain('keychain-access-groups')
  })

  test('the Mac App Store build adds the application identifier and Keychain group', () => {
    const xml = renderMacosEntitlements(resolveMacosDesktop(base, '1.0.0'), 'app-store')
    expect(xml).toContain('<key>com.apple.application-identifier</key><string>3JJRNQW6B7.com.stacksjs.library</string>')
    expect(xml).toContain('keychain-access-groups')
    expect(xml).toContain('<string>3JJRNQW6B7.com.stacksjs.library</string>')
  })

  test('the Store build needs a team, and an app can add entitlements', () => {
    expect(() => renderMacosEntitlements(resolveMacosDesktop({ ...base, teamId: undefined }, '1.0.0'), 'app-store')).toThrow(/teamId/)
    expect(renderMacosEntitlements(resolveMacosDesktop({ ...base, entitlements: { 'com.apple.security.files.user-selected.read-only': true } }, '1.0.0'), 'development')).toContain('user-selected.read-only')
  })
})

describe('privacy manifest', () => {
  test('is valid with nothing declared: no tracking, nothing collected', () => {
    const xml = renderPrivacyManifest({})
    expect(xml).toContain('<key>NSPrivacyTracking</key><false/>')
    expect(xml).toContain('<key>NSPrivacyCollectedDataTypes</key><array/>')
  })

  test('maps collected data and required-reason APIs onto Apple keys', () => {
    const xml = renderPrivacyManifest({ privacy: { collectedDataTypes: [{ type: 'NSPrivacyCollectedDataTypeEmailAddress', linked: true, purposes: ['NSPrivacyCollectedDataTypePurposeAppFunctionality'] }], accessedApiTypes: [{ type: 'NSPrivacyAccessedAPICategoryUserDefaults', reasons: ['CA92.1'] }] } })
    expect(xml).toContain('NSPrivacyCollectedDataTypeEmailAddress')
    expect(xml).toContain('<key>NSPrivacyCollectedDataTypeLinked</key><true/>')
    expect(xml).toContain('CA92.1')
  })
})

describe('icon and output', () => {
  test('an iconset covers 16 to 512 points at 1x and 2x', () => {
    expect(ICONSET_SIZES).toHaveLength(10)
    expect(ICONSET_SIZES.at(-1)).toEqual({ file: 'icon_512x512@2x.png', pixels: 1024 })
  })

  test('the app goes under storage/framework/desktop/macos unless told otherwise', () => {
    expect(macosOutputDirectory('/p', {})).toBe('/p/storage/framework/desktop/macos')
    expect(macosOutputDirectory('/p', { output: 'dist/mac' })).toBe('/p/dist/mac')
  })
})

describe('assembleMacosApp', () => {
  const { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync, statSync } = require('node:fs')
  const { tmpdir } = require('node:os')
  const { join } = require('node:path')
  const { assembleMacosApp } = require('../src/index')

  function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'macos-bundle-'))
    writeFileSync(join(dir, 'host'), '#!host')
    writeFileSync(join(dir, 'screens.js'), 'screens')
    writeFileSync(join(dir, 'icon.png'), 'png')
    writeFileSync(join(dir, 'profile'), 'profile')
    return dir
  }

  test('lays out the bundle and signs inner to outer with the entitlements', () => {
    const dir = fixture()
    const commands: string[][] = []
    try {
      const result = assembleMacosApp({ config: resolveMacosDesktop({ ...base, icon: 'icon.png' }, '1.0.0'), root: dir, host: join(dir, 'host'), nativeBundle: join(dir, 'screens.js'), output: join(dir, 'out'), distribution: 'development', run: args => commands.push(args) })
      const app = result.appPath
      expect(app.endsWith('Library.app')).toBe(true)
      expect(existsSync(join(app, 'Contents/MacOS/Library'))).toBe(true)
      expect(readFileSync(join(app, 'Contents/Resources/native-screen.js'), 'utf8')).toBe('screens')
      expect(JSON.parse(readFileSync(join(app, 'Contents/Resources/craft-app.json'), 'utf8')).session).toBe(false)
      expect(existsSync(join(app, 'Contents/Resources/PrivacyInfo.xcprivacy'))).toBe(true)
      expect(commands.filter(c => c[0] === 'sips')).toHaveLength(10)
      expect(commands.some(c => c[0] === 'iconutil')).toBe(true)
      const sign = commands.find(c => c[0] === 'codesign' && c.includes('--entitlements'))!
      expect(sign).toContain('--options')
      expect(sign.at(-1)).toBe(app)
      expect(commands.at(-1)).toEqual(['codesign', '--verify', '--deep', '--strict', app])
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test('an agent app carries its runtime resources in Resources, and its manifest names them there', () => {
    const { mkdirSync } = require('node:fs')
    const dir = fixture()
    try {
      writeFileSync(join(dir, 'launcher'), '#!bun')
      mkdirSync(join(dir, 'lists/nested'), { recursive: true })
      writeFileSync(join(dir, 'lists/nested/a.json'), '[1]')
      writeFileSync(join(dir, 'rules.json'), '{}')
      const config = resolveMacosDesktop({ ...base, agent: { resources: { lists: 'lists', 'rules.json': 'rules.json' } } }, '1.0.0')
      const agent = { launcher: join(dir, 'launcher'), manifest: { appName: 'Library', bundleId: base.bundleId, version: '1.0.0', hostArguments: [], appRoutes: false, resources: { 'lists': join(dir, 'lists'), 'rules.json': join(dir, 'rules.json') } } }
      const result = assembleMacosApp({ config, root: dir, host: join(dir, 'host'), nativeBundle: join(dir, 'screens.js'), output: join(dir, 'out'), distribution: 'development', agent, run: () => {} })
      const resources = join(result.appPath, 'Contents/Resources')
      expect(readFileSync(join(resources, 'lists/nested/a.json'), 'utf8')).toBe('[1]')
      expect(readFileSync(join(resources, 'rules.json'), 'utf8')).toBe('{}')
      expect(JSON.parse(readFileSync(join(resources, 'desktop-agent.json'), 'utf8')).resources).toEqual({ 'lists': 'lists', 'rules.json': 'rules.json' })
      const missing = { ...agent, manifest: { ...agent.manifest, resources: { lists: join(dir, 'gone') } } }
      expect(() => assembleMacosApp({ config, root: dir, host: join(dir, 'host'), nativeBundle: join(dir, 'screens.js'), output: join(dir, 'out'), distribution: 'development', agent: missing, run: () => {} })).toThrow(/macos\.agent\.resources\.lists does not exist/)
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test('copies a per-route native-screens directory into Resources and records it in desktop-agent.json', () => {
    const { mkdirSync } = require('node:fs')
    const dir = fixture()
    try {
      writeFileSync(join(dir, 'launcher'), '#!bun')
      mkdirSync(join(dir, 'native-screens'), { recursive: true })
      writeFileSync(join(dir, 'native-screens/__runtime.js'), 'runtime')
      writeFileSync(join(dir, 'native-screens/Main.js'), 'main')
      writeFileSync(join(dir, 'native-screens/Settings.js'), 'settings')
      const config = resolveMacosDesktop({ ...base, agent: true }, '1.0.0')
      const agent = { launcher: join(dir, 'launcher'), manifest: { appName: 'Library', bundleId: base.bundleId, version: '1.0.0', hostArguments: [], appRoutes: false } }
      const result = assembleMacosApp({ config, root: dir, host: join(dir, 'host'), nativeBundle: join(dir, 'native-screens'), output: join(dir, 'out'), distribution: 'development', agent, run: () => {} })
      const resources = join(result.appPath, 'Contents/Resources')
      expect(existsSync(join(resources, 'native-screen.js'))).toBe(false)
      expect(readFileSync(join(resources, 'native-screens/__runtime.js'), 'utf8')).toBe('runtime')
      expect(readFileSync(join(resources, 'native-screens/Main.js'), 'utf8')).toBe('main')
      expect(readFileSync(join(resources, 'native-screens/Settings.js'), 'utf8')).toBe('settings')
      expect(JSON.parse(readFileSync(join(resources, 'desktop-agent.json'), 'utf8')).nativeBundle).toBe('native-screens')
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test('the Store build embeds the profile and refuses to build without one', () => {
    const dir = fixture()
    try {
      const options = { config: resolveMacosDesktop(base, '1.0.0'), root: dir, host: join(dir, 'host'), nativeBundle: join(dir, 'screens.js'), output: join(dir, 'out'), distribution: 'app-store' as const, run: () => {} }
      expect(() => assembleMacosApp(options)).toThrow(/provisioning profile/)
      const result = assembleMacosApp({ ...options, provisioningProfile: join(dir, 'profile'), signingIdentity: '3rd Party Mac Developer Application: X' })
      expect(existsSync(join(result.appPath, 'Contents/embedded.provisionprofile'))).toBe(true)
      expect(result.notes.join()).toContain('icon')
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test('the embedded profile is readable by everyone even when the downloaded one is private', () => {
    const dir = fixture()
    try {
      // A downloaded profile is kept 0600 like a credential; copying it keeps
      // that mode, and App Store Connect rejects the package with 90255.
      chmodSync(join(dir, 'profile'), 0o600)
      const options = { config: resolveMacosDesktop(base, '1.0.0'), root: dir, host: join(dir, 'host'), nativeBundle: join(dir, 'screens.js'), output: join(dir, 'out'), distribution: 'app-store' as const, run: () => {} }
      const result = assembleMacosApp({ ...options, provisioningProfile: join(dir, 'profile'), signingIdentity: '3rd Party Mac Developer Application: X' })
      expect(statSync(join(result.appPath, 'Contents/embedded.provisionprofile')).mode & 0o777).toBe(0o644)
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('development signing identity', () => {
  const { findDevelopmentIdentity, parseDevelopmentIdentity } = require('../src/index')
  const output = `  1) 1111111111111111111111111111111111111111 "Apple Development: Someone (ABCDE12345)"
  2) 2222222222222222222222222222222222222222 "Developer ID Application: Someone (ABCDE12345)"
  3) 3333333333333333333333333333333333333333 "Apple Development: Other (ZZZZZ99999)"
     3 valid identities found`

  test('picks the first Apple Development identity by its hash', () => {
    expect(parseDevelopmentIdentity(output)).toBe('1'.repeat(40))
  })

  test('there may be none, and a failing tool is not an error', () => {
    expect(parseDevelopmentIdentity('     0 valid identities found')).toBeUndefined()
    expect(findDevelopmentIdentity(() => { throw new Error('no security tool') })).toBeUndefined()
  })

  test('validates and writes macos.routes into craft-app.json', () => {
    const valid = resolveMacosDesktop({
      appName: 'Tipami',
      bundleId: 'org.tipami.app.desktop',
      url: 'https://tipami.org',
      nativeScreens: ['Home', 'Discover', 'Place'],
      routes: { '/': 'Home', '/discover': 'Discover', '/places/:slug': 'Place' },
      initialScreen: 'Home',
    }, '1.0.0')
    expect(validateMacosDesktop(valid)).toEqual([])
    expect(JSON.parse(renderHostConfig(valid)).routes).toEqual({
      '/': 'Home',
      '/discover': 'Discover',
      '/places/:slug': 'Place',
    })

    const invalid = resolveMacosDesktop({
      appName: 'Tipami',
      bundleId: 'org.tipami.app.desktop',
      url: 'https://tipami.org',
      nativeScreens: ['Home'],
      routes: { 'discover': 'MissingScreen' },
      initialScreen: 'Home',
    }, '1.0.0')
    const problems = validateMacosDesktop(invalid)
    expect(problems.some(p => p.includes('must start with "/"'))).toBe(true)
    expect(problems.some(p => p.includes('MissingScreen'))).toBe(true)
  })

  test('writes loopback apiUrl into craft-app.json when macos.agent declares a fixed port', () => {
    const withPort = resolveMacosDesktop({
      ...base,
      agent: { entry: 'app/Desktop/NativeAgent.ts', port: 47903 },
    }, '1.0.0')
    const hostCfg = JSON.parse(renderHostConfig(withPort, 'developer-id'))
    expect(hostCfg.apiUrl).toBe('http://127.0.0.1:47903')
    expect(hostCfg.session).toBe(true)

    const withoutPort = resolveMacosDesktop({
      ...base,
      agent: { entry: 'app/Desktop/NativeAgent.ts' },
    }, '1.0.0')
    const ephemeralCfg = JSON.parse(renderHostConfig(withoutPort, 'developer-id'))
    expect(ephemeralCfg.apiUrl).toBeUndefined()
  })
})

describe('macOS launch splash preloading and secondary-window prewarming', () => {
  test('normalizes shorthand and object prewarmWindows plus splash into craft-app.json', () => {
    const config = resolveMacosDesktop({
      ...base,
      nativeScreens: ['Main', 'Settings', 'Inspector'],
      splash: {
        waitsForReady: true,
        maxSeconds: 4,
        background: '#ffffff',
        backgroundDark: '#0b0d10',
        image: 'bundle://brand/lockup.svg',
        imageDark: 'bundle://brand/lockup-dark.svg',
        preloadScreens: ['Settings', 'Settings'],
      },
      prewarmWindows: [
        'Settings',
        {
          name: 'inspector',
          screen: 'Inspector',
          route: '/inspector',
          title: 'Inspector',
          width: 480,
          height: 640,
          params: { compact: true },
          closeBehavior: 'dispose',
          when: 'idle',
        },
      ],
    }, '1.0.0')

    expect(validateMacosDesktop(config)).toEqual([])
    expect(resolveMacosSplash(config.splash)).toEqual({
      waitsForReady: true,
      maxSeconds: 4,
      background: '#ffffff',
      backgroundDark: '#0b0d10',
      image: 'bundle://brand/lockup.svg',
      imageDark: 'bundle://brand/lockup-dark.svg',
      preloadScreens: ['Settings'],
    })
    expect(resolveMacosPrewarmWindows(config.prewarmWindows)).toEqual([
      {
        name: 'settings',
        screen: 'Settings',
        route: 'Settings',
        keepAlive: true,
        closeBehavior: 'hide',
        when: 'splash',
      },
      {
        name: 'inspector',
        screen: 'Inspector',
        route: '/inspector',
        title: 'Inspector',
        width: 480,
        height: 640,
        params: { compact: true },
        keepAlive: false,
        closeBehavior: 'dispose',
        when: 'idle',
      },
    ])

    const hostCfg = JSON.parse(renderHostConfig(config))
    expect(hostCfg.splash).toEqual(resolveMacosSplash(config.splash))
    expect(hostCfg.prewarmWindows).toEqual(resolveMacosPrewarmWindows(config.prewarmWindows))
  })

  test('omits splash and prewarmWindows from craft-app.json when unset', () => {
    const hostCfg = JSON.parse(renderHostConfig(resolveMacosDesktop(base, '1.0.0')))
    expect('splash' in hostCfg).toBe(false)
    expect('prewarmWindows' in hostCfg).toBe(false)
    expect(resolveMacosSplash(undefined)).toBeUndefined()
    expect(resolveMacosSplash({})).toBeUndefined()
    expect(resolveMacosPrewarmWindows(undefined)).toEqual([])
  })

  test('rejects invalid splash and prewarmWindows declarations', () => {
    const problems = validateMacosDesktop(resolveMacosDesktop({
      ...base,
      splash: {
        maxSeconds: 0,
        background: 'white',
        backgroundDark: '#123',
        image: ' ',
        preloadScreens: ['Missing'],
      },
      prewarmWindows: [
        { name: 'main', screen: 'Settings' },
        { screen: 'Unknown' },
        { name: 'settings', screen: 'Settings', width: -10, height: 0, keepAlive: false, closeBehavior: 'hide', when: 'later' as 'splash' },
        { name: 'Settings', screen: 'Settings', keepAlive: true, closeBehavior: 'dispose' },
      ],
    }, '1.0.0'))

    expect(problems.some(p => p.includes('macos.splash.maxSeconds'))).toBe(true)
    expect(problems.some(p => p.includes('macos.splash.background must be a #RRGGBB'))).toBe(true)
    expect(problems.some(p => p.includes('macos.splash.backgroundDark must be a #RRGGBB'))).toBe(true)
    expect(problems.some(p => p.includes('macos.splash.image'))).toBe(true)
    expect(problems.some(p => p.includes('macos.splash.preloadScreens targets "Missing"'))).toBe(true)
    expect(problems.some(p => p.includes('cannot be "main"'))).toBe(true)
    expect(problems.some(p => p.includes('"Unknown" is not one of the native screens'))).toBe(true)
    expect(problems.some(p => p.includes('width must be a positive number'))).toBe(true)
    expect(problems.some(p => p.includes('height must be a positive number'))).toBe(true)
    expect(problems.some(p => p.includes('keepAlive: false conflicts with closeBehavior: "hide"'))).toBe(true)
    expect(problems.some(p => p.includes('keepAlive: true conflicts with closeBehavior: "dispose"'))).toBe(true)
    expect(problems.some(p => p.includes('window name "Settings" is used twice'))).toBe(true)
    expect(problems.some(p => p.includes('when must be "splash" or "idle"'))).toBe(true)
  })

  test('forwards minWidth, minHeight, titlebarStyle, trafficLights and bridges splash.preloadScreens', () => {
    const config = resolveMacosDesktop({
      ...base,
      nativeScreens: ['Main', 'Settings', 'Inspector'],
      splash: {
        preloadScreens: ['Settings', 'Inspector'],
      },
      prewarmWindows: [
        {
          name: 'settings',
          screen: 'Settings',
          title: 'Library Settings',
          width: 780,
          height: 560,
          minWidth: 660,
          minHeight: 460,
          titlebarStyle: 'transparent',
          trafficLights: [16, 16],
        },
      ],
    }, '1.0.0')

    expect(validateMacosDesktop(config)).toEqual([])
    const hostCfg = JSON.parse(renderHostConfig(config))
    expect(hostCfg.prewarmWindows).toEqual([
      {
        name: 'settings',
        screen: 'Settings',
        route: 'Settings',
        title: 'Library Settings',
        width: 780,
        height: 560,
        minWidth: 660,
        minHeight: 460,
        titlebarStyle: 'transparent',
        trafficLights: [16, 16],
        keepAlive: true,
        closeBehavior: 'hide',
        when: 'splash',
      },
      {
        name: 'inspector',
        screen: 'Inspector',
        route: 'Inspector',
        keepAlive: true,
        closeBehavior: 'hide',
        when: 'splash',
      },
    ])

    const invalid = validateMacosDesktop(resolveMacosDesktop({
      ...base,
      prewarmWindows: [
        {
          name: 'settings',
          screen: 'Settings',
          width: 500,
          height: 400,
          minWidth: 600,
          minHeight: 450,
          titlebarStyle: 'floating' as 'transparent',
          trafficLights: [-1, 10],
        },
      ],
    }, '1.0.0'))
    expect(invalid.some(p => p.includes('minWidth (600) cannot exceed width (500)'))).toBe(true)
    expect(invalid.some(p => p.includes('minHeight (450) cannot exceed height (400)'))).toBe(true)
    expect(invalid.some(p => p.includes('titlebarStyle must be "standard" or "transparent"'))).toBe(true)
    expect(invalid.some(p => p.includes('trafficLights must be [x, y]'))).toBe(true)
  })
})
