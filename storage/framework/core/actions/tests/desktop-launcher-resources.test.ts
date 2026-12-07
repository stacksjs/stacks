import { expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureWorldReadableTree, stageLauncherViews } from '../src/build/desktop-launcher-resources'

test('packages the declared desktop routes, referenced assets, and lazy stx chunks while pruning unreferenced files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stacks-desktop-resources-test-'))
  const source = join(root, 'site')
  const output = join(root, 'bundle')
  try {
    await Bun.write(join(source, 'app.html'), '<link rel="stylesheet" href="/app.css"><img src="/tray.png">')
    await Bun.write(join(source, 'app/settings.html'), '<script src="/settings.js"></script>')
    await Bun.write(join(source, 'app.css'), '.icon { background: url("/background.png") }')
    for (const file of [
      'settings.js',
      'tray.png',
      'background.png',
      '_stx/chunk.js',
      '_stx/runtime.abc123.js',
      '_stx/router.abc123.js',
      '_stx/css.abc123.css',
      'marketing.html',
      'marketing.jpg',
      'marketing.js',
    ])
      await Bun.write(join(source, file), 'asset')

    await stageLauncherViews(source, output, ['/app'])

    expect([...new Bun.Glob('**/*').scanSync({ cwd: output, onlyFiles: true })].sort()).toEqual([
      '_stx/chunk.js', 'app.css', 'app.html', 'app/settings.html', 'background.png', 'settings.js', 'tray.png',
    ])
  }
  finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('deduplicates multiple per-page _stx/css.*.css sheets into one cached _stx/generated.css', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stacks-desktop-css-dedup-'))
  const source = join(root, 'site')
  const output = join(root, 'bundle')
  try {
    await Bun.write(join(source, 'app/one.html'), '<link data-css="generated" rel="stylesheet" href="/_stx/css.aaa.css"><link data-css="generated" rel="stylesheet" href="/_stx/css.bbb.css">')
    await Bun.write(join(source, 'app/two.html'), '<link data-css="generated" rel="stylesheet" href="/_stx/css.bbb.css">')
    await Bun.write(join(source, '_stx/css.aaa.css'), '.shared{color:red}\n\n.only-a{color:blue}\n')
    await Bun.write(join(source, '_stx/css.bbb.css'), '.shared{color:red}\n\n.only-b{color:green}\n')

    await stageLauncherViews(source, output, ['/app'])

    const staged = [...new Bun.Glob('**/*').scanSync({ cwd: output, onlyFiles: true })].sort()
    expect(staged).toEqual(['_stx/generated.css', 'app/one.html', 'app/two.html'])
    const merged = await Bun.file(join(output, '_stx/generated.css')).text()
    expect(merged.match(/\.shared\{color:red\}/g)?.length).toBe(1)
    expect(merged).toContain('.only-a{color:blue}')
    expect(merged).toContain('.only-b{color:green}')
    const oneHtml = await Bun.file(join(output, 'app/one.html')).text()
    expect(oneHtml.match(/\/_stx\/generated\.css/g)?.length).toBe(1)
  }
  finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('traces srcset image candidates and normalizes private mkdtemp permissions for App Store bundles', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stacks-desktop-perms-'))
  const source = join(root, 'site')
  const output = join(root, 'bundle')
  const migrations = join(root, 'migrations')
  try {
    await Bun.write(join(source, 'app.html'), '<img src="/logo.png" srcset="/logo@2x.png 2x, /logo@3x.png 3x">')
    await Bun.write(join(source, 'logo.png'), '1x')
    await Bun.write(join(source, 'logo@2x.png'), '2x')
    await Bun.write(join(source, 'logo@3x.png'), '3x')

    await stageLauncherViews(source, output, ['/app'])
    expect([...new Bun.Glob('**/*').scanSync({ cwd: output, onlyFiles: true })].sort()).toEqual([
      'app.html',
      'logo.png',
      'logo@2x.png',
      'logo@3x.png',
    ])

    mkdirSync(migrations, { recursive: true, mode: 0o700 })
    const sqlFile = join(migrations, '001_init.sql')
    const helperBin = join(migrations, 'helper.sh')
    await Bun.write(sqlFile, 'CREATE TABLE t (id INTEGER);')
    await Bun.write(helperBin, '#!/bin/sh\n')
    chmodSync(migrations, 0o700)
    chmodSync(sqlFile, 0o600)
    chmodSync(helperBin, 0o700)

    ensureWorldReadableTree(migrations)
    expect(statSync(migrations).mode & 0o777).toBe(0o755)
    expect(statSync(sqlFile).mode & 0o777).toBe(0o644)
    expect(statSync(helperBin).mode & 0o777).toBe(0o755)
  }
  finally {
    rmSync(root, { recursive: true, force: true })
  }
})
