import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildWorkspacePackages,
  dependencyLayers,
  frameworkExternal,
  outro,
  rewriteRelativeTsSpecifiers,
  validateDeclarations,
  validateRuntimeExports,
  workspaceBuildTargets,
} from '../src/index'

const tempDirs: string[] = []

function makeTempDir(prefix = 'stacks-build-deep-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('@stacksjs/build deep edge cases', () => {
  test('dependencyLayers handles empty input, self-deps, external deps, diamond DAGs, duplicates, and cycles', () => {
    expect(dependencyLayers([])).toEqual([])

    const layers = dependencyLayers([
      { name: 'd', dependencies: ['b', 'c', 'a', 'external-pkg'] },
      { name: 'c', dependencies: ['a'] },
      { name: 'b', dependencies: ['a', 'b'] }, // self-dependency ignored
      { name: 'a', dependencies: ['unknown-dep'] },
    ])
    expect(layers.map(l => l.map(p => p.name))).toEqual([['a'], ['b', 'c'], ['d']])

    expect(() => dependencyLayers([
      { name: 'dup', dependencies: [] },
      { name: 'dup', dependencies: [] },
    ])).toThrow('duplicate package name: dup')

    expect(() => dependencyLayers([
      { name: 'x', dependencies: ['y'] },
      { name: 'y', dependencies: ['z'] },
      { name: 'z', dependencies: ['x'] },
    ])).toThrow('dependency cycle:')
  })

  test('rewriteRelativeTsSpecifiers rewrites relative .ts/.tsx in import/export positions while preserving non-import literals, .d.ts, and bare/package specifiers', () => {
    const input = [
      `import a from './foo.ts'`,
      `import b from "../bar/baz.tsx"`,
      `const types = './dist/index.d.ts'`,
      `const dtsx = './dist/index.d.tsx'`,
      `import pkg from '@stacksjs/foo/bar.ts'`,
      `import abs from '/abs/path.ts'`,
      `const loader = () => import('./commands/deploy.ts')`,
      `const nonImport = { cfg: './buddy.config.ts', glob: './*.ts' }`,
    ].join('\n')

    const out = rewriteRelativeTsSpecifiers(input)
    expect(out).toContain(`import a from './foo.js'`)
    expect(out).toContain(`import b from "../bar/baz.js"`)
    expect(out).toContain(`const types = './dist/index.d.ts'`)
    expect(out).toContain(`const dtsx = './dist/index.d.tsx'`)
    expect(out).toContain(`import pkg from '@stacksjs/foo/bar.ts'`)
    expect(out).toContain(`import abs from '/abs/path.ts'`)
    expect(out).toContain(`import('./commands/deploy.js')`)
    expect(out).toContain(`cfg: './buddy.config.ts'`)
    expect(out).toContain(`glob: './*.ts'`)
  })

  test('outro extracts message from Bun.build log objects and rejects esbuild error arrays', async () => {
    const dir = makeTempDir()
    const origLog = console.log
    const origErr = console.error
    console.log = () => {}
    console.error = () => {}
    try {
      await expect(outro({
        dir,
        startTime: Date.now(),
        result: { success: false, logs: [{ message: 'Could not resolve missing-dep' }] },
      })).rejects.toThrow('Build failed: Could not resolve missing-dep')

      await expect(outro({
        dir,
        startTime: Date.now(),
        result: { errors: [{ text: 'syntax boom' }] },
      })).rejects.toThrow('Build failed with errors:')
    }
    finally {
      console.log = origLog
      console.error = origErr
    }
  })

  test('validateDeclarations rejects malformed .d.ts and passes valid .d.ts', async () => {
    const dir = makeTempDir()
    mkdirSync(join(dir, 'dist'), { recursive: true })
    writeFileSync(join(dir, 'dist/good.d.ts'), 'export interface Good { id: number }\n')
    await expect(validateDeclarations(dir)).resolves.toBeUndefined()

    writeFileSync(join(dir, 'dist/bad.d.ts'), 'export interface Broken extends {\n')
    await expect(validateDeclarations(dir)).rejects.toThrow('Invalid declaration generated')
  })

  test('validateRuntimeExports returns early when dist/index.js is missing and catches broken re-exports', async () => {
    const dir = makeTempDir()
    await expect(validateRuntimeExports(dir)).resolves.toBeUndefined()

    mkdirSync(join(dir, 'dist'), { recursive: true })
    writeFileSync(join(dir, 'dist/index.js'), 'export const ok = 123\n')
    await expect(validateRuntimeExports(dir)).resolves.toBeUndefined()

    writeFileSync(join(dir, 'dist/index.js'), 'export { missingBinding as broken }\n')
    await expect(validateRuntimeExports(dir)).rejects.toThrow('cannot be imported')
  })

  test('frameworkExternal handles missing/corrupt package.json and includes own deps + wildcard subpaths', () => {
    const missingDir = makeTempDir()
    const fallback = frameworkExternal(['custom-extra'], missingDir)
    expect(fallback).toContain('@stacksjs/*')
    expect(fallback).toContain('custom-extra')

    const validDir = makeTempDir()
    writeFileSync(join(validDir, 'package.json'), JSON.stringify({
      name: '@stacksjs/sample',
      dependencies: { 'my-dep': '^1.0.0' },
      peerDependencies: { 'my-peer': '^2.0.0' },
      optionalDependencies: { 'my-opt': '^3.0.0' },
    }))
    const ext = frameworkExternal([], validDir)
    expect(ext).toContain('my-dep')
    expect(ext).toContain('my-dep/*')
    expect(ext).toContain('my-peer')
    expect(ext).toContain('my-peer/*')
    expect(ext).toContain('my-opt')
    expect(ext).toContain('my-opt/*')
  })

  test('workspaceBuildTargets skips private packages and packages without build script; buildWorkspacePackages rejects non-buildable dirs', async () => {
    const root = makeTempDir()
    mkdirSync(join(root, 'pub'), { recursive: true })
    mkdirSync(join(root, 'priv'), { recursive: true })
    mkdirSync(join(root, 'nobuild'), { recursive: true })
    writeFileSync(join(root, 'pub/package.json'), JSON.stringify({ name: 'pub', scripts: { build: 'echo ok' } }))
    writeFileSync(join(root, 'priv/package.json'), JSON.stringify({ name: 'priv', private: true, scripts: { build: 'echo no' } }))
    writeFileSync(join(root, 'nobuild/package.json'), JSON.stringify({ name: 'nobuild', scripts: { test: 'echo t' } }))

    const targets = workspaceBuildTargets(root)
    expect(targets).toEqual([join(root, 'pub')])

    await expect(buildWorkspacePackages([join(root, 'nobuild')])).rejects.toThrow('Not a buildable workspace package')
  })
})
