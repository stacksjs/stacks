import type { LibraryConfig } from '@stacksjs/types/library'
import type { LibraryHostedBuildReport, LibraryHostedInput } from './hosted'
import type { LibraryManifest } from './manifest'
import type { ResolvedLibraryPackage } from './packages'
import { existsSync } from 'node:fs'
import { cp, lstat, mkdir, rm } from 'node:fs/promises'
import { dirname, relative, resolve } from 'node:path'
import { transpilePackage, validateDeclarations, validateRuntimeExports } from '@stacksjs/build'
import { log } from '@stacksjs/logging'
import { projectPath } from '@stacksjs/path'
import { buildComponentLibrary } from '@stacksjs/stx'
import { functionEntryData } from './entries'
import { ambientGlobalsUsed, stxAmbientGlobals } from './globals'
import { assertHostedSourcePath, buildHostedOutput, materializeHostedInput, prepareHostedInputs, validateHostedBrowser } from './hosted'
import { generatedReadme, libraryManifest, serializeManifest } from './manifest'
import { configuredLibrary, LibraryConfigError, resolveLibraryPackages } from './packages'

export interface LibraryBuildReport {
  name: string
  kind: string
  dir: string
  sources: number
  hosted?: LibraryHostedBuildReport
}

export interface LibraryPackageBuildOptions {
  /** Restrict the run to these kinds. Omitted means every configured package. */
  kinds?: Array<ResolvedLibraryPackage['kind']>
  config?: LibraryConfig
  /**
   * Compile to `dist/`. When false, sources are staged and manifests written
   * but nothing is built — what `buddy generate:entries` needs, and what makes
   * a release validate its library config before it tags anything.
   */
  compile?: boolean
  /**
   * Treat "no packages configured" as nothing to do rather than an error. True
   * for the release path (most apps ship no library); false for an explicit
   * `buddy build:functions`, where silence is the bug being fixed.
   */
  allowEmpty?: boolean
}

/**
 * Stage, generate and build every configured library package of the given
 * kinds. Returns one report per package so callers can say what they built
 * instead of exiting 0 in silence.
 */
export async function buildLibraryPackages(options: LibraryPackageBuildOptions = {}): Promise<LibraryBuildReport[]> {
  const config = options.config ?? await configuredLibrary()
  const kinds = options.kinds
  const compile = options.compile ?? true
  const all = await resolveLibraryPackages(config, { onUnmatched: options.allowEmpty ? 'skip' : 'error' })
  const packages = kinds ? all.filter(pkg => kinds.includes(pkg.kind)) : all

  if (!packages.length) {
    if (options.allowEmpty) {
      log.info('No library packages are configured. Nothing to build.')
      return []
    }

    throw new LibraryConfigError(
      kinds
        ? `No ${kinds.join('/')} packages are configured. Add one to \`packages\` in config/library.ts.`
        : 'No library packages are configured. Add one to `packages` in config/library.ts.',
    )
  }

  const hostedInputs = await prepareHostedInputs(packages)
  const version = await projectVersion()
  const reports: LibraryBuildReport[] = []

  for (const pkg of packages) {
    const verb = compile ? 'Building' : 'Generating'
    log.info(`${verb} ${pkg.name} (${pkg.kind}, ${pkg.sources.length} source${pkg.sources.length === 1 ? '' : 's'})...`)

    if (compile)
      await rm(resolve(pkg.dir, 'dist'), { recursive: true, force: true })

    await mkdir(pkg.dir, { recursive: true })

    if (compile)
      runPrebuild(pkg)

    // Generators may create or replace both loader dependencies and literal CSS.
    // Revalidate every destination after the hook, before compiling or writing.
    if (compile) await prepareHostedInputs(packages)
    const prepared = hostedInputs.get(pkg.name)
    const input = compile && prepared ? await materializeHostedInput(prepared) : undefined

    let componentStyles: string[] = []
    if (pkg.kind === 'functions')
      await buildFunctionPackage(pkg, config, version, compile)
    else
      componentStyles = await buildComponentPackage(pkg, config, version, compile, input)

    const assets = compile ? await copyAssets(pkg) : []
    // Asset exports are part of the runtime surface, including copied JS files.
    if (compile)
      await validateRuntimeExports(pkg.dir)

    const hosted = compile && input ? await buildHostedOutput(input, pkg.version ?? version, componentStyles, assets) : undefined
    reports.push({ name: pkg.name, kind: pkg.kind, dir: pkg.dir, sources: pkg.sources.length, ...(hosted ? { hosted } : {}) })

    if (compile)
      log.success(`Built ${pkg.name} → ${relative(projectPath(), pkg.dir)}/dist`)
  }

  return reports
}

/** Stage sources and write manifests without compiling. */
export async function generateLibraryPackages(options: Omit<LibraryPackageBuildOptions, 'compile'> = {}): Promise<LibraryBuildReport[]> {
  return buildLibraryPackages({ ...options, compile: false })
}

