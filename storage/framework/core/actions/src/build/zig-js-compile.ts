import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import process from 'node:process'

const ZIG_JS_BUILTIN_FILTER = /^(?:node:|bun:|fs$|fs\/promises$|path$|os$|process$|crypto$|child_process$|events$|url$|util$|stream\/consumers$|zlib$)/

export interface ZigJsCompileOptions {
  /** Entrypoint TypeScript/JavaScript file (e.g. `app/Desktop/launcher.ts`). */
  entry: string
  /** Output standalone native executable path. */
  outfile: string
  /**
   * Optional sibling JS bundle path (e.g. `resources/launcher.bundle.js` inside
   * a macOS `.app` bundle). When set, copies the untouched Mach-O
   * `zig-js-runtime` to `outfile` and writes the bundle to `bundleOutfile` so
   * Apple `codesign --options runtime` and notarization seal both cleanly.
   */
  bundleOutfile?: string
  /** Path to `zig-js-runtime` binary (defaults to `ZIG_JS_RUNTIME` env var or `Bun.which('zig-js-runtime')`). */
  runtimePath?: string
  /** Working directory for resolution. */
  cwd?: string
  /** Minify bundled JavaScript (default `true`). */
  minify?: boolean
}

export function resolveZigJsRuntime(explicit?: string): string | null {
  const candidates = [
    explicit,
    process.env.ZIG_JS_RUNTIME,
    Bun.which('zig-js-runtime'),
    process.env.HOME ? join(process.env.HOME, 'Code/Libraries/zig-js/zig-out/bin/zig-js-runtime') : undefined,
  ].filter((c): c is string => Boolean(c && c.trim()))
  for (const candidate of candidates) {
    if (existsSync(candidate))
      return candidate
  }
  return null
}

/**
 * Bundle a Stacks desktop/CLI entrypoint and compile it into a compact (~5 MB)
 * standalone native executable powered by slim `zig-js-runtime` instead of the
 * ~86 MB `bun build --compile` executable.
 */
export async function compileWithZigJsRuntime(options: ZigJsCompileOptions): Promise<{
  bundleBytes: number
  executableBytes: number
  runtimePath: string
}> {
  const runtimePath = resolveZigJsRuntime(options.runtimePath)
  if (!runtimePath) {
    throw new Error(
      'DESKTOP_RUNTIME=zig-js requested, but `zig-js-runtime` was not found. '
      + 'Build it with `zig build runtime -Doptimize=ReleaseSmall -Dslim=true` in zig-js and set ZIG_JS_RUNTIME.',
    )
  }

  const entry = resolve(options.cwd ?? process.cwd(), options.entry)
  const outfile = resolve(options.cwd ?? process.cwd(), options.outfile)
  const result = await Bun.build({
    entrypoints: [entry],
    target: 'browser',
    format: 'esm',
    minify: options.minify ?? true,
    define: {
      'import.meta.url': JSON.stringify(`file:///${outfile.replace(/^\/+/, '')}`),
      'import.meta.dir': JSON.stringify(dirname(outfile)),
    },
    plugins: [{
      name: 'zigjs-runtime-builtins',
      setup(build) {
        build.onResolve({ filter: ZIG_JS_BUILTIN_FILTER }, args => ({
          path: args.path,
          namespace: 'zigjs-builtin',
        }))
        build.onLoad({ filter: /.*/, namespace: 'zigjs-builtin' }, args => ({
          contents: `module.exports = globalThis.__zigjs_require(${JSON.stringify(args.path)});`,
          loader: 'js',
        }))
      },
    }],
  })

  if (!result.success) {
    throw new Error(`Bundling ${entry} for zig-js-runtime failed`, { cause: result.logs })
  }

  // One entrypoint, no splitting: a successful build yields exactly one
  // artifact. Fail loudly rather than compile an empty bundle if it does not.
  const bundle = result.outputs[0]
  if (!bundle)
    throw new Error(`Bundling ${entry} for zig-js-runtime produced no output`)

  const rawCode = await bundle.text()
  const wrapped = `(async () => {\n${rawCode}\n})().catch(e => { console.error(e && e.stack || String(e)); process.exit(1); });\n`

  if (options.bundleOutfile) {
    const bundleOut = resolve(options.cwd ?? process.cwd(), options.bundleOutfile)
    mkdirSync(dirname(bundleOut), { recursive: true })
    writeFileSync(bundleOut, wrapped)
    mkdirSync(dirname(outfile), { recursive: true })
    copyFileSync(runtimePath, outfile)
    const stat = Bun.file(outfile).size
    return { bundleBytes: Buffer.byteLength(wrapped), executableBytes: stat, runtimePath }
  }

  const workDir = mkdtempSync(join(tmpdir(), 'stacks-zigjs-'))
  try {
    const bundleFile = join(workDir, 'bundle.js')
    writeFileSync(bundleFile, wrapped)
    mkdirSync(dirname(outfile), { recursive: true })
    const proc = Bun.spawnSync([runtimePath, 'compile', bundleFile, '-o', outfile], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (proc.exitCode !== 0) {
      const detail = `${proc.stderr.toString()}${proc.stdout.toString()}`.trim()
      throw new Error(`zig-js-runtime compile failed (exit ${proc.exitCode}): ${detail}`)
    }
    const stat = Bun.file(outfile).size
    return { bundleBytes: wrapped.length, executableBytes: stat, runtimePath }
  }
  finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}
