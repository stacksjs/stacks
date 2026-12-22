import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { loadMacosDesktop } from '@stacksjs/desktop-build'
import {
  craftMacosEntry,
  DESKTOP_ROOT_ENV,
  loadDesktopEnv,
  prepareMacosNative,
  readDesktopPackageVersion,
  resolveDesktopBuildRoot,
} from '../src/build/macos-native'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('desktop build root resolution (stacksjs/stacks#3714)', () => {
  test('resolveDesktopBuildRoot honors STACKS_DESKTOP_ROOT and falls back to the host root', () => {
    expect(resolveDesktopBuildRoot('/repo', {})).toBe('/repo')
    expect(resolveDesktopBuildRoot('/repo', { [DESKTOP_ROOT_ENV]: '   ' })).toBe('/repo')
    expect(resolveDesktopBuildRoot('/repo', { [DESKTOP_ROOT_ENV]: 'examples/native/address-form' }))
      .toBe(resolve('/repo', 'examples/native/address-form'))
    expect(resolveDesktopBuildRoot('/repo', { [DESKTOP_ROOT_ENV]: '/abs/sample' })).toBe('/abs/sample')
  })

  test('readDesktopPackageVersion prefers the sample package.json and falls back to the enclosing project', () => {
    const repo = makeTempDir('stacks-desktop-version-')
    const sample = join(repo, 'examples/native/address-form')
    mkdirSync(sample, { recursive: true })
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'mapshq', version: '1.4.2' }))

    expect(readDesktopPackageVersion(sample, repo)).toBe('1.4.2')

    writeFileSync(join(sample, 'package.json'), JSON.stringify({ name: 'address-form', version: '0.2.0' }))
    expect(readDesktopPackageVersion(sample, repo)).toBe('0.2.0')
  })

  test('craftMacosEntry falls back to the enclosing project node_modules for standalone directories', () => {
    const externalSample = makeTempDir('stacks-desktop-external-')
    const repoRoot = resolve(import.meta.dir, '../../../../..')
    const entry = craftMacosEntry(externalSample, repoRoot)

    expect(entry.startsWith('file://')).toBe(true)
    expect(existsSync(new URL(entry).pathname)).toBe(true)
  })

  test('loads and validates a standalone sample config directory without using the enclosing repo app', async () => {
    const repo = makeTempDir('stacks-desktop-sample-')
    const sample = join(repo, 'examples/native/address-form')
    mkdirSync(join(repo, 'config'), { recursive: true })
    mkdirSync(join(sample, 'config'), { recursive: true })
    mkdirSync(join(sample, 'resources/native'), { recursive: true })

    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'mapshq', version: '0.9.0' }))
    writeFileSync(join(repo, 'config/desktop.ts'), `export default {
  macos: {
    appName: 'MapsHQ Studio',
    bundleId: 'com.mapshq.studio',
    url: 'https://mapshq.localhost',
    nativeScreens: ['Studio'],
  },
}\n`)
    writeFileSync(join(sample, 'config/desktop.ts'), `export default {
  macos: {
    appName: 'MapsHQ Address Form Sample',
    bundleId: 'com.mapshq.sample.address-form',
    url: 'https://mapshq.localhost',
    nativeScreens: ['AddressForm'],
  },
}\n`)
    writeFileSync(join(sample, 'resources/native/AddressForm.stx'), '<VStack><Text>Address Form</Text></VStack>\n')

    const desktopRoot = resolveDesktopBuildRoot(repo, { [DESKTOP_ROOT_ENV]: 'examples/native/address-form' })
    const config = await loadMacosDesktop(desktopRoot, readDesktopPackageVersion(desktopRoot, repo))

    expect(config).not.toBeNull()
    expect(config!.appName).toBe('MapsHQ Address Form Sample')
    expect(config!.bundleId).toBe('com.mapshq.sample.address-form')
    expect(config!.initialScreen).toBe('AddressForm')
    expect(config!.version).toBe('0.9.0')
  })

  test('prepareMacosNative compiles screens and outputs under STACKS_DESKTOP_ROOT rather than the enclosing repo', async () => {
    if (process.platform !== 'darwin') return

    const repo = makeTempDir('stacks-desktop-prepare-')
    const sample = join(repo, 'examples/native/address-form')
    mkdirSync(join(sample, 'config'), { recursive: true })
    mkdirSync(join(sample, 'resources/native'), { recursive: true })
    writeFileSync(join(sample, 'resources/native/AddressForm.stx'), '<div><h1>Address Form Sample</h1></div>\n')
    writeFileSync(join(sample, 'config/desktop.ts'), `export default {
  macos: {
    appName: 'MapsHQ Address Form Sample',
    bundleId: 'com.mapshq.sample.address-form',
    standalone: true,
    nativeScreens: ['AddressForm'],
  },
}\n`)

    // Stub craft-native/macos so this test verifies screen compilation, root
    // scoping, and output placement without invoking Zig/Xcode toolchains.
    const fakeCraft = join(repo, 'fake-craft-macos.ts')
    writeFileSync(fakeCraft, `import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
export async function buildMacOSNative(options: { outdir: string }) {
  mkdirSync(options.outdir, { recursive: true })
  const executable = join(options.outdir, 'craft-native-macos')
  writeFileSync(executable, '#!/bin/sh\\nexit 0\\n')
  chmodSync(executable, 0o755)
  return { executable, bundle: executable }
}
`)

    const previousDesktopRoot = process.env[DESKTOP_ROOT_ENV]
    const previousCraftSrc = process.env.CRAFT_MACOS_SRC
    process.env[DESKTOP_ROOT_ENV] = sample
    process.env.CRAFT_MACOS_SRC = fakeCraft

    let fakeHostDir: string | undefined
    try {
      const config = await loadMacosDesktop(sample, '1.0.0')
      expect(config).not.toBeNull()

      const prepared = await prepareMacosNative(config!, { distribution: 'development' })
      fakeHostDir = dirname(prepared.host)
      expect(prepared.root).toBe(sample)
      expect(prepared.output).toBe(join(sample, 'storage/framework/desktop/macos'))
      expect(prepared.nativeBundle).toBe(join(sample, 'storage/framework/desktop/macos/.build/native-screen.js'))
      expect(existsSync(prepared.nativeBundle)).toBe(true)
      expect(readFileSync(prepared.nativeBundle, 'utf8')).toContain('Address Form Sample')
    }
    finally {
      if (fakeHostDir) rmSync(fakeHostDir, { recursive: true, force: true })
      if (previousDesktopRoot === undefined) delete process.env[DESKTOP_ROOT_ENV]
      else process.env[DESKTOP_ROOT_ENV] = previousDesktopRoot
      if (previousCraftSrc === undefined) delete process.env.CRAFT_MACOS_SRC
      else process.env.CRAFT_MACOS_SRC = previousCraftSrc
    }
  })

  test('loads the env files beside a standalone config over the enclosing project, never over the shell', () => {
    const names = ['STX_PUBLIC_SAMPLE_KEY', 'SAMPLE_SHARED', 'SAMPLE_SHELL', 'SAMPLE_PROJECT_ONLY']
    const repo = makeTempDir('stacks-desktop-env-')
    const sample = join(repo, 'examples/native/address-form')
    mkdirSync(sample, { recursive: true })
    writeFileSync(join(repo, '.env'), 'SAMPLE_SHARED=project\nSAMPLE_SHELL=project\nSAMPLE_PROJECT_ONLY=project\n')
    writeFileSync(join(sample, '.env'), 'STX_PUBLIC_SAMPLE_KEY=from-sample\nSAMPLE_SHARED=sample\nSAMPLE_SHELL=sample\n')
    try {
      // What a command holds by now: the project's own file, and one shell export.
      Object.assign(process.env, { SAMPLE_SHARED: 'project', SAMPLE_PROJECT_ONLY: 'project', SAMPLE_SHELL: 'shell' })
      loadDesktopEnv(repo, repo)
      expect(process.env.STX_PUBLIC_SAMPLE_KEY).toBeUndefined()

      loadDesktopEnv(sample, repo)
      expect(names.map(name => process.env[name])).toEqual(['from-sample', 'sample', 'shell', 'project'])
    }
    finally {
      for (const name of names) delete process.env[name]
    }
  })
})
