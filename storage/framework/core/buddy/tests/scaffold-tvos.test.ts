import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appIdentity } from '../src/scaffold-app'
import { scaffoldTvosApp } from '../src/scaffold-tvos'

for (const minimal of [true, false]) {
  test(`new --tv writes a loadable TV entry and preserves other targets (minimal=${minimal})`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'buddy-tv-'))
    try {
      const file = join(root, 'config/mobile.ts')
      if (!minimal) {
        mkdirSync(join(root, 'config'))
        writeFileSync(file, "export default {\n  ios: { bundleId: 'org.example.ios' },\n  android: { packageName: 'org.example.android' },\n}\n")
      }
      const identity = appIdentity('/sample-shop')
      scaffoldTvosApp(root, identity)
      const mobile = (await import(file)).default
      expect(mobile.tvos).toEqual({
        appName: 'Sample Shop',
        bundleId: 'com.example.sample-shop.tv',
        nativeScreens: { '/': 'TV' },
      })
      if (!minimal) {
        expect(mobile.ios.bundleId).toBe('org.example.ios')
        expect(mobile.android.packageName).toBe('org.example.android')
      }
      const screen = join(root, 'resources/native/tv/TV.stx')
      expect(readFileSync(screen, 'utf8')).toContain('Sample Shop')
      const before = readFileSync(file, 'utf8')
      writeFileSync(screen, '<Text>Mine</Text>')
      scaffoldTvosApp(root, identity)
      expect(readFileSync(screen, 'utf8')).toBe('<Text>Mine</Text>')
      expect(readFileSync(file, 'utf8')).toBe(before)
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
}