/**
 * Copy the claimed sources into the package, generate its barrel, then run the
 * same transpile every other framework package uses.
 *
 * The copy is what makes the package self-contained. Importing the sources in
 * place would emit `../../../../resources/functions/counter.js` into `dist`,
 * an import that escapes the published tarball and resolves to nothing on a
 * consumer's disk — the exact shape of failure that took three releases to
 * spot the last time it shipped.
 */
async function buildFunctionPackage(pkg: ResolvedLibraryPackage, config: LibraryConfig | undefined, version: string, compile: boolean): Promise<void> {
  await assertPublishable(pkg)

  const srcDir = resolve(pkg.dir, 'src')
  await rm(srcDir, { recursive: true, force: true })

  const staged: string[] = []

  for (const source of pkg.sources) {
    const destination = resolve(srcDir, relative(pkg.sourceDir, source))
    await mkdir(dirname(destination), { recursive: true })
    await Bun.write(destination, await Bun.file(source).text())
    staged.push(destination)
  }

  const entry = resolve(srcDir, 'index.ts')

  // A source literally named `index.ts` would be overwritten by the barrel.
  if (staged.includes(entry)) {
    throw new LibraryConfigError(
      `Package "${pkg.name}" claims resources/functions/index.ts, which collides with the generated barrel. Rename it or exclude it.`,
    )
  }

  await Bun.write(entry, functionEntryData(pkg, staged))
  await writeManifest(pkg, config, version)

  if (!compile)
    return

  await transpilePackage({
    dir: pkg.dir,
    pkgName: pkg.name,
    external: ['@stacksjs/*', 'bun', ...Object.keys(pkg.dependencies), ...Object.keys(pkg.peerDependencies)],
  })

  await validateDeclarations(pkg.dir)
}

/**
 * Compile the claimed `.stx` files into a custom-element library.
 *
 * No barrel is generated: `buildComponentLibrary` emits its own index, and
 * each component registers its tag on import, so the `web-components` flavor
 * is the same build published through `bundle.js` instead of `index.js`.
 */
async function buildComponentPackage(pkg: ResolvedLibraryPackage, config: LibraryConfig | undefined, version: string, compile: boolean, hosted?: LibraryHostedInput): Promise<string[]> {
  if (!compile) {
    await writeManifest(pkg, config, version)
    return []
  }

  const result = await buildComponentLibrary({
    inputDir: pkg.sourceDir,
    outputDir: resolve(pkg.dir, 'dist'),
    prefix: pkg.prefix,
    components: pkg.sources.map((source) => {
      const file = relative(pkg.sourceDir, source)
      const stem = file.replace(/\.stx$/, '').split('/').at(-1) as string

      return pkg.names[stem] ? { file, name: pkg.names[stem] } : { file }
    }),
    progressive: true,
    manifest: true,
    declarations: true,
    css: true,
    bundle: true,
    minify: true,
    sourcemap: pkg.sourcemap ? 'external' : false,
  })

  if (hosted) {
    if (result.components.some(component => typeof component.styles !== 'string'))
      throw new LibraryConfigError(`Package "${pkg.name}": the installed stx compiler does not expose component style metadata. Upgrade the STX package cohort together.`)

    await validateHostedBrowser(hosted)
  }

  log.debug(`${pkg.name}: compiled ${result.components.length} components (${result.totalBytes} bytes)`)

  await writeManifest(pkg, config, version)
  await validateDeclarations(pkg.dir)
  return result.components.map(component => component.styles).filter(Boolean)
}

/**
 * Run the package's `prebuild` command in the project root. A failure stops
 * the build: publishing the previous output of a step that just failed is
 * how a stale package ships.
 */
function runPrebuild(pkg: ResolvedLibraryPackage): void {
  if (!pkg.prebuild)
    return

  log.info(`${pkg.name}: ${pkg.prebuild}`)
  const prebuildCmd = process.platform === 'win32'
    ? ['cmd', '/c', pkg.prebuild]
    : ['sh', '-c', pkg.prebuild]
  const proc = Bun.spawnSync({ cmd: prebuildCmd, cwd: projectPath(), stdout: 'inherit', stderr: 'inherit' })

  if (proc.exitCode !== 0)
    throw new LibraryConfigError(`Package "${pkg.name}": prebuild \`${pkg.prebuild}\` exited with code ${proc.exitCode}.`)
}

/**
 * Copy the package's `assets` into `dist/`. The transpile only emits what it
 * compiles from TypeScript, so without this a package's JSON and scripts were
 * silently missing from the tarball.
 */
