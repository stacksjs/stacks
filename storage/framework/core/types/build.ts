import { dts } from '@dtsx/bun'
import { frameworkExternal, intro, outro } from '../build/src'

const { startTime } = await intro({
  dir: import.meta.dir,
})

const result = await Bun.build({
  entrypoints: [
    './src/index.ts',
    './src/exit-code.ts',
    './src/hashing.ts',
    './src/library.ts',
    './src/mobile.ts',
    './src/security.ts',
    './src/stacks.ts',
    './src/utils.ts',
  ],
  // Public entrypoints must share one enum object.
  splitting: true,
  outdir: './dist',
  format: 'esm',
  target: 'bun',
  // sourcemap: 'linked',
  minify: true,
  external: frameworkExternal(['@stacksjs/ts-css']),
  plugins: [
    dts({
      root: './src',
      outdir: './dist',
    }),
  ],
})

await outro({
  dir: import.meta.dir,
  startTime,
  result,
})
