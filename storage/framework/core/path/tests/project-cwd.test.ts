import { expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

it('resolves live working directories and suffixes through both path entrypoints', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'stacks-project-cwd-'))
  const first = join(fixture, 'first')
  const second = join(fixture, 'second')
  const nested = join(first, 'storage/framework/core/path')
  const substring = join(first, 'storage-copy/nested')
  for (const dir of [first, second, nested, substring])
    mkdirSync(dir, { recursive: true })

  try {
    // Directory changes run in a child so other tests keep their own cwd.
    const result = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict'
      import { realpathSync } from 'node:fs'
      const [first, second, nested, substring] = process.argv.slice(1).map(realpathSync)
      for (const source of ${JSON.stringify([new URL('../src/index.ts', import.meta.url).href, new URL('../src/project.ts', import.meta.url).href])}) {
        const { projectPath, appPath, storagePath, frameworkPath } = await import(source)
        // \`substring\` sits in \`storage-copy\`, which is not the storage
        // directory, so it is its own root rather than \`first\`.
        for (const [cwd, root] of [[first, first], [nested, first], [second, second], [substring, substring], [nested, first], [first, first]]) {
          process.chdir(cwd)
          assert.equal(projectPath(), root)
          assert.equal(projectPath('config/app.ts'), root + '/config/app.ts')
          assert.equal(projectPath('app/../routes/web.ts'), root + '/routes/web.ts')
          assert.equal(projectPath(second + '/absolute.ts'), second + '/absolute.ts')
          assert.equal(appPath('Models/User.ts'), root + '/app/Models/User.ts')
          assert.equal(storagePath('logs'), root + '/storage/logs')
          assert.equal(frameworkPath('core/path'), root + '/storage/framework/core/path')
          assert.equal(appPath('Jobs', { relative: true, cwd: root }), 'app/Jobs')
          assert.equal(frameworkPath('core', { relative: true, cwd: root }), 'storage/framework/core')
        }
        process.chdir(nested)
        assert.equal(projectPath('config/app.ts', { relative: true }), '../../../../config/app.ts')
        process.chdir(second)
        assert.equal(projectPath('config/app.ts', { relative: true }), 'config/app.ts')
      }
      console.log('live working directories passed')
    `, first, second, nested, substring], { stdout: 'pipe', stderr: 'pipe' })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    expect(result.stdout.toString()).toContain('live working directories passed')
  }
  finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})

/**
 * A project kept under a directory whose name contains, or is, "storage".
 *
 * The root used to be found by climbing while the path contained that text,
 * so `/mnt/storage/app` resolved to `/mnt` and `~/Code/storagehq` to `~/Code`,
 * and every config, model and migration path pointed outside the project.
 */
it('does not climb out of a project because an ancestor is named storage', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'stacks-project-storage-ancestor-'))
  // /…/storage/app, a real project, and a run from deep inside its framework.
  const underStorage = join(fixture, 'storage', 'app')
  const underStorageFramework = join(underStorage, 'storage/framework/core/path')
  // /…/storagehq, a project whose own name contains the word.
  const named = join(fixture, 'storagehq')
  const namedFramework = join(named, 'storage/framework/core/path')
  for (const dir of [underStorageFramework, namedFramework])
    mkdirSync(dir, { recursive: true })

  try {
    const result = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict'
      import { realpathSync } from 'node:fs'
      const [underStorage, underStorageFramework, named, namedFramework] = process.argv.slice(1).map(realpathSync)
      const { projectPath } = await import(${JSON.stringify(new URL('../src/project.ts', import.meta.url).href)})
      for (const [cwd, root] of [[underStorage, underStorage], [underStorageFramework, underStorage], [named, named], [namedFramework, named]]) {
        process.chdir(cwd)
        assert.equal(projectPath(), root, cwd)
      }
      console.log('storage ancestors passed')
    `, underStorage, underStorageFramework, named, namedFramework], { stdout: 'pipe', stderr: 'pipe' })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    expect(result.stdout.toString()).toContain('storage ancestors passed')
  }
  finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})


