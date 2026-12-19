import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { alias, workspacePackages, workspaceSourceAliases, workspaceSourcePaths } from '../src/index'

const tempDirs: string[] = []

function makeTempCore(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-alias-deep-'))
  tempDirs.push(dir)
  return dir
}

function writeRel(root: string, rel: string, content: string): void {
  const full = join(root, rel)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('@stacksjs/alias deep edge cases', () => {
  test('supports string shorthand and top-level conditional object exports in package.json', () => {
    const core = makeTempCore()
    writeRel(core, 'package.json', JSON.stringify({ name: 'stacks', exports: {} }))
    writeRel(core, 'alpha/package.json', JSON.stringify({ name: '@stacksjs/alpha', exports: './dist/index.js' }))
    writeRel(core, 'alpha/src/index.ts', 'export const alpha = 1\n')
    writeRel(core, 'beta/package.json', JSON.stringify({
      name: '@stacksjs/beta',
      exports: { types: './dist/index.d.ts', import: './dist/index.js', default: './dist/index.js' },
    }))
    writeRel(core, 'beta/src/index.ts', 'export const beta = 2\n')
    writeRel(core, 'gamma/package.json', JSON.stringify({ name: '@stacksjs/gamma', exports: null }))

    const aliases = workspaceSourceAliases(core)
    expect(aliases['@stacksjs/alpha']).toBe(join(core, 'alpha/src/index.ts'))
    expect(aliases['@stacksjs/beta']).toBe(join(core, 'beta/src/index.ts'))
    expect(aliases['@stacksjs/gamma']).toBeUndefined()
  })

  test('rejects path traversal with forward slash, backslash, and null bytes in export targets', () => {
    const core = makeTempCore()
    writeRel(core, 'package.json', JSON.stringify({ name: 'stacks', exports: {} }))
    writeRel(core, 'evil/package.json', JSON.stringify({ name: '@stacksjs/evil', exports: { '.': './dist/../../etc/passwd' } }))

    expect(() => workspaceSourceAliases(core)).toThrow('Invalid workspace export')

    writeRel(core, 'evil/package.json', JSON.stringify({ name: '@stacksjs/evil', exports: { '.': './dist/..\\../secret.js' } }))
    expect(() => workspaceSourceAliases(core)).toThrow('Invalid workspace export')

    writeRel(core, 'evil/package.json', JSON.stringify({ name: '@stacksjs/evil', exports: { '.': './dist/index.js\0.ts' } }))
    expect(() => workspaceSourceAliases(core)).toThrow('Invalid workspace export')
  })

  test('rejects invalid export subpath keys that are neither "." nor "./*" nor valid conditions', () => {
    const core = makeTempCore()
    writeRel(core, 'package.json', JSON.stringify({ name: 'stacks', exports: {} }))
    writeRel(core, 'bad/package.json', JSON.stringify({ name: '@stacksjs/bad', exports: { foo: './dist/index.js' } }))
    writeRel(core, 'bad/src/index.ts', 'export {}\n')

    expect(() => workspaceSourceAliases(core)).toThrow('Invalid workspace export key')
  })

  test('rejects workspace manifest with missing name and ignores non-directory entries', () => {
    const core = makeTempCore()
    writeRel(core, 'README.md', 'not a dir')
    writeRel(core, 'empty-dir/note.txt', 'no package.json')
    writeRel(core, 'nameless/package.json', JSON.stringify({ version: '1.0.0' }))

    expect(() => workspacePackages(core)).toThrow('Workspace manifest has no name')
  })

  test('resolves wildcard exports, .tsx sources, and web-components bundle fallback', () => {
    const core = makeTempCore()
    writeRel(core, 'package.json', JSON.stringify({ name: 'stacks', exports: {} }))
    writeRel(core, 'ui/package.json', JSON.stringify({
      name: '@stacksjs/ui-test',
      exports: { '.': './dist/index.js', './parts/*': './dist/parts/*.js' },
    }))
    writeRel(core, 'ui/src/index.tsx', 'export const App = () => null\n')
    writeRel(core, 'ui/src/parts/btn.ts', 'export const Btn = 1\n')
    writeRel(core, 'wc/package.json', JSON.stringify({
      name: '@stacksjs/wc-test',
      stacks: { kind: 'web-components' },
      exports: { '.': './dist/bundle.js', './style.css': './dist/style.css' },
    }))
    writeRel(core, 'wc/src/index.ts', 'export const wc = true\n')

    const aliases = workspaceSourceAliases(core)
    expect(aliases['@stacksjs/ui-test']).toBe(join(core, 'ui/src/index.tsx'))
    expect(aliases['@stacksjs/ui-test/parts/*']).toBe(join(core, 'ui/src/parts/*.ts'))
    expect(aliases['@stacksjs/wc-test']).toBe(join(core, 'wc/src/index.ts'))
    expect(aliases['@stacksjs/wc-test/style.css']).toBeUndefined()
  })

  test('workspaceSourcePaths formats forward-slash relative paths from configDirectory', () => {
    const root = makeTempCore()
    const core = join(root, 'core')
    const siblingConfig = join(root, 'configs')
    mkdirSync(siblingConfig, { recursive: true })
    writeRel(core, 'package.json', JSON.stringify({ name: 'stacks', exports: {} }))
    writeRel(core, 'a/package.json', JSON.stringify({ name: '@stacksjs/a', exports: { '.': './dist/index.js' } }))
    writeRel(core, 'a/src/index.ts', 'export const a = 1\n')

    const fromParent = workspaceSourcePaths(core, root)
    expect(fromParent['@stacksjs/a']).toEqual(['./core/a/src/index.ts'])

    const fromSibling = workspaceSourcePaths(core, siblingConfig)
    expect(fromSibling['@stacksjs/a']).toEqual(['./../core/a/src/index.ts'])
  })

  test('rejects unsupported umbrella exports and missing umbrella package targets', () => {
    const core = makeTempCore()
    writeRel(core, 'package.json', JSON.stringify({ name: 'stacks', exports: { './bad': './dist/UPPER.js' } }))
    expect(() => workspaceSourceAliases(core)).toThrow('Unsupported umbrella export')

    writeRel(core, 'package.json', JSON.stringify({ name: 'stacks', exports: { './ghost': './dist/ghost.js' } }))
    expect(() => workspaceSourceAliases(core)).toThrow('Umbrella export has no workspace package')
  })

  test('static alias map has consistent non-empty string targets', () => {
    const entries = Object.entries(alias)
    expect(entries.length).toBeGreaterThan(100)
    for (const [key, value] of entries) {
      expect(typeof key).toBe('string')
      expect(key.length).toBeGreaterThan(0)
      expect(typeof value).toBe('string')
      expect(value.length).toBeGreaterThan(0)
    }
  })
})

test.each([
  { label: 'custom conditions alongside a supported default', target: { worker: './dist/worker.js', default: './dist/index.js' } },
  { label: 'a default after unmatched alternatives', target: { bun: [{ browser: './dist/web.js' }], default: './dist/index.js' } },
  { label: 'root fallback arrays', target: [{ browser: './dist/browser.js' }, './dist/index.js'] },
  { label: 'nested fallback arrays', target: { '.': { import: [{ worker: './dist/worker.js' }, './dist/index.js'] } } },
])('source aliases select the runtime entry for $label', ({ target }) => {
  const core = makeTempCore()
  writeRel(core, 'package.json', JSON.stringify({ name: 'stacks' }))
  writeRel(core, 'lib/package.json', JSON.stringify({ name: 'lib', exports: target }))
  writeRel(core, 'lib/src/index.ts', 'export {}')
  expect(workspaceSourceAliases(core)).toEqual({ lib: join(core, 'lib/src/index.ts') })
})

test.each([
  { label: 'shorthand', target: './dist/auth.js', dir: 'auth' },
  { label: 'conditional', target: { browser: './dist/web.js', bun: './dist/auth.js' }, dir: 'auth' },
  { label: 'numbered package', target: { '.': './dist/auth2.js' }, dir: 'auth2' },
])('umbrella aliases map the $label root export to its workspace source', ({ target, dir }) => {
  const core = makeTempCore()
  writeRel(core, 'package.json', JSON.stringify({ name: 'stacks', exports: target }))
  writeRel(core, `${dir}/package.json`, JSON.stringify({ name: '@fixture/auth' }))
  writeRel(core, `${dir}/src/index.ts`, 'export {}')
  expect(workspaceSourceAliases(core).stacks).toBe(join(core, dir, 'src/index.ts'))
})
