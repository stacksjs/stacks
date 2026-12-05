import { dts } from '@dtsx/bun'
import { frameworkExternal, intro, outro } from '../build/src'

const { startTime } = await intro({
  dir: import.meta.dir,
})

const result = await Bun.build({
  /*
   * Every entry point `package.json` exports, not just the root.
   *
   * `exports` declares `./database` and `./dynamodb` pointing at
   * `dist/database.js` and `dist/dynamodb.js`, and this built only
   * `src/index.ts` - so both subpaths resolved to nothing, and importing
   * `@stacksjs/testing/database` could not work from an installed package.
   */
  entrypoints: ['./src/index.ts', './src/database.ts', './src/dynamodb.ts', './src/browser.ts', './src/lighthouse.ts', './src/isolated.ts', './src/disposable-database.ts', './src/schema.ts', './src/service.ts', './src/time.ts', './src/hq.ts', './src/fakes.ts', './src/factory.ts', './src/assertable-json.ts', './src/snapshots.ts', './src/faults.ts', './src/a11y.ts', './src/openapi-assertions.ts'],
  root: './src',
  outdir: './dist',
  format: 'esm',
  target: 'bun',
  // sourcemap: 'linked',
  minify: true,
  external: frameworkExternal(),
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
