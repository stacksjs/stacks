import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { dts } from '@dtsx/bun'
import { frameworkExternal, intro, outro } from '../build/src'
import { publicModuleEntries } from '../build/src/public-entrypoints'

const { startTime } = await intro({
  dir: import.meta.dir,
})

const root = join(import.meta.dir, 'src')
const outdir = join(import.meta.dir, 'dist')
await rm(outdir, { recursive: true, force: true })

const result = await Bun.build({
  root,
  // The wildcard exports promise matching JavaScript for each public module.
  entrypoints: publicModuleEntries(root),
  // The root and narrow imports must share enums, presets and helpers.
  splitting: true,
  outdir,
  format: 'esm',
  target: 'bun',
  minify: true,
  external: frameworkExternal(['@stacksjs/ts-css'], import.meta.dir),
  plugins: [dts({ root, outdir })],
})

await outro({
  dir: import.meta.dir,
  startTime,
  result,
})
