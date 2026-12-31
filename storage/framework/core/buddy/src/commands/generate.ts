import type { ImageTarget } from '@stacksjs/image'
import type { CLI, GeneratorOptions } from '@stacksjs/types'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import process from 'node:process'
import { confirmOrNull, intro, log, onUnknownSubcommand, outro } from '@stacksjs/cli'
import { frameworkPath, projectPath } from '@stacksjs/path'
import { ExitCode } from '@stacksjs/types'
import { reportFailure, resultFailed } from '../result'
import { optimizePantryDeps } from './setup'

/**
 * Generate types, then refresh the database schema augmentation.
 *
 * Shared because two commands spell this: `generate:types` and `types:generate`.
 * They used to be two implementations - the second called only `generateTypes`
 * and stopped - and `generate:types` also claimed `types:generate` as an alias,
 * so which behaviour you got depended on which registration the CLI resolved
 * first. It resolved the lesser one, which meant `project-setup` and anyone
 * typing `types:generate` regenerated types and left `database/types.d.ts`
 * stale.
 */
export async function runTypeGeneration(options: GeneratorOptions & { watch?: boolean }): Promise<void> {
  const { generateTypes, watchTypes } = await import('@stacksjs/actions')
  await generateTypes(options)

  // Refresh database/types.d.ts so userland's `db.selectFrom(...)` keeps
  // getting table-name autocomplete (stacksjs/stacks#1923). Failure is
  // non-fatal - the main type-gen succeeded, and the augmentation file is
  // purely additive (its absence falls back to the `(string & {})` branch in
  // `DatabaseSchema`).
  try {
    const { buildDatabaseSchema } = await import('@stacksjs/orm')
    await buildDatabaseSchema()
  }
  catch (err) {
    log.warn(`[generate:db-types] skipped: ${(err as Error).message}`)
  }

  if (options.watch)
    await watchTypes(options)
}

