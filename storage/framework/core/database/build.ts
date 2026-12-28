import { frameworkExternal, intro, outro, transpilePackage } from '../build/src'

const { startTime } = await intro({
  dir: import.meta.dir,
})

// Transpile file-by-file (Bun.Transpiler) instead of bundling with Bun.build:
// the bundler mangles this package's barrel re-exports into invalid
// `export { x as y }` where `x` is never declared — the "Exported binding 'X'
// needs to refer to a top-level declared variable" crash that broke every
// consumer on import (stacks 0.70.85–0.70.88). See core/build/src/index.ts.
// `dynamodb-tooling` (pulled in transitively) lazy-imports `confbox/*`
// subpaths that Bun can't resolve at build time; externalizing the tooling
// (and those subpaths) keeps the .d.ts pass from failing on them — they
// resolve from the consumer's node_modules at runtime like any other dep.
await transpilePackage({
  dir: import.meta.dir,
  external: frameworkExternal([
    'bun',
    'dynamodb-tooling',
    'confbox',
    'confbox/yaml',
    'confbox/jsonc',
    'confbox/json5',
    'confbox/toml',
  ]),
})

// Keep `@stacksjs/database` and `@stacksjs/database/runtime` free of heavy
// framework barrels and CLI-only parsers (`acorn`, `./model-verify`,
// `@stacksjs/storage`, `@stacksjs/router`, `@stacksjs/stx`,
// `@stacksjs/ts-cloud`, `@stacksjs/cli`, `@stacksjs/tunnel`) so compiled apps
// and CLIs importing `db` stay lean (stacksjs/stacks#3763).
const forbiddenDatabaseDeps = new Set<string>()
const bundleProbe = await Bun.build({
  entrypoints: ['./dist/index.js', './dist/runtime.js'],
  format: 'esm',
  target: 'bun',
  minify: true,
  external: frameworkExternal(),
  plugins: [{
    name: 'database-lean-bundle-probe',
    setup(build) {
      build.onResolve(
        { filter: /^(?:acorn|stripe|localtunnels|@stacksjs\/(?:storage|router|stx|ts-cloud|cli|tunnel|payments|auth|queue|realtime))$/ },
        ({ path }) => {
          forbiddenDatabaseDeps.add(path)
          return { path, external: true }
        },
      )
      build.onResolve(
        { filter: /(?:^|\/)model-verify(?:\.[cm]?[jt]s)?$/ },
        ({ path }) => {
          forbiddenDatabaseDeps.add(path)
          return { path, external: true }
        },
      )
    },
  }],
})

if (!bundleProbe.success)
  throw new Error('The published @stacksjs/database entry points cannot be bundled.')

if (forbiddenDatabaseDeps.size) {
  throw new Error(
    `Heavy or optional barrels were statically resolved by @stacksjs/database: ${[...forbiddenDatabaseDeps].join(', ')}`,
  )
}

await outro({
  dir: import.meta.dir,
  startTime,
  result: { errors: [], warnings: [] },
})
