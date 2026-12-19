import { dts } from '@dtsx/bun'
import { frameworkExternal, intro, outro } from '../build/src'

const { startTime } = await intro({ dir: import.meta.dir })

const result = await Bun.build({
  entrypoints: ['./src/index.ts'],
  outdir: './dist',
  format: 'esm',
  target: 'browser',
  minify: true,
  external: frameworkExternal(),
  plugins: [dts({ root: './src', outdir: './dist', bundle: true })],
})

// Bundle just Craft's deep link adapter so web consumers never have to load
// or tree-shake the full native SDK.
const browser = await Bun.build({
  entrypoints: ['./src/browser.ts'],
  outdir: './dist',
  format: 'esm',
  target: 'browser',
  minify: true,
  plugins: [dts({ root: './src', outdir: './dist', bundle: true })],
})
if (!browser.success) throw new Error(`Mobile browser build failed: ${browser.logs.join('\n')}`)

const testing = await Bun.build({
  entrypoints: ['./src/testing.ts'],
  outdir: './dist',
  format: 'esm',
  target: 'bun',
  external: frameworkExternal(),
  plugins: [dts({ root: './src', outdir: './dist', bundle: true })],
})
if (!testing.success) throw new Error(`Mobile testing build failed: ${testing.logs.join('\n')}`)

// The package validator follows every exported runtime entry, including browser and testing.
await outro({ dir: import.meta.dir, startTime, result })