async function copyAssets(pkg: ResolvedLibraryPackage): Promise<Array<{ path: string, packagePath: string }>> {
  const outputs: Array<{ path: string, packagePath: string }> = []
  const distRoot = resolve(pkg.dir, 'dist')

  for (const asset of pkg.assets) {
    const source = projectPath(asset.source)
    const destination = resolve(distRoot, asset.dest)
    const relDest = relative(distRoot, destination)
    if (!relDest || relDest === '..' || relDest.startsWith('../') || relDest.startsWith('..\\') || destination === distRoot) {
      throw new LibraryConfigError(`Package "${pkg.name}": asset destination "${asset.dest}" escapes dist/.`)
    }

    if (!existsSync(source)) {
      throw new LibraryConfigError(
        `Package "${pkg.name}" ships "${asset.source}" as ${asset.dest}, but it does not exist.`
        + (pkg.prebuild ? ` The prebuild command did not produce it.` : ' Build it first, or set `prebuild` to the command that does.'),
      )
    }

    if (existsSync(destination))
      throw new LibraryConfigError(`Package "${pkg.name}": asset ${asset.dest} collides with a file the build wrote to dist/${asset.dest}.`)

    await mkdir(dirname(destination), { recursive: true })
    // Capture the native copy operation's actual output mapping, including
    // nested files. Hosted delivery consumes it instead of walking all dist/.
    await cp(source, destination, { recursive: true, filter: async (from, to) => {
      if (pkg.hosted) assertHostedSourcePath(pkg, from)
      const stat = await lstat(from)
      if (pkg.hosted && stat.isSymbolicLink())
        throw new LibraryConfigError(`Package "${pkg.name}": hosted assets cannot contain symbolic links: ${from}`)
      if (stat.isFile()) outputs.push({ path: to, packagePath: `dist/${relative(resolve(pkg.dir, 'dist'), to).replaceAll('\\', '/')}` })
      return true
    } })
  }

  return outputs.sort((a, b) => a.packagePath.localeCompare(b.packagePath))
}

/**
 * Refuse to publish sources that only work inside an stx page.
 *
 * `state`, `useDark` and friends need explicit imports in module sources.
 * Without them a bundled helper compiles fine and throws
 * `ReferenceError: state is not defined` in the consumer's app. Catching it
 * here costs a config line; catching it after publishing costs a version.
 */
async function assertPublishable(pkg: ResolvedLibraryPackage): Promise<void> {
  if (pkg.runtime === 'stx')
    return

  const globals = await stxAmbientGlobals()

  if (!globals.size)
    return

  const offenders: string[] = []

  for (const source of pkg.sources) {
    const used = ambientGlobalsUsed(await Bun.file(source).text(), globals)

    if (used.length)
      offenders.push(`  ${relative(projectPath(), source)} → ${used.join(', ')}`)
  }

  if (!offenders.length)
    return

  throw new LibraryConfigError(
    `Package "${pkg.name}" uses stx's ambient globals, which no module exports:\n${offenders.join('\n')}\n\n`
    + 'A consumer importing the published package would hit a ReferenceError. Either import those names explicitly '
    + `in the source, or set \`runtime: 'stx'\` on the package in config/library.ts to declare that it is only ever `
    + 'consumed from inside an stx app.',
  )
}

async function writeManifest(pkg: ResolvedLibraryPackage, config: LibraryConfig | undefined, version: string): Promise<void> {
  const manifest = libraryManifest(
    pkg,
    config,
    version,
    pkg.sources.map(source => relative(projectPath(), source)),
    pkg.kind === 'functions' || !existsSync(resolve(pkg.dir, 'dist')) ? [] : await Array.fromAsync(new Bun.Glob('**/*').scan({ cwd: resolve(pkg.dir, 'dist'), onlyFiles: true })),
  )

  await Bun.write(resolve(pkg.dir, 'package.json'), serializeManifest(withRuntime(manifest, pkg)))
  await Bun.write(resolve(pkg.dir, 'README.md'), await readme(pkg, config))
}

async function readme(pkg: ResolvedLibraryPackage, config: LibraryConfig | undefined): Promise<string> {
  if (!pkg.readme)
    return generatedReadme(pkg, config)

  const file = Bun.file(projectPath(pkg.readme))

  if (!await file.exists())
    throw new LibraryConfigError(`Package "${pkg.name}" names readme "${pkg.readme}", which does not exist.`)

  return file.text()
}

function withRuntime(manifest: LibraryManifest, pkg: ResolvedLibraryPackage): LibraryManifest {
  if (pkg.runtime !== 'stx')
    return manifest

  return {
    ...manifest,
    stacks: { ...manifest.stacks, runtime: 'stx' },
  }
}

/**
 * Library packages follow the project version by default, so a release tags
 * one version and every package it publishes carries it.
 */
export async function projectVersion(): Promise<string> {
  const manifest = await Bun.file(projectPath('package.json')).json() as { version?: string }

  return manifest.version ?? '0.0.0'
}
