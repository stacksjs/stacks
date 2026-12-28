import { mkdir, rm, stat } from 'node:fs/promises'
import { bold, dim, green, italic, log } from '@stacksjs/cli'
import { path as p } from '@stacksjs/path'
import { glob } from '@stacksjs/storage'

export { dependencyLayers } from './dependency-layers'
export type { DependencyPackage } from './dependency-layers'
export { buildWorkspacePackages, workspaceBuildTargets } from './workspace'
export type { WorkspaceBuildResult } from './workspace'

/**
 * Parse every generated declaration before a package can report a successful
 * build. The invalid emission shapes this used to repair (`method<T>: (…) => …`
 * and `interface Nameextends Base`) were fixed at the source in dtsx; what
 * remains here is a pure publish-time safety net that fails the build if any
 * `.d.ts` does not parse.
 */
export async function validateDeclarations(dir: string): Promise<void> {
  const files = await glob([p.resolve(dir, 'dist', '**/*.d.ts')], { absolute: true })
  const transpiler = new Bun.Transpiler({ loader: 'ts', target: 'bun' })

  for (const file of files) {
    const source = await Bun.file(file).text()

    try {
      transpiler.transformSync(source)
    }
    catch (cause) {
      throw new Error(`Invalid declaration generated at ${file}: ${cause instanceof Error ? cause.message : String(cause)}`)
    }
  }
}

/**
 * Link the built entry before a package can report a successful build.
 *
 * A minified bundle can emit `export { S as requireSite }` whose local `S`
 * was renamed away, which parses fine and only fails when something imports
 * the package: `Exported binding 'S' needs to refer to a top-level declared
 * variable`. That shipped three times (ts-collect, bun-router, and again in
 * sites/cms/analytics), each time discovered by a downstream app rather than
 * by us, so the check belongs here — at the moment the dist is produced.
 *
 * Loading happens in a subprocess because it EXECUTES module top-level code;
 * a package that needs env or a database at import must not fail its build
 * for that reason. Syntax and link errors are fatal. Runtime requirements
 * such as a browser DOM are left alone deliberately.
 */
function collectExportedJsEntries(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    if (/\.[cm]?js$/.test(value) && !value.includes('*'))
      out.add(value)
    return
  }
  if (value && typeof value === 'object') {
    for (const nested of Object.values(value as Record<string, unknown>))
      collectExportedJsEntries(nested, out)
  }
}

