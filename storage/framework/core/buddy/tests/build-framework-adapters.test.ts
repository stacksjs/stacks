import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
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

describe('buddy build:react and build:svelte (#3772, #1251, #1277)', () => {
  test('buildFrameworkAdapters generates React wrappers and declarations from repo custom-elements.json', async () => {
    const outDir = makeTempDir('stacks-react-cli-')
    const result = await buildFrameworkAdapters({
      framework: 'react',
      root: REPO_ROOT,
      outDir,
    })

    expect(result.framework).toBe('react')
    expect(result.components).toContain('StartMenu')
    expect(existsSync(join(outDir, 'index.ts'))).toBe(true)
    expect(existsSync(join(outDir, 'react-elements.d.ts'))).toBe(true)
    expect(existsSync(join(outDir, 'components/StartMenu.tsx'))).toBe(true)
    expect(readFileSync(join(outDir, 'react-elements.d.ts'), 'utf8')).toContain('"stacks-start-menu"')
  })

  test('buildFrameworkAdapters generates Svelte wrappers and declarations from repo custom-elements.json', async () => {
    const outDir = makeTempDir('stacks-svelte-cli-')
    const result = await buildFrameworkAdapters({
      framework: 'svelte',
      root: REPO_ROOT,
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

    const reactRun = Bun.spawnSync(['./buddy', 'build:react', '--out-dir', reactOut, '--json'], {
      cwd: REPO_ROOT,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(reactRun.exitCode, reactRun.stderr.toString()).toBe(0)
    const reactReport = JSON.parse(reactRun.stdout.toString()) as { framework: string, components: string[] }
    expect(reactReport.framework).toBe('react')
    expect(reactReport.components).toContain('LoginForm')

    const svelteRun = Bun.spawnSync(['./buddy', 'build:svelte', '--out-dir', svelteOut, '--json'], {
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
