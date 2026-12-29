import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  generateReactDeclarations,
  generateReactPackage,
  generateSvelteDeclarations,
  generateSveltePackage,
  parseCustomElementsManifest,
  scaffoldReactIntegration,
  scaffoldSvelteIntegration,
  writeFrameworkAdapterPackage,
} from '../src/frameworks'

const tempDirs: string[] = []

function makeTempDir(prefix = 'stacks-ui-frameworks-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

const REAL_MANIFEST_PATH = resolve(import.meta.dir, '../../../libs/components/stx/dist/custom-elements.json')

describe('React (#1251) and Svelte (#1277) UI component adapters', () => {
  test('parses the repository custom-elements.json manifest into normalized component descriptors', () => {
    const raw = readFileSync(REAL_MANIFEST_PATH, 'utf8')
    const descriptors = parseCustomElementsManifest(raw)

    expect(descriptors.length).toBeGreaterThanOrEqual(8)
    const startMenu = descriptors.find(d => d.tagName === 'stacks-start-menu')
    expect(startMenu).toBeDefined()
    expect(startMenu?.className).toBe('StartMenu')
    expect(startMenu?.events.map(e => e.name)).toContain('log-off')
    expect(startMenu?.events.map(e => e.handlerProp)).toContain('onLogOff')

    const contextMenuItem = descriptors.find(d => d.tagName === 'stacks-context-menu-item')
    expect(contextMenuItem?.props.find(p => p.name === 'hasSubmenu')?.attribute).toBe('has-submenu')
  })

  test('generates typed React 18/19 wrappers and JSX declarations from real Stacks components (#1251)', async () => {
    const raw = readFileSync(REAL_MANIFEST_PATH, 'utf8')
    const pkg = generateReactPackage(raw, { elementsImport: '@stacksjs/components/bundle' })

    expect(pkg.framework).toBe('react')
    expect(pkg.components).toContain('StartMenu')
    expect(pkg.components).toContain('LoginForm')
    expect(pkg.files['index.ts']).toContain(`export { StartMenu } from './components/StartMenu'`)
    expect(pkg.files['components/StartMenu.tsx']).toContain('forwardRef<HTMLElement, StartMenuProps>')
    expect(pkg.files['components/StartMenu.tsx']).toContain(`["log-off", props.onLogOff]`)
    expect(pkg.files['components/StartMenu.tsx']).toContain(`createElement("stacks-start-menu"`)
    expect(pkg.files['react-elements.d.ts']).toContain('interface IntrinsicElements')
    expect(pkg.files['react-elements.d.ts']).toContain('"stacks-start-menu"')
    expect(pkg.files['react-elements.d.ts']).toContain('onLogOff?:')

    const outDir = makeTempDir('stacks-react-out-')
    const report = await writeFrameworkAdapterPackage(pkg, outDir)
    expect(report.files.length).toBe(Object.keys(pkg.files).length)
    expect(existsSync(join(outDir, 'react-elements.d.ts'))).toBe(true)
    expect(existsSync(join(outDir, 'components/StartMenu.tsx'))).toBe(true)
  })

  test('generates typed Svelte 5 wrappers and svelteHTML declarations from real Stacks components (#1277)', async () => {
    const raw = readFileSync(REAL_MANIFEST_PATH, 'utf8')
    const pkg = generateSveltePackage(raw, { elementsImport: '@stacksjs/components/bundle' })

    expect(pkg.framework).toBe('svelte')
    expect(pkg.components).toContain('StartMenu')
    expect(pkg.components).toContain('LoginForm')
    expect(pkg.files['index.ts']).toContain(`export { default as StartMenu } from './components/StartMenu.svelte'`)
    expect(pkg.files['components/StartMenu.svelte']).toContain('<script lang="ts">')
    expect(pkg.files['components/StartMenu.svelte']).toContain('const { children, ...restProps }: Props = $props()')
    expect(pkg.files['components/StartMenu.svelte']).toContain(`["log-off", restProps.onLogOff`)
    expect(pkg.files['components/StartMenu.svelte']).toContain('<stacks-start-menu')
    expect(pkg.files['svelte-elements.d.ts']).toContain('declare namespace svelteHTML')
    expect(pkg.files['svelte-elements.d.ts']).toContain('"on:log-off"?:')

    const outDir = makeTempDir('stacks-svelte-out-')
    const report = await writeFrameworkAdapterPackage(pkg, outDir)
    expect(report.files.length).toBe(Object.keys(pkg.files).length)
    expect(existsSync(join(outDir, 'svelte-elements.d.ts'))).toBe(true)
    expect(existsSync(join(outDir, 'components/StartMenu.svelte'))).toBe(true)
  })

  test('rejects invalid custom element tag names and path traversal outputs', async () => {
    expect(() => parseCustomElementsManifest({
      schemaVersion: '1.0.0',
      modules: [{
        path: './bad.js',
        declarations: [{ customElement: true, name: 'Bad', tagName: 'nohyphen' }],
      }],
    })).toThrow('Invalid custom element tagName')

    const descriptors = parseCustomElementsManifest({
      schemaVersion: '1.0.0',
      modules: [{
        path: './demo.js',
        declarations: [{
          customElement: true,
          name: 'DemoCard',
          tagName: 'stacks-demo-card',
          members: [{ kind: 'field', name: 'active', attribute: 'active', type: { text: 'boolean' }, reflects: true }],
          events: [{ name: 'card-select', type: { text: 'CustomEvent<{ id: string }>' } }],
        }],
      }],
    })
    expect(generateReactDeclarations(descriptors)).toContain('onCardSelect?: (event: CustomEvent<{ id: string }>) => void')
    expect(generateSvelteDeclarations(descriptors)).toContain('"on:card-select"?: (event: CustomEvent<{ id: string }>) => void')

    await expect(writeFrameworkAdapterPackage(
      { framework: 'react', components: ['Evil'], files: { '../escape.ts': 'bad' } },
      makeTempDir(),
    )).rejects.toThrow('Unsafe adapter output path')
  })

  test('scaffolds zero-config React 18/19 and Svelte 5 onboarding packages with and without manifests', async () => {
    const manifestDir = makeTempDir()
    const manifestFile = join(manifestDir, 'custom-elements.json')
    await Bun.write(manifestFile, JSON.stringify({
      schemaVersion: '1.0.0',
      modules: [{
        path: './button.js',
        declarations: [{
          customElement: true,
          name: 'StacksButton',
          tagName: 'stacks-button',
          members: [{ kind: 'field', name: 'disabled', attribute: 'disabled', type: { text: 'boolean' }, reflects: true }],
          events: [{ name: 'stacks-click', type: { text: 'CustomEvent<{ ok: boolean }>' } }],
        }],
      }],
    }))

    const reactOut = makeTempDir()
    const reactReport = await scaffoldReactIntegration({
      outDir: reactOut,
      manifestPath: manifestFile,
      packageName: '@acme/ui-react',
    })
    expect(reactReport.framework).toBe('react')
    expect(reactReport.components).toEqual(['StacksButton'])
    const reactPkg = JSON.parse(readFileSync(join(reactOut, 'package.json'), 'utf8')) as { name: string, peerDependencies: Record<string, string> }
    expect(reactPkg.name).toBe('@acme/ui-react')
    expect(reactPkg.peerDependencies.react).toContain('^19.0.0')
    expect(readFileSync(join(reactOut, 'README.md'), 'utf8')).toContain('buddy build:react')

    const svelteOut = makeTempDir()
    const svelteReport = await scaffoldSvelteIntegration({
      outDir: svelteOut,
      manifestPath: manifestFile,
      packageName: '@acme/ui-svelte',
    })
    expect(svelteReport.framework).toBe('svelte')
    expect(svelteReport.components).toEqual(['StacksButton'])
    const sveltePkg = JSON.parse(readFileSync(join(svelteOut, 'package.json'), 'utf8')) as { name: string, peerDependencies: Record<string, string> }
    expect(sveltePkg.name).toBe('@acme/ui-svelte')
    expect(sveltePkg.peerDependencies.svelte).toContain('^5.0.0')
    expect(readFileSync(join(svelteOut, 'README.md'), 'utf8')).toContain('buddy build:svelte')

    // Starter scaffold works cleanly even before custom-elements.json is built
    const starterOut = makeTempDir()
    const starter = await scaffoldReactIntegration({ outDir: starterOut })
    expect(starter.manifestUsed).toBeNull()
    expect(starter.components).toEqual([])
    expect(readFileSync(join(starterOut, 'index.ts'), 'utf8')).toContain('@stacksjs/components/bundle')
  })
})
