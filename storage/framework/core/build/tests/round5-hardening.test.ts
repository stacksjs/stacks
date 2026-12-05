import { describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { transpilePackage, validateRuntimeExports } from '../src/index'

describe('@stacksjs/build Round 5 hardening', () => {
  it('validateRuntimeExports checks all JS entrypoints declared in package.json#exports', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stacks-build-exports-'))
    try {
      await mkdir(join(root, 'dist'))
      await writeFile(join(root, 'package.json'), JSON.stringify({
        type: 'module',
        exports: {
          '.': { import: './dist/index.js' },
          './broken': { import: './dist/broken.js' },
        },
      }))
      await writeFile(join(root, 'dist/index.js'), 'export const ok = 1\n')
      await writeFile(join(root, 'dist/broken.js'), 'export const { class = "bad" } = {}\n')

      await expect(validateRuntimeExports(root)).rejects.toThrow('cannot be imported')
    }
    finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('transpilePackage cleans stale dist/ files and transpiles .tsx files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stacks-build-tsx-'))
    try {
      await mkdir(join(root, 'src'), { recursive: true })
      await mkdir(join(root, 'dist'), { recursive: true })
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: '@stacksjs/test-tsx', type: 'module' }))
      await writeFile(join(root, 'dist/stale.js'), 'export const stale = true\n')
      await writeFile(join(root, 'src/index.ts'), 'export { view } from "./view.tsx"\n')
      await writeFile(join(root, 'src/view.tsx'), 'export function view(): string { return "ok" }\n')

      await transpilePackage({ dir: root, external: [] })

      expect(await Bun.file(join(root, 'dist/stale.js')).exists()).toBe(false)
      expect(await Bun.file(join(root, 'dist/view.js')).exists()).toBe(true)
      expect(await Bun.file(join(root, 'dist/index.js')).text()).toContain('./view.js')
    }
    finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
