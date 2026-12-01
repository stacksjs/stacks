import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { DEFAULTS_SYNC_MARKER } from '@stacksjs/path'
import { isDowngrade } from '../src/upgrade/packages'

// stacksjs/stacks#3011: `buddy upgrade` pinned an app's STX 0.2.706 back to
// the 0.2.691 its target release declared, and printed the six downgrades in
// the same list of arrows as the upgrades. The app lost every recycled list,
// and three hours went on other causes before `git diff package.json`.

describe('isDowngrade', () => {
  it('compares the versions under their range operators', () => {
    expect(isDowngrade('0.2.706', '0.2.691')).toBe(true)
    expect(isDowngrade('^0.2.706', '^0.2.691')).toBe(true)
    expect(isDowngrade('0.2.691', '0.2.706')).toBe(false)
    expect(isDowngrade('^0.75.300', '^0.75.318')).toBe(false)
    expect(isDowngrade('0.2.706', '0.2.706')).toBe(false)
    expect(isDowngrade('1.0.0', '1.0.0-beta.2')).toBe(true)
    expect(isDowngrade('1.0.0-beta.2', '1.0.0')).toBe(false)
  })

  it('never calls a reference that is not a plain version a downgrade', () => {
    expect(isDowngrade('workspace:*', '^0.75.318')).toBe(false)
    expect(isDowngrade('file:../stx', '0.2.691')).toBe(false)
    expect(isDowngrade('latest', '0.2.691')).toBe(false)
  })
})

