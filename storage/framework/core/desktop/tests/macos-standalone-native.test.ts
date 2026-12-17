import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assembleMacosApp,
  hostArguments,
  renderHostConfig,
  renderMacosEntitlements,
  resolveMacosDesktop,
  validateMacosDesktop,
} from '../src/index'

const standaloneBase = {
  appName: 'SettlersNative',
  bundleId: 'com.stacksjs.settlers.native',
  teamId: '3JJRNQW6B7',
  standalone: true,
  audio: true,
  notifications: true,
  nativeScreens: { '/': 'Game', '/settings': 'Settings' },
  nativeApp: 'resources/native/app.ts',
  permissions: { network: false },
}

describe('standalone offline native macOS desktop apps (#2957)', () => {
  test('accepts standalone: true without url or agent while preserving legacy url requirement', () => {
    const resolved = resolveMacosDesktop(standaloneBase, '1.0.0')
    expect(resolved.standalone).toBe(true)
    expect(resolved.url).toBe('')
    expect(resolved.initialScreen).toBe('Game')
    expect(validateMacosDesktop(resolved)).toEqual([])

    const nonStandaloneMissingUrl = resolveMacosDesktop({
      appName: 'HostedApp',
      bundleId: 'com.stacksjs.hosted',
      nativeScreens: ['Main'],
    }, '1.0.0')
    expect(validateMacosDesktop(nonStandaloneMissingUrl).join('\n')).toContain('macos.url')
  })

  test('validates macos.assets names, paths, forbidden secrets, and collisions with agent.resources', () => {
    const check = (assets: Record<string, string>, extra: Record<string, unknown> = {}) =>
      validateMacosDesktop(resolveMacosDesktop({ ...standaloneBase, assets, ...extra } as never, '1.0.0')).join('\n')

    expect(check({ sprites: 'assets/sprites', 'campaign.json': 'assets/campaign.json' })).toBe('')
    expect(check({ '../escape': 'assets/a' })).toContain('"../escape"')
    expect(check({ 'a/b': 'assets/a' })).toContain('"a/b"')
    expect(check({ '.hidden': 'assets/a' })).toContain('".hidden"')
    expect(check({ 'native-screen.js': 'assets/a' })).toContain('"native-screen.js"')
    expect(check({ 'craft-app.json': 'assets/a' })).toContain('"craft-app.json"')
    expect(check({ sprites: '   ' })).toContain('macos.assets.sprites')
    expect(check({ '.env': '.env' })).toContain('".env"')
    expect(check({ sprites: 'assets/sprites' }, { agent: { resources: { sprites: 'other/sprites' } } })).toContain('macos.assets')
  })

  test('renders offline craft-app.json and CLI flags without an apiUrl or WebView', () => {
    const resolved = resolveMacosDesktop(standaloneBase, '1.0.0')
    const hostCfg = JSON.parse(renderHostConfig(resolved)) as Record<string, unknown>
    expect(hostCfg.apiUrl).toBeUndefined()
    expect(hostCfg.standalone).toBe(true)
    expect(hostCfg.session).toBe(false)
    expect(hostCfg.webkit).toBeUndefined()
    expect(hostCfg.route).toBe('Game')
    expect(hostCfg.routes).toEqual({ '/': 'Game', '/settings': 'Settings' })
    expect(hostCfg.nativeApp).toBe(true)

    const args = hostArguments(resolved, '/tmp/native-screen.js')
    expect(args).not.toContain('--api-url')
    expect(args).toContain('--native-bundle')
    expect(args).toContain('--no-session')

    const entitlements = renderMacosEntitlements(resolved, 'development')
    expect(entitlements).toContain('com.apple.security.app-sandbox')
    expect(entitlements).not.toContain('com.apple.security.network.client')
  })

  test('assembleMacosApp stages macos.assets into Contents/Resources with SHA-256 receipts, secret filtering, and clean rebuilds', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-macos-standalone-'))
    try {
      const spritesDir = join(dir, 'game-assets', 'sprites')
      mkdirSync(spritesDir, { recursive: true })
      writeFileSync(join(spritesDir, 'knight.png'), 'PNG-KNIGHT-BYTES')
      writeFileSync(join(spritesDir, '.env'), 'SECRET_SHOULD_NOT_SHIP=1')
      writeFileSync(join(dir, 'game-assets', 'campaign.json'), '{"map":"riverlands","wood":12}')
      writeFileSync(join(dir, 'host'), '#!/bin/sh\necho ok\n')
      writeFileSync(join(dir, 'screens.js'), 'globalThis.__TEST_BUNDLE__ = true;\n')

      const config = resolveMacosDesktop({
        ...standaloneBase,
        assets: {
          sprites: 'game-assets/sprites',
          'campaign.json': 'game-assets/campaign.json',
        },
      }, '1.0.0')

      const out = join(dir, 'out')
      const first = assembleMacosApp({
        config,
        root: dir,
        host: join(dir, 'host'),
        nativeBundle: join(dir, 'screens.js'),
        output: out,
        distribution: 'development',
        run: () => {},
      })

      const resourcesDir = join(first.appPath, 'Contents', 'Resources')
      expect(existsSync(join(resourcesDir, 'sprites', 'knight.png'))).toBe(true)
      expect(existsSync(join(resourcesDir, 'sprites', '.env'))).toBe(false)
      expect(readFileSync(join(resourcesDir, 'campaign.json'), 'utf8')).toBe('{"map":"riverlands","wood":12}')
      expect(first.bundledAssets.map(entry => entry.path)).toEqual(['campaign.json', 'sprites/knight.png'])
      expect(first.bundledAssets.every(entry => /^[0-9a-f]{64}$/.test(entry.sha256) && entry.bytes > 0)).toBe(true)

      // Repeated assembly with identical inputs yields identical asset hashes
      const second = assembleMacosApp({
        config,
        root: dir,
        host: join(dir, 'host'),
        nativeBundle: join(dir, 'screens.js'),
        output: out,
        distribution: 'development',
        run: () => {},
      })
      expect(second.bundledAssets).toEqual(first.bundledAssets)

      // Rebuilding without `sprites` removes stale files cleanly
      const reducedConfig = resolveMacosDesktop({
        ...standaloneBase,
        assets: { 'campaign.json': 'game-assets/campaign.json' },
      }, '1.0.0')
      const third = assembleMacosApp({
        config: reducedConfig,
        root: dir,
        host: join(dir, 'host'),
        nativeBundle: join(dir, 'screens.js'),
        output: out,
        distribution: 'development',
        run: () => {},
      })
      expect(existsSync(join(resourcesDir, 'sprites'))).toBe(false)
      expect(third.bundledAssets.map(entry => entry.path)).toEqual(['campaign.json'])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('assembleMacosApp rejects missing asset sources, secret files, and symlinks escaping project root', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-macos-standalone-err-'))
    const outside = mkdtempSync(join(tmpdir(), 'stacks-macos-outside-'))
    try {
      writeFileSync(join(dir, 'host'), '#!/bin/sh\necho ok\n')
      writeFileSync(join(dir, 'screens.js'), 'globalThis.__TEST_BUNDLE__ = true;\n')
      writeFileSync(join(dir, 'signing.p8'), 'PRIVATE KEY')
      writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE')
      symlinkSync(join(outside, 'secret.txt'), join(dir, 'escaped-link.txt'))

      const runWith = (assets: Record<string, string>) => assembleMacosApp({
        config: resolveMacosDesktop({ ...standaloneBase, assets }, '1.0.0'),
        root: dir,
        host: join(dir, 'host'),
        nativeBundle: join(dir, 'screens.js'),
        output: join(dir, 'out'),
        distribution: 'development',
        run: () => {},
      })

      expect(() => runWith({ missing: 'does/not/exist' })).toThrow(/macos\.assets\.missing does not exist/)
      expect(() => runWith({ key: 'signing.p8' })).toThrow(/private key or local env/)
      expect(() => runWith({ escape: 'escaped-link.txt' })).toThrow(/escapes the project root/)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })
})
