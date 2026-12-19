import type { ExtensionConfig } from '../src/types'
import { mkdir, rm, symlink } from 'node:fs/promises'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'bun:test'
import { buildAllTargets, buildExtension } from '../src/build'
import { packageExtension } from '../src/package'

describe('browser extension builds', () => {
  const dirs: string[] = []

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
  })

  it('preserves a project opened through a symlink when output is the physical project root', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'extension-root-link-'))
    dirs.push(dir)
    const cwd = join(dir, 'link')
    const outdir = join(dir, 'project')
    const source = join(outdir, 'source')
    await Bun.write(source, 'keep')
    await symlink(outdir, cwd, 'dir')
    await expect(buildExtension({ name: 'Root', description: 'Fixture' }, {
      cwd, outdir, version: '1',
    })).rejects.toThrow('project root')
    expect(await Bun.file(source).text()).toBe('keep')
  })

  it('recognizes overlapping outputs and archives below an aliased parent before they exist', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'extension-output-link-'))
    dirs.push(cwd)
    await symlink(cwd, join(cwd, 'alias'), 'dir')
    const config = {
      name: 'Overlap',
      description: 'Fixture',
      outdir: { chrome: 'dist', firefox: 'alias/dist/firefox' },
    }
    await expect(buildAllTargets(config, { cwd, version: '1' })).rejects.toThrow('overlap')
    await expect(packageExtension(config, {
      cwd, version: '1', outfile: 'alias/dist/packages/archive.zip', build: false,
    })).rejects.toThrow('outside')
  })

  it('rejects archive paths inside the build before clearing previous output', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'extension-nested-archive-'))
    dirs.push(cwd)
    const outfile = join(cwd, 'dist', 'old.zip')
    await Bun.write(outfile, 'saved')
    await expect(packageExtension({ name: 'Archive', description: 'Fixture' }, {
      cwd, version: '1', outfile,
    })).rejects.toThrow('outside')
    expect(await Bun.file(outfile).text()).toBe('saved')
  })

  it('does not overwrite an earlier package when archiving fails', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'extension-archive-'))
    dirs.push(cwd)
    const outfile = join(cwd, 'saved.zip')
    await Bun.write(outfile, 'saved')
    await mkdir(join(cwd, 'dist'))
    await expect(packageExtension({ name: 'Archive', description: 'Fixture' }, {
      cwd, version: '1', build: false, outfile,
    })).rejects.toThrow()
    expect(await Bun.file(outfile).text()).toBe('saved')
  })

  it('fails when a rules module exports a value other than an array', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'extension-rules-'))
    dirs.push(cwd)
    await Bun.write(join(cwd, 'rules.ts'), 'export default { rules: [] }')
    await expect(buildExtension({
      name: 'Rules', description: 'Fixture', rules: [{ id: 'block', source: 'rules.ts' }],
    }, { cwd, version: '1' })).rejects.toThrow('array of rules')
  })

  it('checks WebKit scripts across worlds before removing output and skips excluded IDs', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'extension-webkit-'))
    dirs.push(cwd)
    const previous = join(cwd, 'dist-webkit', 'previous')
    await Bun.write(previous, 'keep')
    const config: ExtensionConfig = {
      name: 'Duplicate',
      description: 'Fixture',
      content: [
        { entry: 'a/foo.ts', matches: ['<all_urls>'] },
        { entry: 'b/foo.ts', matches: ['<all_urls>'], world: 'MAIN' },
      ],
    }
    await expect(buildExtension(config, { cwd, target: 'webkit', version: '1' })).rejects.toThrow('foo.js')
    expect(await Bun.file(previous).text()).toBe('keep')
    config.webkit = { excludeScripts: ['foo'] }
    await buildExtension(config, { cwd, target: 'webkit', version: '1' })
    expect((await Bun.file(join(cwd, 'dist-webkit', 'manifest.json')).json()).scripts).toEqual([])
  })

  it('reports content scripts that would overwrite one another', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'extension-scripts-'))
    dirs.push(cwd)
    const entries = ['first/index.ts', 'second/index.ts']
    for (const entry of entries)
      await Bun.write(join(cwd, entry), 'console.log("fixture")')
    await expect(buildExtension({
      name: 'Duplicate',
      description: 'Fixture',
      content: entries.map(entry => ({ entry, matches: ['<all_urls>'] })),
    }, { cwd, version: '1' })).rejects.toThrow('index.js')
  })

  it('detects overlapping build destinations before cleaning either target', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'extension-targets-'))
    dirs.push(cwd)
    const previous = join(cwd, 'dist', 'previous')
    await Bun.write(previous, 'keep')
    await expect(buildAllTargets({
      name: 'Overlap',
      description: 'Fixture',
      outdir: { chrome: 'dist/subpath', firefox: 'dist' },
    }, { cwd, version: '1' })).rejects.toThrow('overlap')
    expect(await Bun.file(previous).text()).toBe('keep')
  })

  it('refuses to clean the project root even when the output path is normalized', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'extension-root-'))
    dirs.push(cwd)
    const source = join(cwd, 'entry.ts')
    await Bun.write(source, 'keep')
    await expect(buildExtension({ name: 'Root', description: 'Fixture' }, {
      cwd, outdir: 'build/..', version: '1',
    })).rejects.toThrow('project root')
    expect(await Bun.file(source).text()).toBe('keep')
  })

  it('resolves includes from resources/partials by default', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'browser-extension-partials-'))
    dirs.push(cwd)
    await mkdir(join(cwd, 'resources/views'), { recursive: true })
    await mkdir(join(cwd, 'resources/partials'), { recursive: true })
    await Bun.write(join(cwd, 'resources/views/popup.stx'), '<main>@include(\'message\')</main>')
    await Bun.write(join(cwd, 'resources/partials/message.stx'), '<p>Built from resources/partials</p>')

    const config: ExtensionConfig = {
      name: 'Partials Test',
      description: 'Verifies the Stacks resource layout.',
      pages: { popup: 'resources/views/popup.stx' },
    }
    const { outdir } = await buildExtension(config, { cwd, target: 'chrome', version: '1.0.0', minify: false })

    expect(await Bun.file(join(outdir, 'popup.html')).text()).toContain('<p>Built from resources/partials</p>')
  })
})
