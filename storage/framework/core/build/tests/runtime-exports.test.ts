import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validateRuntimeExports } from '../src/index'

test.each([
  { name: 'invalid emitted JavaScript', code: 'export const { class = "input" } = {};', rejects: true },
  { name: 'a browser environment requirement', code: 'export const node = document.createElement("div")', rejects: false },
  { name: 'valid emitted JavaScript', code: 'export const value = 1', rejects: false },
])('runtime export check: $name', async ({ code, rejects }) => {
  const root = await mkdtemp(join(tmpdir(), 'stacks-runtime-exports-'))
  try {
    await mkdir(join(root, 'dist'))
    await writeFile(join(root, 'package.json'), '{"type":"module"}')
    await writeFile(join(root, 'dist/index.js'), code)
    if (rejects)
      await expect(validateRuntimeExports(root)).rejects.toThrow('cannot be imported')
    else
      await expect(validateRuntimeExports(root)).resolves.toBeUndefined()
  }
  finally { await rm(root, { recursive: true, force: true }) }
})

test.each([
  { manifest: { exports: { './api': { import: './dist/api.js' } } }, file: 'api.js', code: null },
  { manifest: { exports: './dist/api.mjs' }, file: 'api.mjs', code: 'export const =' },
  { manifest: { exports: { require: './dist/api.cjs' } }, file: 'api.cjs', code: 'module.exports =' },
  { manifest: { main: 'dist/legacy.js' }, file: 'legacy.js', code: 'export const =' },
  { manifest: { module: './dist/modern.js' }, file: 'modern.js', code: 'export const =' },
  { manifest: { exports: './dist/index.js' }, file: 'index.js', code: 'export * from "./missing.js"' },
])('a broken public entry fails the build for $file', async ({ manifest, file, code }) => {
  const root = await mkdtemp(join(tmpdir(), 'stacks-entry-'))
  try {
    await writeFile(join(root, 'package.json'), JSON.stringify(manifest))
    await mkdir(join(root, 'dist'))
    if (code !== null)
      await writeFile(join(root, 'dist', file), code)
    await expect(validateRuntimeExports(root)).rejects.toThrow(file)
  }
  finally { await rm(root, { recursive: true, force: true }) }
})
