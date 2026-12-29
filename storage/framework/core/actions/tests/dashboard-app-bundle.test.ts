import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dashboardAppPlist, dashboardWindowExecutable, prepareDashboardAppBundle, resolveCraftProgram } from '../src/dev/dashboard-app-bundle'

const made: string[] = []
function project() {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-app-'))
  made.push(root)
  const binary = join(root, 'craft')
  const icon = join(root, 'icon.png')
  writeFileSync(binary, '#!/bin/sh\n')
  writeFileSync(icon, 'png')
  return { binary, icon, directory: join(root, 'out') }
}

afterEach(() => {
  for (const root of made.splice(0))
    rmSync(root, { recursive: true, force: true })
})

describe('the panel\'s own Mac app', () => {
  it('runs Craft under the panel\'s name and icon', () => {
    const paths = project()
    const executable = prepareDashboardAppBundle({ ...paths, name: 'Acme & Co: Law', makeIcns: (_png, output) => writeFileSync(output, 'icns') })
    expect(executable).toBe(join(paths.directory, 'Acme & Co- Law.app/Contents/MacOS/dashboard'))
    expect(statSync(executable).mode & 0o111).not.toBe(0)
    expect(readFileSync(executable, 'utf8')).toBe('#!/bin/sh\n')
    const plist = readFileSync(join(executable, '../../Info.plist'), 'utf8')
    expect(plist).toContain('<string>Acme &amp; Co: Law</string>')
    expect(plist).toContain('<string>com.stacksjs.dashboard.acme-co-law</string>')
    expect(plist).toContain('<string>AppIcon</string>')
    expect(readdirSync(paths.directory)).toEqual(['Acme & Co- Law.app'])
  })

  it('is made again only when Craft, the name or the icon changed', () => {
    const paths = project()
    let icons = 0
    const prepare = () => prepareDashboardAppBundle({ ...paths, name: 'Acme', makeIcns: () => { icons++ } })
    prepare()
    prepare()
    expect(icons).toBe(1)
    writeFileSync(paths.binary, '#!/bin/sh\necho newer\n')
    expect(readFileSync(prepare(), 'utf8')).toContain('newer')
    expect(icons).toBe(2)
  })

  it('leaves the last good app alone when a new one cannot be made', () => {
    const paths = project()
    const executable = prepareDashboardAppBundle({ ...paths, name: 'Acme' })
    writeFileSync(paths.icon, 'another icon')
    expect(() => prepareDashboardAppBundle({ ...paths, name: 'Acme', makeIcns: () => { throw new Error('no sips') } })).toThrow('no sips')
    expect(existsSync(executable)).toBe(true)
    expect(readdirSync(paths.directory)).toEqual(['Acme.app'])
  })

  it('finds the program behind the script Pantry puts on the PATH', async () => {
    const paths = project()
    const root = realpathSync(join(paths.binary, '..'))
    mkdirSync(join(root, 'bin'))
    mkdirSync(join(root, 'packages'))
    const program = join(root, 'packages/craft')
    writeFileSync(program, Buffer.from('cffaedfe00000000', 'hex'))
    const command = join(root, 'bin/craft')
    writeFileSync(command, '#!/bin/sh\ncase $s in */*) d=${s%/*} ;; *) d=. ;; esac\nexec "$d/../packages/craft" "$@"\n')
    symlinkSync(command, join(root, 'linked'))
    expect(resolveCraftProgram(join(root, 'linked'))).toBe(program)
    // Any other script may need to stay where it is, so it is run from there.
    expect(resolveCraftProgram(paths.binary)).toBeUndefined()
    expect(await dashboardWindowExecutable({ ...paths, name: 'Acme' }, 'darwin')).toBe(paths.binary)
  })

  it.skipIf(process.platform !== 'darwin')('is an app macOS lets run', async () => {
    const paths = project()
    const executable = await dashboardWindowExecutable({ ...paths, binary: '/usr/bin/true', icon: undefined, name: 'Acme' })
    expect(executable).toBe(join(paths.directory, 'Acme.app/Contents/MacOS/dashboard'))
    expect(Bun.spawnSync(['codesign', '--verify', '--strict', join(paths.directory, 'Acme.app')]).exitCode).toBe(0)
    expect(readdirSync(paths.directory)).toEqual(['Acme.app'])
    expect(Bun.spawnSync([executable]).exitCode).toBe(0)
  })

  it('names no icon the app does not have, and is only for a Mac', async () => {
    expect(dashboardAppPlist('Acme', false)).not.toContain('CFBundleIconFile')
    const paths = project()
    expect(await dashboardWindowExecutable({ ...paths, name: 'Acme' }, 'linux')).toBe(paths.binary)
    expect(existsSync(paths.directory)).toBe(false)
  })
})
