import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkDesktopRoot, desktopRoot, loadMacosDesktop } from '../src/macos-app'

// A project with a sample app of its own: its config and screens, the project's packages (stacksjs/stacks#3714).
const project = mkdtempSync(join(tmpdir(), 'stacks-desktop-root-'))
const sample = join(project, 'examples/native/address-form')
mkdirSync(join(sample, 'config'), { recursive: true })
writeFileSync(join(sample, 'config/desktop.ts'), `export default { macos: { appName: 'Address Form Sample', bundleId: 'org.example.sample', nativeScreens: ['AddressForm'] } }\n`)

afterAll(() => rmSync(project, { recursive: true, force: true }))

describe('desktop root (dev:desktop --root)', () => {
  test('is the project without STACKS_DESKTOP_ROOT', () => {
    expect(desktopRoot(project, {})).toBe(project)
    expect(desktopRoot(project, { STACKS_DESKTOP_ROOT: '  ' })).toBe(project)
  })

  test('is STACKS_DESKTOP_ROOT, resolved against the project', () => {
    expect(desktopRoot(project, { STACKS_DESKTOP_ROOT: 'examples/native/address-form' })).toBe(sample)
    expect(desktopRoot(project, { STACKS_DESKTOP_ROOT: sample })).toBe(sample)
  })

  test('accepts a directory with a config/desktop.ts, and says why it refuses one without', () => {
    expect(checkDesktopRoot('examples/native/address-form', project)).toEqual({ root: sample })
    const refused = checkDesktopRoot('examples/native', project)
    expect('error' in refused && refused.error).toContain('has no config/desktop.ts')
  })

  test('loads the sample\'s own macOS app from that root', async () => {
    const config = await loadMacosDesktop(desktopRoot(project, { STACKS_DESKTOP_ROOT: 'examples/native/address-form' }))
    expect(config?.appName).toBe('Address Form Sample')
    expect(config?.bundleId).toBe('org.example.sample')
  })
})
