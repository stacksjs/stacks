import { describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { discoverManagedProjects } from '../src/host-backup/inventory'
import { sqliteSnapshot } from '../src/host-backup/io'

function createManagedSite(webRoot: string, siteName: string, ownerName: string): string {
  const siteRoot = join(webRoot, siteName)
  const releaseDir = join(siteRoot, 'releases', '1')
  mkdirSync(join(siteRoot, '.ts-cloud'), { recursive: true })
  mkdirSync(releaseDir, { recursive: true })
  mkdirSync(join(siteRoot, 'shared'), { recursive: true })
  writeFileSync(join(siteRoot, '.ts-cloud', 'owner'), `${ownerName}\n`)
  symlinkSync(releaseDir, join(siteRoot, 'current'))
  return siteRoot
}

describe('Wave 3 cloud host-backup hardening', () => {
  test('#1 sqliteSnapshot rejects control characters and newlines in source or target paths', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'w3-sqlite-snap-'))
    try {
      await expect(sqliteSnapshot(join(dir, 'app\n.shell id.sqlite'), join(dir, 'out.sqlite'))).rejects.toThrow(/control characters/i)
      await expect(sqliteSnapshot(join(dir, 'app.sqlite'), join(dir, 'out\r.shell id.sqlite'))).rejects.toThrow(/control characters/i)
      await expect(sqliteSnapshot(join(dir, 'app\0.sqlite'), join(dir, 'out.sqlite'))).rejects.toThrow(/control characters/i)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('#7 discoverManagedProjects ignores symlinks in shared storage sqlite directories and outside-root links', () => {
    const dir = mkdtempSync(join(tmpdir(), 'w3-inv-symlink-'))
    const webRoot = join(dir, 'www')
    const secretDir = join(dir, 'secret')
    try {
      mkdirSync(secretDir, { recursive: true })
      const secretFile = join(secretDir, 'etc-shadow.sqlite')
      writeFileSync(secretFile, 'top-secret')

      const siteRoot = createManagedSite(webRoot, 'acme.example.com', 'acme')
      const storageDir = join(siteRoot, 'shared', 'storage')
      mkdirSync(storageDir, { recursive: true })

      // Legitimate sqlite file inside shared/storage
      const realDb = join(storageDir, 'app.sqlite')
      writeFileSync(realDb, 'real-db')
      // Symlinked sqlite file pointing outside the project
      symlinkSync(secretFile, join(storageDir, 'stolen.sqlite'))
      // Symlinked directory inside shared/storage
      symlinkSync(secretDir, join(storageDir, 'linked-dir'))

      const projects = discoverManagedProjects(webRoot, join(dir, 'state'))
      expect(projects.acme).toBeDefined()
      expect(projects.acme.sqlite).toEqual([realpathSync(realDb)])
      expect(projects.acme.sqlite.some(p => p.includes('stolen') || p.includes('secret'))).toBe(false)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('#7 discoverManagedProjects skips app-writable shared path if it is a symlink', () => {
    const dir = mkdtempSync(join(tmpdir(), 'w3-inv-shared-link-'))
    const webRoot = join(dir, 'www')
    const outsideDir = join(dir, 'outside')
    try {
      mkdirSync(outsideDir, { recursive: true })
      const siteRoot = createManagedSite(webRoot, 'beta.example.com', 'beta')
      symlinkSync(outsideDir, join(siteRoot, 'shared', 'storage'))

      const projects = discoverManagedProjects(webRoot, join(dir, 'state'))
      expect(projects.beta).toBeDefined()
      expect(projects.beta.files.some(p => p.endsWith('/shared/storage') || p.includes('outside'))).toBe(false)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