it('keeps package-based applications inside another project storage directory as their own roots', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'stacks-nested-app-'))
  const parent = join(fixture, 'owner')
  const native = join(parent, 'storage/framework/runtime/sites/native')
  const web = join(parent, 'storage/framework/runtime/sites/web')
  const frameworkPackage = join(parent, 'storage/framework/core/image')
  for (const directory of [native, join(web, 'config'), frameworkPackage])
    mkdirSync(directory, { recursive: true })
  writeFileSync(join(native, 'package.json'), JSON.stringify({ name: 'native-app', stacks: { type: 'native' } }))
  writeFileSync(join(web, 'package.json'), JSON.stringify({ name: 'web-app' }))
  writeFileSync(join(web, 'config/app.ts'), 'export default {}')
  writeFileSync(join(frameworkPackage, 'package.json'), JSON.stringify({ name: '@stacksjs/image' }))

  try {
    const result = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict'
      import { realpathSync } from 'node:fs'
      const [parent, native, web, frameworkPackage] = process.argv.slice(1).map(realpathSync)
      const { projectPath } = await import(${JSON.stringify(new URL('../src/project.ts', import.meta.url).href)})
      for (const [cwd, root] of [[native, native], [web, web], [web + '/config', web], [frameworkPackage, parent], [native, native]]) {
        process.chdir(cwd)
        assert.equal(projectPath(), root, cwd)
        assert.equal(projectPath('assets/fonts/title.ttf'), root + '/assets/fonts/title.ttf')
      }
    `, parent, native, web, frameworkPackage], { stdout: 'pipe', stderr: 'pipe' })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
  }
  finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})

/**
 * A framework package run from its own directory leaves machine-local runtime
 * state there: `<package>/storage/framework/cache` and `runtime`, written
 * through frameworkPath() by a test or tool. That directory used to make the
 * package a project root of its own, so from then on every path resolved
 * inside the package and the migration lock opened
 * `<package>/database/.migration.lock`, which does not exist (ENOENT).
 *
 * Inside another project's storage tree only a declared application
 * (`config/app.ts`, or `stacks.type: native`) is a root of its own.
 */
it('keeps a framework package with leftover runtime state inside its project', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'stacks-stray-runtime-'))
  const parent = join(fixture, 'owner')
  const frameworkPackage = join(parent, 'storage/framework/core/database')
  for (const directory of [join(frameworkPackage, 'storage/framework/cache/models'), join(frameworkPackage, 'storage/framework/runtime')])
    mkdirSync(directory, { recursive: true })
  writeFileSync(join(parent, 'package.json'), JSON.stringify({ name: 'owner' }))
  writeFileSync(join(frameworkPackage, 'package.json'), JSON.stringify({ name: '@stacksjs/database' }))

  try {
    const result = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict'
      import { realpathSync } from 'node:fs'
      const [parent, frameworkPackage] = process.argv.slice(1).map(realpathSync)
      const { findProjectRoot, isProjectRoot, projectPath } = await import(${JSON.stringify(new URL('../src/project.ts', import.meta.url).href)})
      process.chdir(frameworkPackage)
      assert.equal(projectPath(), parent)
      assert.equal(projectPath('database/.migration.lock'), parent + '/database/.migration.lock')
      assert.equal(isProjectRoot(frameworkPackage), false)
      assert.equal(findProjectRoot(frameworkPackage), parent)
      assert.equal(isProjectRoot(parent), true)
      process.chdir('storage/framework/cache/models')
      assert.equal(projectPath(), parent)
      console.log('stray runtime state passed')
    `, parent, frameworkPackage], { stdout: 'pipe', stderr: 'pipe' })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    expect(result.stdout.toString()).toContain('stray runtime state passed')
  }
  finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})