export function generate(buddy: CLI): void {
  const descriptions = {
    command: 'Generate types, OpenAPI specs, migrations, IDE helpers, and project assets',
    types: 'Generate your TypeScript types',
    entries: 'Generate your function & Component Library Entry Points',
    webTypes: 'Generate web-types.json for IDEs',
    customData: 'Generate VS Code custom data (custom-elements.json) for IDEs',
    ideHelpers: 'Generate IDE helpers',
    componentMeta: 'Generate component meta information',
    coreSymlink: 'Generate symlink of the core framework to the project root',
    pantry: 'Regenerate deps.yaml from config/deps.ts (then run `pantry install`)',
    openApi: 'Generate the OpenAPI specification',
    images: 'Generate every image declared in config/images.ts',
    og: 'Generate the social cards used by link previews',
    appStore: 'Generate the App Store screenshot set',
    appIcons: 'Generate the app icon and favicon sets',
    select: 'What are you trying to generate?',
    project: 'Target a specific project',
    verbose: 'Enable verbose output',
  }

  buddy
    .command('generate', descriptions.command)
    .option('-t, --types', descriptions.types)
    .option('-e, --entries', descriptions.entries)
    .option('-w, --web-types', descriptions.webTypes)
    .option('-d, --custom-data', descriptions.customData)
    .option('-i, --ide-helpers', descriptions.ideHelpers)
    .option('-c, --component-meta', descriptions.componentMeta)
    .option('-r, --pantry', descriptions.pantry)
    .option('-o, --openapi', descriptions.openApi)
    .option('--images', descriptions.images)
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--core-symlink', descriptions.coreSymlink)
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: GeneratorOptions) => {
      log.debug('Running `buddy generate` ...', options)

      // TODO: uncomment this
      // if (hasNoOptions(options)) {
      //   let answers = await prompt.require()
      //     .multiselect(descriptions.select, {
      //       options: [
      //         { label: '1.) TypeScript Types', value: 'types' },
      //         { label: '2.) Library Entry Points', value: 'entries' },
      //         { label: '3.) Web Types', value: 'web-types' },
      //         { label: '4.) VS Code Custom Data', value: 'custom-data' },
      //         { label: '5.) IDE Helpers', value: 'ide-helpers' },
      //         { label: '6.) Component Meta', value: 'component-meta' },
      //       ],
      //     })
      //
      //   if (isString(answers))
      //     answers = [answers]
      //
      //   // creates an object out of array and sets answers to true
      //   options = (answers as Array<any>).reduce((a: any, v: any) => ({ ...a, [v]: true }), {})
      // }

      // `--pantry` is not one of the artifact generators `startGenerationProcess`
      // dispatches; without this it fell through to "generate everything" and
      // deps.yaml was never written.
      if (options.pantry)
        process.exit(await regeneratePantryDeps())

      const { invoke: startGenerationProcess } = await import('@stacksjs/actions')
      await startGenerationProcess(options)

      process.exit(ExitCode.Success)
    })

  buddy
    .command('generate:types', descriptions.types)
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('-w, --watch', 'Re-run on changes to models/ and config/', { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: GeneratorOptions & { watch?: boolean }) => {
      log.debug('Running `buddy generate:types` ...', options)
      await runTypeGeneration(options)
    })

  // `./buddy generate:db-types` — scoped subcommand so users (and CI)
  // can refresh the schema augmentation independently of the broader
  // type-gen pipeline (stacksjs/stacks#1923).
  buddy
    .command('generate:db-types', 'Refresh database/types.d.ts for db.selectFrom autocomplete')
    .option('--dry-run', 'Print the would-be file content without writing', { default: false })
    .option('--framework', 'Write the framework\'s own FrameworkSchema instead of the app\'s DatabaseSchema', { default: false })
    .option('--dialect <dialect>', 'Raw column dialect: sqlite, mysql, or postgres')
    .action(async (options: { dryRun?: boolean, framework?: boolean, dialect?: 'sqlite' | 'mysql' | 'postgres' }) => {
      if (options.dialect && !['sqlite', 'mysql', 'postgres'].includes(options.dialect))
        throw new Error('Database types require dialect sqlite, mysql, or postgres')

      const { buildDatabaseSchema } = await import('@stacksjs/orm')

      /*
       * `--framework` existed in `framework-schema.ts`'s "AUTO-GENERATED by"
       * header but nowhere in the CLI, so the one command documented as the way
       * to refresh that file rejected the flag and the file could not be
       * regenerated at all. It had drifted 20 tables behind the migration
       * corpus (stacksjs/stacks#2409).
       */
      const result = await buildDatabaseSchema(options.framework
        ? {
            dryRun: options.dryRun,
            target: 'framework',
            dialect: options.dialect,
            outFile: frameworkPath('core/database/src/framework-schema.ts'),
            // The corpus lives beside the APP's schema, not beside this out
            // file - `core/database/src/migrations` does not exist.
            migrationsDir: projectPath('database/migrations'),
          }
        : { dryRun: options.dryRun, dialect: options.dialect })

      if (options.dryRun) console.log(result.content)
      for (const e of result.errors)
        log.warn(`[generate:db-types] ${e.file}: ${e.error}`)
      log.info(`[generate:db-types] resolved ${result.tables.length} table(s)`)
    })

  // `./buddy generate:vschema` — derive a Vitess keyspace VSchema from the
  // models. Emitted rather than hand-written because the interesting part
  // (which tables co-locate on a shard) is a fact about the relationship
  // graph the models already declare, and getting it wrong is invisible:
  // the cluster still answers, it just scatters every join.
  buddy
    .command('generate:vschema', 'Derive a Vitess VSchema from your models (writes database/vschema.json)')
    .option('--dry-run', 'Print the VSchema without writing it', { default: false })
    .option('--out [path]', 'Where to write the VSchema', { default: 'database/vschema.json' })
    .action(async (options: { dryRun?: boolean, out?: string }) => {
      const { generateVSchema } = await import('@stacksjs/actions')
      const result = await generateVSchema({ dryRun: options.dryRun, out: options.out })

      if (!result.ok) {
        console.error(`\n❌ ${result.error}\n`)
        process.exit(ExitCode.FatalError)
      }

      // The report, not just the file: a generated topology the user cannot
      // see is one they cannot challenge, and the co-location choices are
      // exactly what they should be reviewing.
      console.log(result.report)

      if (options.dryRun)
        console.log(JSON.stringify(result.vschema, null, 2))
      else
        log.success(`Wrote ${result.path} (${result.tableCount} tables)`)
    })

  // `./buddy generate:erd` - an entity-relationship diagram from the models
  // (stacksjs/stacks#439). Mermaid rather than an image: the docs render it
  // natively, it diffs as text, and it needs no toolchain. A generated PNG
  // would be a binary blob nobody can review in a pull request.
  buddy
    .command('generate:erd-diagram', 'Derive an entity-relationship diagram from your models (writes docs/erd.md)')
    .alias('generate:erd')
    .option('--dry-run', 'Print the diagram without writing it', { default: false })
    .option('--out [path]', 'Where to write the diagram; a .md target gets a fenced mermaid block', { default: 'docs/erd.md' })
    // clapp maps `--no-columns` to `columns`, so the default is TRUE: columns
    // are shown unless the flag is passed. Defaulting it to false suppressed
    // them always, which is the trap this comment exists to stop.
    .option('--no-columns', 'Relationships only, without the column lists', { default: true })
    .option('--only [tables]', 'Comma-separated tables or model names to include', { default: '' })
    .action(async (options: { dryRun?: boolean, out?: string, columns?: boolean, only?: string }) => {
      const { generateErd } = await import('@stacksjs/actions')
      const only = (options.only ?? '').split(',').map(entry => entry.trim()).filter(Boolean)

      const result = await generateErd({
        dryRun: options.dryRun,
        out: options.out,
        // clapp turns `--no-columns` into `columns: false`.
        noColumns: options.columns === false,
        only,
      })

      if (!result.ok) {
        console.error(`\n❌ ${result.error}\n`)
        process.exit(ExitCode.FatalError)
      }

      if (options.dryRun) {
        console.log(result.diagram)
        return
      }

      log.success(`Wrote ${result.path} (${result.modelCount} models)`)
      if (result.skipped.length > 0)
        log.warn(`${result.skipped.length} model(s) could not be read and are missing from the diagram`)
    })

  buddy
    .command('generate:entries', descriptions.entries)
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: GeneratorOptions) => {
      log.debug('Running `buddy generate:entries` ...', options)
      const { generateLibEntries } = await import('@stacksjs/actions')
      await generateLibEntries(options)
    })

  buddy
    .command('generate:web-types', descriptions.webTypes)
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: GeneratorOptions) => {
      log.debug('Running `buddy generate:web-types` ...', options)
      const { generateWebTypes } = await import('@stacksjs/actions')
      await generateWebTypes()
    })

  buddy
    .command('generate:vscode-custom-data', descriptions.customData)
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: GeneratorOptions) => {
      log.debug('Running `buddy generate:vscode-custom-data` ...', options)
      // `generateVsCodeCustomData` takes no arguments; the options passed here
      // were silently dropped.
      const { generateVsCodeCustomData } = await import('@stacksjs/actions')
      await generateVsCodeCustomData()
    })

  buddy
    .command('generate:ide-helpers', descriptions.ideHelpers)
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: GeneratorOptions) => {
      log.debug('Running `buddy generate:ide-helpers` ...', options)
      const { generateIdeHelpers } = await import('@stacksjs/actions')
      await generateIdeHelpers()
    })

  buddy
    .command('generate:component-meta', descriptions.componentMeta)
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: GeneratorOptions) => {
      log.debug('Running `buddy generate:component-meta` ...', options)
      const { generateComponentMeta } = await import('@stacksjs/actions')
      await generateComponentMeta()
    })

  buddy
    .command('generate:pantry-config', descriptions.pantry)
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: GeneratorOptions) => {
      log.debug('Running `buddy generate:pantry-config` ...', options)
      process.exit(await regeneratePantryDeps())
    })

  buddy
    .command('generate:openapi-spec', descriptions.openApi)
    .alias('generate:openapi')
    .option('--check', 'Fail when the committed document, types or client differ from a fresh generation, or the document has lint problems; write nothing', { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy generate:openapi-spec')
    .example('buddy generate:openapi-spec --check')
    .action(async (options: GeneratorOptions & { check?: boolean }) => {
      log.debug('Running `buddy generate:openapi-spec` ...', options)

      if (options.check) {
        const { checkOpenApi } = await import('@stacksjs/api')
        const { stale, problems } = await checkOpenApi()
        for (const file of stale)
          console.error(`storage/framework/${file} is stale`)
        for (const problem of problems)
          console.error(problem)
        if (stale.length)
          console.error('Run `buddy generate:openapi-spec` and commit the result.')
        if (stale.length || problems.length)
          process.exit(1)
        console.log('The OpenAPI document, types and client are current')
        process.exit(0)
      }

      const perf = await intro('buddy generate:openapi-spec')

      const { generateOpenApiSpec } = await import('@stacksjs/actions')
      await generateOpenApiSpec()

      await outro('Generated OpenAPI specification', {
        startTime: perf,
        useSeconds: true,
      })
    })

  buddy
    .command('generate:migrations', 'Generate database migrations from model definitions')
    .option('--dialect <dialect>', 'Generate into this dialect\'s corpus instead of the connected one (sqlite, mysql, singlestore, vitess, postgres), or `all` for the connected dialect and every other one that keeps a corpus. No database of that dialect is needed')
    .action(async (options: GeneratorOptions & { dialect?: string }) => {
      log.debug('Running `buddy generate:migrations` ...', options)
      const { dialectsBehindModels, generateMigrations, siblingMigrationDialects } = await import('@stacksjs/database')

      // `all`: the connected dialect, then each sibling corpus. Otherwise the
      // named one, or the connected one when none is named.
      const targets: Array<string | undefined> = options.dialect === 'all'
        ? [undefined, ...await siblingMigrationDialects()]
        : [options.dialect]

      for (const dialect of targets) {
        const result = await generateMigrations(dialect ? { dialect: dialect as never } : {})

        // The message, not a summary of it, and written synchronously. A
        // generator refuses for reasons the author can act on - a dialect
        // mismatch, a model that would drop a framework table's columns - and
        // each one names the fix. Logging `'generateMigrations failed'` with
        // the error as a second argument threw all of that away; logging it
        // properly then losing it to the exit before the logger flushed threw
        // it away again.
        if (resultFailed(result))
          reportFailure(result, 'generateMigrations failed')
      }

      // An ordinary run moves only the connected dialect. Say which other
      // corpora it left behind, rather than letting production find out
      // (stacksjs/stacks#2949).
      if (!options.dialect) {
        for (const dialect of await dialectsBehindModels())
          log.warn(`The ${dialect} migrations are behind these models. Run \`./buddy generate:migrations --dialect ${dialect}\` (or \`--dialect all\`) and commit the result.`)
      }
    })

  // The name registries under storage/framework/auto-imports (actions,
  // listeners, policies, middleware, jobs, models). Regenerated at dev boot and
  // by generate:types, but a stale committed copy needed a command anyone could
  // find from --help (stacksjs/stacks#2947).
  buddy
    .command('generate:auto-imports', 'Regenerate the auto-import barrels and name registries in storage/framework/auto-imports')
    .action(async (options: GeneratorOptions) => {
      log.debug('Running `buddy generate:auto-imports` ...', options)
      const perf = await intro('buddy generate:auto-imports')
      const { generateAutoImportFiles } = await import('@stacksjs/server')
      await generateAutoImportFiles()
      await outro('Regenerated storage/framework/auto-imports', { startTime: perf, useSeconds: true })
    })

  buddy
    .command('generate:project', 'Refresh the generated files enabled in config/buddy.json')
    .option('--tasks <tasks>', 'Comma-separated generators to run: imports,migrations,types', { default: 'imports,migrations,types' })
    .action(async (options: { tasks: string }) => {
      const { generateProject } = await import('../project-generation')

      try {
        await generateProject(projectPath(), options.tasks)
      }
      catch (error) {
        reportFailure({ error })
      }
    })

  buddy
    .command('generate:review', 'Review Buddy\'s generated changes and approve a local commit')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .action(async () => {
      const { reviewGeneratedCommit } = await import('../generation-approval')

      try {
        const result = await reviewGeneratedCommit(projectPath(), async (diff) => {
          process.stdout.write(diff)
          const approved = await confirmOrNull({ message: 'Commit these generated changes locally?', initial: false })
          process.stdin.pause()
          return approved === true
        })
        if (result === 'empty')
          log.info('There are no generated changes awaiting approval.')
        else if (result === 'pending')
          log.info('Generated changes are still awaiting approval.')
        else
          log.success(`Committed generated changes as ${result.slice(0, 12)}.`)
      }
      catch (error) {
        reportFailure({ error })
      }
    })

  buddy
    .command('generate:core-symlink', 'Symlink `.framework` to storage/framework for core development')
    .action(async (options: GeneratorOptions) => {
      log.debug('Running `buddy generate:core-symlink` ...', options)
      const { generateCoreSymlink } = await import('@stacksjs/actions')
      await generateCoreSymlink()
    })

  // Generated imagery — social cards, App Store screenshots, app icons — from
  // `config/images.ts`. One command builds everything declared; the scoped
  // aliases exist because a site rebuild wants the cards and nothing else,
  // while a store submission wants the screenshots and nothing else.
  buddy
    .command('generate:images', descriptions.images)
    .alias('images:generate')
    .option('--social', 'Only build the social cards')
    .option('--app-store', 'Only build the App Store screenshots')
    .option('--app-icons', 'Only build the app icons and favicons')
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: GeneratorOptions & { social?: boolean, appStore?: boolean, appIcons?: boolean }) => {
      log.debug('Running `buddy generate:images` ...', options)
      const perf = await intro('buddy generate:images')

      const only: ImageTarget[] = []
      if (options.social) only.push('social')
      if (options.appStore) only.push('app-store')
      if (options.appIcons) only.push('app-icons')

      const { generateProjectImages } = await import('@stacksjs/actions')
      await generateProjectImages({ only, verbose: options.verbose })

      await outro('Generated images', { startTime: perf, useSeconds: true })
    })

  buddy
    .command('generate:og', descriptions.og)
    .alias('generate:social')
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: GeneratorOptions) => {
      log.debug('Running `buddy generate:og` ...', options)
      const perf = await intro('buddy generate:og')
      const { generateProjectImages } = await import('@stacksjs/actions')
      await generateProjectImages({ only: ['social'], verbose: options.verbose })
      await outro('Generated social cards', { startTime: perf, useSeconds: true })
    })

  buddy
    .command('generate:app-store', descriptions.appStore)
    .alias('generate:screenshots')
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: GeneratorOptions) => {
      log.debug('Running `buddy generate:app-store` ...', options)
      const perf = await intro('buddy generate:app-store')
      const { generateProjectImages } = await import('@stacksjs/actions')
      await generateProjectImages({ only: ['app-store'], verbose: options.verbose })
      await outro('Generated App Store screenshots', { startTime: perf, useSeconds: true })
    })

  buddy
    .command('generate:app-icons', descriptions.appIcons)
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: GeneratorOptions) => {
      log.debug('Running `buddy generate:app-icons` ...', options)
      const perf = await intro('buddy generate:app-icons')
      const { generateProjectImages } = await import('@stacksjs/actions')
      await generateProjectImages({ only: ['app-icons'], verbose: options.verbose })
      await outro('Generated app icons', { startTime: perf, useSeconds: true })
    })

  buddy
    .command('generate:routes', 'Generate strongly-typed Wayfinder URL and form helpers from registered routes')
    .option('--output <path>', 'Output file path for generated TypeScript route helpers (default: resources/functions/routes.ts)')
    .option('--json', 'Output generation summary as JSON', { default: false })
    .example('buddy generate:routes')
    .example('buddy generate:routes --output resources/functions/routes.ts --json')
    .action(async (options: { output?: string, json?: boolean }) => {
      const perf = options.json ? undefined : await intro('buddy generate:routes')

      try {
        const result = await runGenerateRoutes({ outputPath: options.output || undefined })

        if (options.json) {
          process.stdout.write(`${JSON.stringify({
            path: result.path,
            routeCount: result.routeCount,
          }, null, 2)}\n`)
          process.exit(ExitCode.Success)
        }

        log.success(`Generated ${result.routeCount} typed route helper(s) at ${result.path}`)
        await outro('Typed routes generated successfully', { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to generate typed routes:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('generate:docker', 'Generate production Dockerfile, docker-compose.yml, fly.toml, and railway.toml manifests')
    .option('--target <target>', 'Target manifest(s): all, docker, compose, fly, or railway', { default: 'all' })
    .option('--output <dir>', 'Output directory for generated container files (default: project root)')
    .option('--force', 'Overwrite existing container manifest files', { default: false })
    .option('--json', 'Output generation summary as JSON', { default: false })
    .example('buddy generate:docker')
    .example('buddy generate:docker --target fly --output ./deploy')
    .example('buddy generate:docker --force --json')
    .action(async (options: { target?: string, output?: string, force?: boolean, json?: boolean }) => {
      const { generateContainerFiles, isContainerTarget, VALID_CONTAINER_TARGETS } = await import('../container-templates')
      const target = (options.target ?? 'all').trim().toLowerCase()

      if (!isContainerTarget(target)) {
        await log.error(`Invalid --target "${target}". Expected one of: ${VALID_CONTAINER_TARGETS.join(', ')}`)
        process.exit(ExitCode.FatalError)
      }

      const perf = options.json ? undefined : await intro('buddy generate:docker')

      try {
        const result = generateContainerFiles({
          cwd: projectPath(),
          outputDir: options.output || undefined,
          target,
          force: Boolean(options.force),
        })

        if (options.json) {
          process.stdout.write(`${JSON.stringify({
            target: result.target,
            outputDir: result.outputDir,
            written: result.written,
            skipped: result.skipped,
          }, null, 2)}\n`)
          process.exit(ExitCode.Success)
        }

        for (const file of result.files) {
          if (file.status === 'written')
            log.success(`Wrote ${file.path}`)
          else
            log.warn(`Skipped ${file.path} (already exists; pass --force to overwrite)`)
        }

        await outro(`Container manifests ready (${result.written.length} written, ${result.skipped.length} skipped)`, {
          startTime: perf,
          useSeconds: true,
        })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to generate container files:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  onUnknownSubcommand(buddy, "generate")
}

export interface GenerateRoutesOptions {
  cwd?: string
  outputPath?: string
  router?: import('@stacksjs/router').StacksRouterInstance
  baseUrl?: string
  includeUnnamed?: boolean
}

export interface GenerateRoutesResult {
  path: string
  routeCount: number
  code: string
}

/**
 * Load application routes (or inspect a supplied router) and emit strongly-typed
 * Wayfinder URL & form helpers to disk.
 */
export async function runGenerateRoutes(options: GenerateRoutesOptions = {}): Promise<GenerateRoutesResult> {
  const { generateWayfinderRoutes, route: appRouter } = await import('@stacksjs/router')
  const targetRouter = options.router ?? appRouter
  if (!options.router)
    await targetRouter.importRoutes()

  const generated = generateWayfinderRoutes(targetRouter, {
    baseUrl: options.baseUrl,
    includeUnnamed: options.includeUnnamed,
  })

  const cwd = options.cwd ?? process.cwd()
  const rawOutput = options.outputPath?.trim() || join('resources', 'functions', 'routes.ts')
  const outputPath = isAbsolute(rawOutput) ? rawOutput : resolve(cwd, rawOutput)

  mkdirSync(dirname(outputPath), { recursive: true })
  writeFileSync(outputPath, generated.code, 'utf8')

  return {
    path: outputPath,
    routeCount: generated.routes.length,
    code: generated.code,
  }
}

// function hasNoOptions(options: GeneratorOptions) {
//   return !options.types && !options.entries && !options.webTypes && !options.customData && !options.ideHelpers && !options.componentMeta
// }

/**
 * deps.yaml is what `pantry install` reads, generated from config/deps.ts plus
 * environment sniffing (the database driver). `buddy setup` regenerates it as
 * one step of many; this lets a config/deps.ts change be applied on its own.
 * It used to call a stub that logged success and wrote nothing.
 */
async function regeneratePantryDeps(): Promise<number> {
  if (await optimizePantryDeps(projectPath())) {
    log.info('Run `pantry install` to install the updated dependencies.')
    return ExitCode.Success
  }

  log.error('No config/deps.ts found, so there is nothing to generate deps.yaml from.')
  return ExitCode.FatalError
}
