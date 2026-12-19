import { afterEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { craftDevCommand, resolveDevWindowUrl } from '../src/index'
import { createDesktopUpdater, installDesktopUpdate } from '../src/update-install'
import { generateUpdateKeypair, signUpdateManifest } from '../src/update-signing'
import { checkForDesktopUpdate, compareVersions } from '../src/updater'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-desktop-r4-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

describe('@stacksjs/desktop round 4 fixes', () => {
  describe('compareVersions SemVer 2.0 prerelease precedence', () => {
    it('ranks release versions higher than prereleases of the same core version', () => {
      expect(compareVersions('1.2.0', '1.2.0-rc.1')).toBeGreaterThan(0)
      expect(compareVersions('1.2.0-rc.1', '1.2.0')).toBeLessThan(0)
      expect(compareVersions('1.2.0-rc.1', '1.2.0-rc.1')).toBe(0)
    })

    it('orders full SemVer 2.0 prerelease chains accurately', () => {
      const ordered = [
        '1.0.0-1',
        '1.0.0-alpha',
        '1.0.0-alpha.1',
        '1.0.0-alpha.beta',
        '1.0.0-beta',
        '1.0.0-beta.2',
        '1.0.0-beta.11',
        '1.0.0-rc.1',
        '1.0.0',
      ]
      for (let i = 0; i < ordered.length - 1; i++) {
        expect(compareVersions(ordered[i]!, ordered[i + 1]!)).toBe(-1)
        expect(compareVersions(ordered[i + 1]!, ordered[i]!)).toBe(1)
      }
    })

    it('ignores build metadata for precedence', () => {
      expect(compareVersions('1.2.3+build.1', '1.2.3+build.2')).toBe(0)
      expect(compareVersions('1.2.3-beta.1+exp.sha', '1.2.3-beta.1+other')).toBe(0)
    })
  })

  describe('assertSecureUrl IPv6 loopback handling', () => {
    it('allows http://[::1] loopback manifest URLs while still rejecting remote http', async () => {
      const keys = generateUpdateKeypair('main')
      const manifest = signUpdateManifest({
        version: '2.0.0',
        url: 'http://[::1]:3000/update.zip',
        sha256: 'a'.repeat(64),
        size: 10,
        sourceRevision: 'a'.repeat(40),
        platform: 'darwin',
        architecture: 'arm64',
      }, keys.privateKey)

      const found = await checkForDesktopUpdate({
        currentVersion: '1.0.0',
        manifestUrl: 'http://[::1]:3000/manifest.json',
        trustedKeys: { main: keys.publicKey },
        target: { platform: 'darwin', architecture: 'arm64' },
        fetcher: async () => Response.json(manifest),
      })
      expect(found?.version).toBe('2.0.0')

      await expect(checkForDesktopUpdate({
        currentVersion: '1.0.0',
        manifestUrl: 'http://[2001:db8::1]:3000/manifest.json',
        trustedKeys: { main: keys.publicKey },
        target: { platform: 'darwin', architecture: 'arm64' },
        fetcher: async () => Response.json(manifest),
      })).rejects.toThrow('HTTPS')
    })
  })

  describe('resolveDevWindowUrl and craftDevCommand', () => {
    it('uses the passed port when no url or APP_URL is configured', () => {
      const prev = process.env.APP_URL
      delete process.env.APP_URL
      try {
        expect(resolveDevWindowUrl(3000)).toBe('http://localhost:3000')
        expect(resolveDevWindowUrl(5173)).toBe('http://localhost:5173')
      }
      finally {
        if (prev !== undefined) process.env.APP_URL = prev
      }
    })

    it('passes through sidebar options in craftDevCommand', () => {
      const sidebarConfig = { variant: 'desktop', items: [{ id: 'home', label: 'Home' }] }
      const cmd = craftDevCommand(3005, {
        craftBin: '/usr/bin/true',
        url: 'http://localhost:3005',
        nativeSidebar: true,
        sidebarWidth: 260,
        sidebarConfig,
      })

      expect(cmd).toContain('--native-sidebar')
      const widthIdx = cmd.indexOf('--sidebar-width')
      expect(widthIdx).toBeGreaterThan(-1)
      expect(cmd[widthIdx + 1]).toBe('260')

      const cfgIdx = cmd.indexOf('--sidebar-config')
      expect(cfgIdx).toBeGreaterThan(-1)
      expect(cmd[cfgIdx + 1]).toBe(JSON.stringify(sidebarConfig))
    })
  })

  describe('Windows MSI command safety', () => {
    it('rejects shell metacharacters in installer or executable paths before running PowerShell', () => {
      const spawned: string[][] = []
      let runCalls = 0
      const unsignedRun = () => {
        runCalls++
        return { exitCode: 0, stdout: 'NotSigned\r\n', stderr: '' }
      }
      const baseOptions = {
        manifest: { version: '1.0.0', url: 'https://example.test/app.msi' },
        run: unsignedRun,
        spawn: (cmd: string[]) => spawned.push(cmd),
        pid: 42,
      }

      const maliciousPaths = [
        'C:\\tmp\\update.msi" & calc.exe & "',
        'C:\\tmp\\update|evil.msi',
        'C:\\tmp\\%COMSPEC%.msi',
        'C:\\tmp\\update\ncalc.msi',
        'C:\\tmp\\update\u2019; calc.exe #.msi',
      ]

      for (const badPath of maliciousPaths) {
        expect(() => installDesktopUpdate({
          ...baseOptions,
          staged: badPath,
          installation: { kind: 'windows-msi', executable: 'C:\\Program Files\\App\\App.exe' },
        })).toThrow('Unsafe characters')
      }

      expect(() => installDesktopUpdate({
        ...baseOptions,
        staged: 'C:\\tmp\\update.msi',
        installation: { kind: 'windows-msi', executable: 'C:\\App\\App.exe" && whoami' },
      })).toThrow('Unsafe characters')

      expect(runCalls).toBe(0)
      expect(spawned).toEqual([])

      // Safe paths including spaces and parentheses succeed when allowUnsigned is opted in
      const ok = installDesktopUpdate({
        ...baseOptions,
        allowUnsigned: true,
        staged: 'C:\\Users\\Ada\\AppData\\update.msi',
        installation: { kind: 'windows-msi', executable: 'C:\\Program Files (x86)\\App\\App.exe' },
      })
      expect(ok).toEqual({ status: 'installing' })
      expect(spawned).toHaveLength(1)
    })
  })

  describe('createDesktopUpdater concurrent check + install', () => {
    it('queues install() behind an in-flight check() instead of silently dropping it', async () => {
      const keys = generateUpdateKeypair('main')
      const bytes = new TextEncoder().encode('updated-binary')
      const manifest = signUpdateManifest({
        version: '0.5.0',
        url: 'https://cdn.example.test/app.zip',
        sha256: createHash('sha256').update(bytes).digest('hex'),
        size: bytes.byteLength,
        sourceRevision: 'b'.repeat(40),
        platform: 'darwin',
        architecture: 'arm64',
      }, keys.privateKey)

      let releaseCheck!: () => void
      const checkGate = new Promise<void>((resolve) => {
        releaseCheck = resolve
      })

      let installCalls = 0
      const updater = createDesktopUpdater({
        currentVersion: '0.4.0',
        feedUrl: 'https://updates.example.test/api/updates',
        trustedKeys: { main: keys.publicKey },
        updatesDir: join(makeTempDir(), 'updates'),
        target: { platform: 'darwin', architecture: 'arm64' },
        installation: { kind: 'macos-bundle', path: '/Applications/App.app', executable: '/Applications/App.app/Contents/MacOS/App' },
        fetcher: async (input) => {
          if (String(input).includes('/api/updates/')) {
            await checkGate
            return Response.json(manifest)
          }
          return new Response(bytes)
        },
        install: () => {
          installCalls++
          return { status: 'installed', relaunch: () => {} }
        },
      })

      const checkPromise = updater.check()
      const installPromise = updater.install()
      releaseCheck()

      const [checkStatus, installStatus] = await Promise.all([checkPromise, installPromise])
      expect(checkStatus.state).toBe('available')
      expect(installStatus.state).toBe('installed')
      expect(installCalls).toBe(1)
    })
  })
})

it('ranks numeric release and prerelease components beyond integer precision', () => {
  expect(compareVersions('1.2.9007199254740993', '1.2.9007199254740992')).toBe(1)
  expect(compareVersions('1.2.3-rc.9007199254740992', '1.2.3-rc.9007199254740993')).toBe(-1)
})