export async function validateRuntimeExports(dir: string): Promise<void> {
  const candidates = new Set<string>()
  const pkgPath = p.resolve(dir, 'package.json')
  if (await Bun.file(pkgPath).exists()) {
    const pkg = await Bun.file(pkgPath).json()
    collectExportedJsEntries(pkg.exports, candidates)
    for (const entry of [pkg.main, pkg.module]) {
      if (typeof entry === 'string')
        collectExportedJsEntries(entry, candidates)
    }
  }

  const entries = new Set<string>()
  for (const rel of candidates) {
    const resolved = p.resolve(dir, rel)
    if (!await Bun.file(resolved).exists())
      throw new Error(`Missing runtime entry: ${resolved}`)
    entries.add(resolved)
  }

  const defaultEntry = p.resolve(dir, 'dist', 'index.js')
  if (await Bun.file(defaultEntry).exists())
    entries.add(defaultEntry)

  const invalidModule = /SyntaxError|needs to refer to a top-level declared variable|is not declared in this file|does not provide an export named|Export named .* not found|Cannot find module ['"]\.\.?\//i

  for (const entry of entries) {
    const proc = Bun.spawnSync({
      // Handle the import rejection explicitly. An application's unhandled
      // rejection listener can otherwise log a broken module and still exit 0.
      cmd: [process.execPath, '-e', `
        try {
          await import(${JSON.stringify(entry)})
        }
        catch (error) {
          // Bun reports parser diagnostics as BuildMessage or an AggregateError.
          const errors = error instanceof AggregateError ? error.errors : [error]
          for (const diagnostic of errors) {
            if (diagnostic?.name === 'BuildMessage')
              console.error('SyntaxError:', diagnostic.message)
          }
          console.error(error)
          process.exit(1)
        }
      `],
      stdout: 'ignore',
      stderr: 'pipe',
      timeout: 30_000,
      env: { ...process.env, NODE_ENV: 'test' },
    })

    if (proc.exitCode === 0)
      continue

    if (proc.exitCode === null && proc.signalCode) {
      throw new Error(
        `Built package at ${entry} timed out during runtime import validation (${proc.signalCode}).\n`
        + 'Ensure top-level module evaluation finishes promptly without hanging handles.',
      )
    }

    const stderr = new TextDecoder().decode(proc.stderr ?? new Uint8Array())

    if (invalidModule.test(stderr)) {
      const diagnostic = stderr.split('\n').find(line => invalidModule.test(line)) ?? stderr.trim().split('\n')[0]
      throw new Error(
        `Built package at ${entry} cannot be imported: ${diagnostic}\n`
        + 'Fix the generated module at its source before publishing.',
      )
    }
  }
}

export interface BuildResultLike {
  errors?: unknown[]
  success?: boolean
  logs?: unknown[]
}

export async function outro(options: {
  dir: string
  startTime: number
  result: BuildResultLike
  pkgName?: string
}): Promise<void> {
  const endTime = Date.now()
  const timeTaken = endTime - options.startTime
  const pkgName = options.pkgName ?? `@stacksjs/${p.basename(options.dir)}`

  // Handle both esbuild and Bun.build result formats
  if (options.result.errors && options.result.errors.length > 0) {
    // esbuild format
    // eslint-disable-next-line no-console
    console.error('Build errors:', options.result.errors)
    throw new Error(`Build failed with errors: ${JSON.stringify(options.result.errors)}`)
  }
  else if (options.result.success !== undefined && !options.result.success) {
    // Bun.build format
    const firstLog = options.result.logs?.[0] || 'Unknown build error'
    const logMessage = typeof firstLog === 'object' && firstLog !== null && 'message' in firstLog
      ? String((firstLog as { message: unknown }).message)
      : String(firstLog)
    // eslint-disable-next-line no-console
    console.log(firstLog)
    throw new Error(`Build failed: ${logMessage}`)
  }

  // Bun also reads tsconfig paths when executing JavaScript. A linked dist
  // inside this checkout must not inherit our source aliases: that creates
  // a second database runtime beside the consumer's published dependency and
  // breaks transaction binding. Ship a standalone resolution boundary with
  // every build, while leaving source aliases available to source development.
  await Bun.write(p.resolve(options.dir, 'dist', 'tsconfig.json'), `${JSON.stringify({ compilerOptions: { paths: {} } }, null, 2)}\n`)

  await validateDeclarations(options.dir)
  await validateRuntimeExports(options.dir)

  // loop over all the files in the dist directory and log them and their size
  const files = await glob([p.resolve(options.dir, 'dist', '**/*')], { absolute: true })
  for (const file of files) {
    const stats = await stat(file)

    let sizeStr
    if (stats.size < 1024 * 1024) {
      const sizeInKb = stats.size / 1024
      sizeStr = `${sizeInKb.toFixed(2)}kb`
    }
    else {
      const sizeInMb = stats.size / 1024 / 1024
      sizeStr = `${sizeInMb.toFixed(2)}mb`
    }

    const relativeFilePath = p.relative(options.dir, file).replace('dist/', '')
    // eslint-disable-next-line no-console
    console.log(`${bold(dim(`[${sizeStr}]`))} ${dim('dist/')}${relativeFilePath}`)
  }

  // eslint-disable-next-line no-console
  console.log(`${bold(dim(`[${timeTaken}ms]`))} Built ${italic(bold(green(pkgName)))}`)
}

export async function intro(options: { dir: string, pkgName?: string, styled?: boolean }): Promise<{
  startTime: number
}> {
  const pkgName = options.pkgName ?? `@stacksjs/${p.basename(options.dir)}`

  if (options.styled === false) // eslint-disable-next-line no-console
    console.log(`Building ${pkgName}...`)
  else log.info(`Building ${italic(pkgName)}...`)

  return { startTime: Date.now() }
}


/**
 * Standard `external` list for framework package bundlers.
 *
 * Every package's `build.ts` should spread this into its `Bun.build({ external })`
 * so optional peers and other framework packages stay out of each individual
 * bundle. Without it, transitive imports through the queue or tunnel modules
 * surface as "Could not resolve: bun-queue" style build failures the moment a
 * project hasn't `bun add`-ed those peers.
 *
 * Pass extra package-specific entries as `extras` and they'll be merged in.
 *
 * Notably absent: `sharp`, template metadata compilers, and `@aws-sdk/*`. We don't ship
 * any of those — image work goes through the in-house `ts-images` (formerly
 * `imgx`), template metadata is parsed by our own STX-aware extractor, and
 * AWS interactions go through `ts-cloud` / our wrappers. If a build error
 * complains about one of those, the right fix is to remove the import, not
 * to add it back here.
 */
/**
 * Build a library package by transpiling each `src/**` file 1:1 to `dist/`,
 * preserving the module graph, then emitting `.d.ts` alongside.
 *
 * WHY NOT `Bun.build` (bundling): several barrel packages here re-export named
 * bindings from a source — `export { fromPromise } from 'ts-error-handling'`,
 * `export { ERROR_PAGE_CSS } from './error-page'`. Bun's bundler mangles these:
 *   - with `splitting: true` it wires cross-chunk symbols wrong, emitting an
 *     `export { x as ok }` where `x` is never imported/declared in the file
 *     (`SyntaxError: Exported binding 'X' needs to refer to a top-level
 *     declared variable`);
 *   - marking the source external instead drops the `from` clause entirely,
 *     producing an invalid bare `export { ok }`.
 * Affected: arrays, collections, datetime, error-handling, github, strings, ui.
 *
 * `Bun.Transpiler` sidesteps all of it: it strips types and leaves every
 * import/export statement verbatim, so `export * from './handler'` and
 * `export { ok } from 'ts-error-handling'` survive intact. Internal `./x`
 * imports resolve to the sibling `dist/x.js`; external packages resolve from
 * the consumer's node_modules at runtime. The `.d.ts` files still come from
 * the dtsx plugin via a throwaway `Bun.build` (its `.js` output is discarded).
 */
export async function transpilePackage(options: {
  dir: string
  pkgName?: string
  external?: string[]
}): Promise<void> {
  const { dts } = await import('@dtsx/bun')
  const srcDir = p.resolve(options.dir, 'src')
  const distDir = p.resolve(options.dir, 'dist')

  /*
   * Everything under `src/`, minus declarations and tests.
   *
   * A package that keeps its suites in `src/tests/` — several do — was
   * transpiling them straight into `dist/`, which has two costs. Every
   * consumer downloads test files they can never run, since the fixtures and
   * `bun:test` import are not shipped with them. And a stale
   * `dist/**\/*.test.js` is picked up by a bare `bun test` inside the package,
   * so a test that passes in `src/` is reported as failing from a copy of
   * itself built weeks earlier — which is exactly how `actions` came to have a
   * phantom failure nobody could reproduce by editing the file it named.
   */
  await rm(distDir, { recursive: true, force: true })

  const srcFiles = (await Array.fromAsync(new Bun.Glob('**/*.{ts,tsx}').scan({ cwd: srcDir })))
    .filter(f => !f.endsWith('.d.ts'))
    .filter(f => !f.endsWith('.test.ts') && !f.endsWith('.spec.ts') && !f.endsWith('.test.tsx') && !f.endsWith('.spec.tsx'))
    .filter(f => !f.split(/[\\/]/).some(part => part === 'tests' || part === '__tests__'))

  // 1. Emit .d.ts (the accompanying .js output is overwritten in step 2).
  const buildResult = await Bun.build({
    entrypoints: srcFiles.map(f => p.resolve(srcDir, f)),
    outdir: distDir,
    root: srcDir,
    target: 'bun',
    format: 'esm',
    splitting: false,
    external: options.external ?? frameworkExternal([], options.dir),
    plugins: [dts({ root: srcDir, outdir: distDir })],
  })
  if (!buildResult.success) {
    const details = buildResult.logs?.map(entry => entry.message).filter(Boolean).join('\n') || 'unknown build error'
    throw new Error(`[build] Bun.build failed for ${options.dir}:\n${details}`)
  }

  // 2. Clean 1:1 transpile of every src file — preserves re-exports verbatim.
  //
  // `minifyWhitespace` rather than a full minify: identifier mangling is
  // exactly what the bundler does to the re-exported bindings this helper
  // exists to protect. Whitespace-only minification leaves every import,
  // export, and exported name byte-identical while still shipping compact
  // output, so a published package carries no formatting it does not need.
  const tsTranspiler = new Bun.Transpiler({
    loader: 'ts',
    // Syntax-only output: keep literal require calls discoverable by a later
    // bundler, and preserve Bun's import.meta.main entrypoint semantics.
    // The Bun target binds require; the Node target rewrites the main guard.
    // Neither runtime adapter belongs in a 1:1 library transpilation.
    target: 'browser',
    minifyWhitespace: true,
    // Bun otherwise substitutes the builder's NODE_ENV, even for a library.
    // Env-file selection and other runtime branches belong to the consumer.
    define: { 'process.env.NODE_ENV': 'process.env.NODE_ENV' },
  })
  const tsxTranspiler = new Bun.Transpiler({
    loader: 'tsx',
    target: 'browser',
    minifyWhitespace: true,
    define: { 'process.env.NODE_ENV': 'process.env.NODE_ENV' },
  })
  for (const f of srcFiles) {
    const transpiler = f.endsWith('.tsx') ? tsxTranspiler : tsTranspiler
    let js = transpiler.transformSync(await Bun.file(p.resolve(srcDir, f)).text())
    // The transpiler leaves import specifiers verbatim, so an explicit
    // `./x.ts` extension survives into the .js output and fails to resolve
    // against the sibling `./x.js`. Rewrite ONLY actual module import/export/
    // dynamic-import/require specifiers to `.js` so non-import string literals
    // like `'./buddy.config.ts'` or `['./*.ts']` are never corrupted.
    js = rewriteRelativeTsSpecifiers(js)
    const out = p.resolve(distDir, f.replace(/\.tsx?$/, '.js'))
    await mkdir(p.dirname(out), { recursive: true })
    await Bun.write(out, js)
  }
}

/**
 * Rewrite relative `.ts`/`.tsx` module specifiers in ESM `import`/`export`,
 * side-effect `import '...'`, dynamic `import('...')`, and `require('...')`
 * positions to `.js`.
 *
 * Non-import string literals (such as `'./buddy.config.ts'`, `'./*.ts'`, or
 * `'../../scripts/rpx-daemon-bootstrap.ts'`) and `.d.ts`/`.d.tsx` declaration
 * paths are left untouched.
 */
export function rewriteRelativeTsSpecifiers(js: string): string {
  return js.replace(
    /(\bfrom\s*|(?<![.$\w])import\s*(?:\(\s*)?|(?<![.$\w])require\s*\(\s*)(['"])(\.\.?\/[^'"]+?)(?<!\.d)\.tsx?\2/g,
    '$1$2$3.js$2',
  )
}

export function frameworkExternal(extras: string[] = [], dir: string = process.cwd()): string[] {
  // A library resolves its declared dependencies from the CONSUMER's
  // node_modules — it must not bundle them in. Read the building package's own
  // deps and mark them external. Besides
  // keeping bundles small, this dodges a bun bundler bug that mangles a
  // re-exported named binding from a bundled dep into a non-top-level export
  // (`SyntaxError: Exported binding 'X' needs to refer to a top-level declared
  // variable`, e.g. `export { fromPromise } from 'ts-error-handling'`).
  let ownDeps: string[] = []
  try {
    // eslint-disable-next-line ts/no-require-imports
    const fs = require('node:fs') as typeof import('node:fs')
    const pkg = JSON.parse(fs.readFileSync(p.resolve(dir, 'package.json'), 'utf8'))
    ownDeps = [
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}),
      ...Object.keys(pkg.optionalDependencies ?? {}),
    ]
  }
  catch {}
  return [
    // Every other framework package — they're peer-resolved at runtime via
    // node_modules. Leaving them external keeps bundles small and lets the
    // user's installed version win over the bundling package's snapshot.
    '@stacksjs/*',
    // The building package's own declared deps (see above).
    ...ownDeps,
    // …and their subpaths. `external: ['foo']` does not cover `foo/bar`, so a
    // package that imports a subpath of its OWN declared dependency still gets
    // bundled — and fails the build outright when that subpath cannot be
    // resolved from the builder's node_modules.
    //
    // `@stacksjs/mobile` imports `craft-native/mobile` and declares
    // `craft-native` as a dependency, so it looked externalised and was not.
    // The build failed on every release from v0.70.372 onward, which is why
    // npm sat two versions behind the repo. The `localtunnels` / `localtunnels/*`
    // pair below is the same problem, solved one package at a time; deriving
    // the globs from the deps themselves means the next one is already handled.
    ...ownDeps.map(dep => `${dep}/*`),
    // Optional peers that aren't pulled into every project. Marking them
    // external makes the static-import-failure noise go away during build,
    // and the missing-module surfaces only when the dependent action runs.
    'bun-queue',
    'ioredis',
    'localtunnels',
    'localtunnels/*',
    '@craft-native/ts',
    'ts-md',
    // Search drivers (only one is active at a time)
    'meilisearch',
    'algoliasearch',
    '@opensearch-project/opensearch',
    // Project-local resources occasionally imported by generators.
    '*.yaml',
    '*.yml',
    ...extras,
  ]
}