describe('buddy upgrade and a release that declares older versions (#3011)', () => {
  const fixture = join(import.meta.dir, 'fixtures', 'upgrade-downgrade.ts')
  let app: string

  function manifest(stx: string): string {
    return `${JSON.stringify({
      name: 'app',
      dependencies: { 'stacks': '0.75.318', '@stacksjs/stx': stx, '@stacksjs/components': stx },
      overrides: { '@stacksjs/stx': stx },
    }, null, 2)}\n`
  }

  /** The fields an upgrade pins, so a project-manifest migration beside them does not matter. */
  function pins(): unknown {
    const { dependencies, overrides } = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'))
    return { dependencies, overrides }
  }
  function expected(stx: string): unknown {
    const { dependencies, overrides } = JSON.parse(manifest(stx))
    return { dependencies, overrides }
  }

  async function upgrade(...flags: string[]): Promise<{ code: number, out: string }> {
    const stdout = join(app, '.stdout')
    const stderr = join(app, '.stderr')
    const bin = join(app, 'test-bin')
    const env = { ...process.env, BUDDY_TEST_BUN: process.execPath, PATH: [bin, process.env.PATH].filter(Boolean).join(delimiter) }
    const child = Bun.spawn([process.execPath, '--no-env-file', fixture, ...flags], {
      cwd: app, env, stdout: Bun.file(stdout), stderr: Bun.file(stderr),
    })
    const code = await child.exited
    const read = (path: string): string => existsSync(path) ? readFileSync(path, 'utf8') : ''
    return { code, out: `${read(stdout)}${read(stderr)}` }
  }

  beforeEach(() => {
    app = mkdtempSync(join(tmpdir(), 'stacks-upgrade-downgrade-'))
  })
  afterEach(() => rmSync(app, { recursive: true, force: true }))

  function vendoredAhead(): { path: string, text: string } {
    // A vendored manifest ahead of the release: it used to be rewritten
    // before anything was reported, so a refusal has to happen before that.
    const path = join(app, 'storage/framework/defaults/build/package.json')
    const text = `${JSON.stringify({ dependencies: { '@stacksjs/actions': '^0.75.330' } }, null, 2)}\n`
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, text)
    return { path, text }
  }

  it('keeps a newer STX patch the app already runs instead of pulling it back', async () => {
    writeFileSync(join(app, 'package.json'), manifest('0.2.706'))
    const { code, out } = await upgrade()
    expect(code).toBe(0)
    expect(out).not.toContain('downgrade')
    expect(pins()).toEqual(expected('0.2.706'))
  })

  it('refuses by default, names the release that wanted it, and writes nothing', async () => {
    // A newer STX minor line is not a compatible patch, so it still counts.
    writeFileSync(join(app, 'package.json'), manifest('0.3.0'))
    const vendored = vendoredAhead()
    const { code, out } = await upgrade()
    expect(code).toBe(1)
    expect(out).toContain('because stacks@0.75.318 declares older versions than this app does')
    expect(out).toMatch(/@stacksjs\/stx\s+0\.3\.0 {2}→ {2}0\.2\.691 {3}\(downgrade\)/)
    expect(out).toMatch(/@stacksjs\/stx \(overrides\)\s+0\.3\.0 {2}→ {2}0\.2\.691 {3}\(downgrade\)/)
    expect(out).toMatch(/@stacksjs\/actions\s+\^0\.75\.330 {2}→ {2}\^0\.75\.318 {3}\(downgrade\) {3}storage\/framework\/defaults\/build\/package\.json/)
    expect(out).toContain('Refusing to downgrade 4 dependencies. Nothing was written or installed.')
    expect(out).toContain('--allow-downgrade')
    // Not listed as an update as well.
    expect(out).not.toContain('will be updated')
    expect(readFileSync(join(app, 'package.json'), 'utf8')).toBe(manifest('0.3.0'))
    expect(readFileSync(vendored.path, 'utf8')).toBe(vendored.text)
  })

  it('still refuses a framework downgrade beside a kept STX patch', async () => {
    writeFileSync(join(app, 'package.json'), manifest('0.2.706'))
    vendoredAhead()
    const { code, out } = await upgrade()
    expect(code).toBe(1)
    expect(out).not.toMatch(/@stacksjs\/stx.*\(downgrade\)/)
    expect(out).toContain('Refusing to downgrade 1 dependency.')
    expect(readFileSync(join(app, 'package.json'), 'utf8')).toBe(manifest('0.2.706'))
  })

  it('shows the downgrade in a preview and says a real run would refuse it', async () => {
    writeFileSync(join(app, 'package.json'), manifest('0.3.0'))
    const { code, out } = await upgrade('--dry-run')
    expect(code).toBe(0)
    expect(out).toContain('would be downgraded')
    expect(out).toContain('A real run refuses this upgrade unless --allow-downgrade is passed.')
    expect(readFileSync(join(app, 'package.json'), 'utf8')).toBe(manifest('0.3.0'))
  })

  it('applies it when --allow-downgrade asks for it, still marked as one', async () => {
    writeFileSync(join(app, 'package.json'), manifest('0.2.706'))
    const { code, out } = await upgrade('--allow-downgrade')
    expect(code).toBe(0)
    expect(out).toContain('will be downgraded')
    expect(pins()).toEqual(expected('0.2.691'))
  })

  it('treats the same release as an ordinary upgrade for an app that is behind it', async () => {
    writeFileSync(join(app, 'package.json'), manifest('0.2.680'))
    const { code, out } = await upgrade()
    expect(code).toBe(0)
    expect(out).toContain('will be updated')
    expect(out).not.toContain('downgrade')
    expect(pins()).toEqual(expected('0.2.691'))
  })

  for (const command of ['update', 'add']) {
    it.skipIf(process.platform === 'win32')(`restores manifests and Bun lockfiles after bun ${command} fails`, async () => {
      const pkg = join(app, 'package.json')
      const original = manifest('0.2.680')
      writeFileSync(pkg, original)
      const vendored = join(app, 'storage/framework/api/package.json')
      const originalVendored = '{ "dependencies": { "@stacksjs/actions": "^0.75.310" } }\n'
      mkdirSync(join(vendored, '..'), { recursive: true })
      writeFileSync(vendored, originalVendored)
      const lock = join(app, command === 'add' ? 'bun.lock' : 'bun.lockb')
      const otherLock = join(app, command === 'add' ? 'bun.lockb' : 'bun.lock')
      const originalLock = command === 'add' ? Buffer.from('{ "lockfileVersion": 1 }\n') : Buffer.from([0, 255, 0, 73])
      writeFileSync(lock, originalLock)

      const bin = join(app, 'test-bin')
      mkdirSync(bin)
      writeFileSync(join(bin, 'bun'), [
        '#!/bin/sh',
        `if [ "$1" = "${command}" ]; then`,
        '  printf "changed manifest" > package.json',
        '  printf "changed lock" > bun.lock',
        '  printf "changed binary lock" > bun.lockb',
        '  exit 1',
        'fi',
        'exec "$BUDDY_TEST_BUN" "$@"',
        '',
      ].join('\n'), { mode: 0o755 })

      const { code, out } = await upgrade('--with-install')
      expect(code).toBe(1)
      expect(out).toContain(command === 'update' ? 'The install step failed.' : 'bun add')
      expect(out).toContain('Restored the package manifests and Bun lockfiles.')
      expect(readFileSync(pkg, 'utf8')).toBe(original)
      expect(readFileSync(vendored, 'utf8')).toBe(originalVendored)
      expect(readFileSync(lock).equals(originalLock)).toBe(true)
      expect(existsSync(otherLock)).toBe(false)
    })
  }

  it.skipIf(process.platform === 'win32')('retains targeted lock and skips same-version stacks update on STX-only upgrade, and restores manifest, lockfile, and sync marker on failure (#3538)', async () => {
    const pkg = join(app, 'package.json')
    const stxOnlyManifest = `${JSON.stringify({
      name: 'app',
      dependencies: { 'stacks': '0.75.318', '@stacksjs/stx': '0.2.680', '@stacksjs/components': '0.2.680' },
    }, null, 2)}\n`
    writeFileSync(pkg, stxOnlyManifest)
    mkdirSync(join(app, 'node_modules/stacks'), { recursive: true })
    writeFileSync(join(app, 'node_modules/stacks/package.json'), JSON.stringify({ name: 'stacks', version: '0.75.318' }))
    const lock = join(app, 'bun.lock')
    const originalLock = `${JSON.stringify({
      lockfileVersion: 1,
      packages: { stacks: ['stacks@0.75.318'] },
    }, null, 2)}\n`
    writeFileSync(lock, originalLock)
    const syncMarker = join(app, 'storage/framework/defaults', DEFAULTS_SYNC_MARKER)
    mkdirSync(join(syncMarker, '..'), { recursive: true })
    const originalMarker = `${JSON.stringify({ version: '0.75.318', syncedAt: '2026-11-01T00:00:00.000Z' }, null, 2)}\n`
    writeFileSync(syncMarker, originalMarker)

    const logFile = join(app, 'bun-calls.log')
    const bin = join(app, 'test-bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'bun'), [
      '#!/bin/sh',
      `printf "%s\\n" "$*" >> "${logFile}"`,
      'if [ "$1" = "add" ]; then',
      '  printf "{\\"lockfileVersion\\":1,\\"packages\\":{\\"stacks\\":[\\"stacks@0.75.318\\"],\\"@stacksjs/stx\\":[\\"@stacksjs/stx@0.2.691\\"]}}\\n" > bun.lock',
      '  exit 0',
      'fi',
      'if [ "$1" = "install" ]; then',
      '  printf "corrupted lock" > bun.lock',
      `  printf "corrupted marker" > "${syncMarker}"`,
      '  exit 1',
      'fi',
      'if [ "$1" = "update" ]; then',
      '  echo "UNEXPECTED_SAME_VERSION_STACKS_UPDATE" >&2',
      '  exit 99',
      'fi',
      'exec "$BUDDY_TEST_BUN" "$@"',
      '',
    ].join('\n'), { mode: 0o755 })

    const { code, out } = await upgrade('--with-install')
    expect(code).toBe(1)
    expect(out).not.toContain('UNEXPECTED_SAME_VERSION_STACKS_UPDATE')
    const calls = readFileSync(logFile, 'utf8').trim().split('\n').filter(line => !line.startsWith('info '))
    expect(calls).toEqual([
      'add --exact --lockfile-only @stacksjs/stx@0.2.691 @stacksjs/components@0.2.691',
      'install --frozen-lockfile',
    ])
    // Failed install restores manifest, lockfile, and defaults sync marker byte-for-byte
    expect(readFileSync(pkg, 'utf8')).toBe(stxOnlyManifest)
    expect(readFileSync(lock, 'utf8')).toBe(originalLock)
    expect(readFileSync(syncMarker, 'utf8')).toBe(originalMarker)
  })

  it('raises Craft pins and their overrides to the floor the release declares', async () => {
    const app_ = { name: 'app', dependencies: { 'stacks': '0.75.318', 'craft-native': '0.0.435', '@craft-native/android': '0.0.435' }, devDependencies: { '@craft-native/ios': '^0.0.435' }, overrides: { 'craft-native': '0.0.435', '@craft-native/ios': '0.0.435' } }
    writeFileSync(join(app, 'package.json'), `${JSON.stringify(app_, null, 2)}\n`)
    const { code, out } = await upgrade()
    expect(code).toBe(0)
    const written = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'))
    expect(written.dependencies['craft-native']).toBe('0.0.443')
    expect(written.devDependencies['@craft-native/ios']).toBe('^0.0.443')
    expect(written.overrides).toEqual({ 'craft-native': '0.0.443', '@craft-native/ios': '0.0.443' })
    // Not published at the floor in this registry: left as declared, and said so.
    expect(written.dependencies['@craft-native/android']).toBe('0.0.435')
    expect(out).toContain('@craft-native/android@0.0.443 is not published')
    expect(out).toMatch(/craft-native \(overrides\)\s+0\.0\.435 {2}→ {2}0\.0\.443/)
  })
})
