import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { buildFrameworkAdapters } from '../src/commands/build'

const tempDirs: string[] = []

function makeTempDir(prefix = 'stacks-buddy-adapters-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

const REPO_ROOT = resolve(import.meta.dir, '../../../../..')

/** A web component as the manifest describes one. */
function component(name: string, tagName: string, events: string[]) {
  const file = `./${tagName}.js`
  return {
    kind: 'javascript-module',
    path: file,
    declarations: [{
      kind: 'class',
      name,
      customElement: true,
      tagName,
      members: [{ kind: 'field', name: 'userName', type: { text: 'string' }, default: '"Developer"', attribute: 'user-name', reflects: true }],
      events: events.map(event => ({ name: event, type: { text: 'CustomEvent<unknown>' } })),
      slots: [{ name: 'footer' }],
      cssProperties: [],
    }],
    exports: [{ kind: 'js', name, declaration: { name, module: file } }],
  }
}

/**
 * A project whose components are built. The repository's own manifest is a
 * build output, so a fresh checkout has none.
 */
function makeProject(): string {
  const root = makeTempDir('stacks-adapters-project-')
  const dist = join(root, 'storage/framework/libs/components/stx/dist')
  mkdirSync(dist, { recursive: true })
  writeFileSync(join(dist, 'custom-elements.json'), JSON.stringify({
    schemaVersion: '1.0.0',
    modules: [component('StartMenu', 'stacks-start-menu', ['log-off']), component('LoginForm', 'stacks-login-form', ['submit'])],
  }))
  return root
}

describe('buddy build:react and build:svelte (#3772, #1251, #1277)', () => {
  test('buildFrameworkAdapters generates React wrappers and declarations from the project\'s custom-elements.json', async () => {
    const outDir = makeTempDir('stacks-react-cli-')
    const result = await buildFrameworkAdapters({
      framework: 'react',
      root: makeProject(),
      outDir,
    })

    expect(result.framework).toBe('react')
    expect(result.components).toContain('StartMenu')
    expect(existsSync(join(outDir, 'index.ts'))).toBe(true)
    expect(existsSync(join(outDir, 'react-elements.d.ts'))).toBe(true)
    expect(existsSync(join(outDir, 'components/StartMenu.tsx'))).toBe(true)
    expect(readFileSync(join(outDir, 'react-elements.d.ts'), 'utf8')).toContain('"stacks-start-menu"')
  })

  test('buildFrameworkAdapters generates Svelte wrappers and declarations from the project\'s custom-elements.json', async () => {
    const outDir = makeTempDir('stacks-svelte-cli-')
    const result = await buildFrameworkAdapters({
      framework: 'svelte',
      root: makeProject(),
      outDir,
    })

    expect(result.framework).toBe('svelte')
    expect(result.components).toContain('StartMenu')
    expect(existsSync(join(outDir, 'index.ts'))).toBe(true)
    expect(existsSync(join(outDir, 'svelte-elements.d.ts'))).toBe(true)
    expect(existsSync(join(outDir, 'components/StartMenu.svelte'))).toBe(true)
    expect(readFileSync(join(outDir, 'svelte-elements.d.ts'), 'utf8')).toContain('"on:log-off"')
  })

  test('fails clearly when custom-elements.json does not exist', async () => {
    const emptyRoot = makeTempDir('stacks-empty-root-')
    await expect(buildFrameworkAdapters({
      framework: 'react',
      root: emptyRoot,
    })).rejects.toThrow('Could not find custom-elements.json')
  })

  test('CLI buddy build:react --json and buddy build:svelte --json run end-to-end', () => {
    const reactOut = makeTempDir('stacks-cli-e2e-react-')
    const svelteOut = makeTempDir('stacks-cli-e2e-svelte-')
    const manifest = join(makeProject(), 'storage/framework/libs/components/stx/dist/custom-elements.json')

    const reactRun = Bun.spawnSync(['./buddy', 'build:react', '--manifest', manifest, '--out-dir', reactOut, '--json'], {
      cwd: REPO_ROOT,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(reactRun.exitCode, reactRun.stderr.toString()).toBe(0)
    const reactReport = JSON.parse(reactRun.stdout.toString()) as { framework: string, components: string[] }
    expect(reactReport.framework).toBe('react')
    expect(reactReport.components).toContain('LoginForm')

    const svelteRun = Bun.spawnSync(['./buddy', 'build:svelte', '--manifest', manifest, '--out-dir', svelteOut, '--json'], {
      cwd: REPO_ROOT,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(svelteRun.exitCode, svelteRun.stderr.toString()).toBe(0)
    const svelteReport = JSON.parse(svelteRun.stdout.toString()) as { framework: string, components: string[] }
    expect(svelteReport.framework).toBe('svelte')
    expect(svelteReport.components).toContain('LoginForm')
  }, 30_000)
})
