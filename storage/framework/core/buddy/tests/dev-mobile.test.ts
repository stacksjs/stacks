import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'bun:test'
import { detectAndroidDebugApk, resolveMobileDevUrl, selectIosSimulatorDevice } from '../src/commands/dev-mobile'
import { loadBuddyInventory } from '../src/commands/docs/buddy-commands'

describe('mobile and tray dev/build commands', () => {
  const inventory = loadBuddyInventory()
  const byName = new Map(inventory.commands.map(command => [command.name, command]))

  it('registers dev and build commands for every platform target', () => {
    for (const name of [
      'dev',
      'dev:desktop',
      'dev:tray',
      'dev:ios',
      'dev:android',
      'dev:mobile',
      'build',
      'build:desktop',
      'build:tray',
      'build:ios',
      'build:android',
      'build:mobile',
    ]) {
      expect(byName.has(name), `expected buddy ${name} to be registered`).toBe(true)
    }
  })

  it('keeps dev:system-tray and build:system-tray as aliases', () => {
    expect(byName.get('dev:tray')?.aliases).toContain('dev:system-tray')
    expect(byName.get('build:tray')?.aliases).toContain('build:system-tray')
  })

  it('resolves local dev URLs for iOS Simulator and Android Emulator', () => {
    expect(resolveMobileDevUrl('ios', undefined, 3000, '')).toBe('http://localhost:3000')
    expect(resolveMobileDevUrl('android', undefined, 3000, '')).toBe('http://10.0.2.2:3000')
    expect(resolveMobileDevUrl('ios', 'https://my-app.localhost', 3000, '')).toBe('https://my-app.localhost')
    expect(resolveMobileDevUrl('android', '192.168.1.42:3000', 3000, '')).toBe('http://192.168.1.42:3000')
    expect(resolveMobileDevUrl('ios', undefined, 3000, 'http://localhost:4000')).toBe('http://localhost:4000')
  })

  it('prefers an explicit simulator name, then a booted device, then the newest iPhone', () => {
    const devices = [
      { name: 'iPhone 16 Pro', udid: 'u1', state: 'Shutdown', runtime: 'iOS-18-2' },
      { name: 'iPhone 15', udid: 'u2', state: 'Booted', runtime: 'iOS-18-0' },
    ]
    expect(selectIosSimulatorDevice(devices)?.udid).toBe('u2')
    expect(selectIosSimulatorDevice(devices, 'iPhone 16 Pro')?.udid).toBe('u1')
    expect(selectIosSimulatorDevice(devices, 'iPad Air')).toBeUndefined()
    expect(selectIosSimulatorDevice([devices[0]!])?.udid).toBe('u1')
  })

  it('locates a generated Android debug APK', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-android-dev-'))
    try {
      expect(detectAndroidDebugApk(dir)).toBeUndefined()
      const apkDir = join(dir, 'app/build/outputs/apk/debug')
      mkdirSync(apkDir, { recursive: true })
      const apkPath = join(apkDir, 'app-debug.apk')
      writeFileSync(apkPath, 'apk')
      expect(detectAndroidDebugApk(dir)).toBe(apkPath)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
