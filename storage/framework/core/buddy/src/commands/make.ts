import type { CLI, MakeOptions } from '@stacksjs/types'
import process from 'node:process'
import {
  createFactory,
  createMiddleware,
  createMigration,
  createModel,
  createNotification,
  createPage,
  invoke,
  makeAction,
  makeCertificate,
  makeCommand,
  makeComponent,
  makeDatabase,
  makeFunction,
  makeJob,
  makeLanguage,
  makeMail,
  makePage,
  makePolicy,
  makeQueueTable,
  makeResource,
  makeStack,
  setDryRun,
} from '@stacksjs/actions'
import { intro, italic, onUnknownSubcommand, outro } from "@stacksjs/cli"
import { log } from '@stacksjs/logging'

import { path } from '@stacksjs/path'
import { ExitCode } from '@stacksjs/types'
import { makeAuth } from '../make-auth'
import { HQ_SERVICE_NAME, makeHqService } from '../make-hq-service'
import {
  relativeScaffoldPath,
  scaffoldCast,
  scaffoldChannel,
  scaffoldController,
  scaffoldEnum,
  scaffoldEvent,
  scaffoldException,
  scaffoldListener,
  scaffoldObserver,
  scaffoldRule,
  scaffoldSeeder,
  scaffoldTest,
} from '../make-scaffolds'

export function make(buddy: CLI): void {
  const descriptions = {
    action: 'Create a new action',
    command: 'Create a new CLI command',
    model: 'Create a new model',
    middleware: 'Create a new middleware',
    component: 'Create a new component',
    page: 'Create a new page',
    function: 'Create a new function',
    job: 'Create a new job',
    language: 'Create a new language',
    database: 'Create a new database',
    migration: 'Create a new migration',
    factory: 'Create a new factory',
    notification: 'Create a new notification',
    mail: 'Create a new Mailable + companion stx template',
    auth: 'Copy the sign-in pages and actions into your app so you can change them',
    hqService: 'Scaffold the service side of an HQ app: adapter, routes, approve page, migration and contract test',
    policy: 'Create a new authorization policy',
    resource: 'Create a new API resource',
    name: 'Name of the resource to scaffold',
    queue: 'Make queue migration',
    queueTable: 'Create the queue jobs table migration',
    stack: 'Create a new stack',
    certificate: 'Create a new SSL Certificate',
    select: 'What are you trying to make?',
    project: 'Target a specific project',
    verbose: 'Enable verbose output',
  }

  buddy
    .command('make [make]', 'Scaffold models, actions, components, migrations, jobs, and other app files')
    .option('-a, --action [action]', descriptions.action, { default: false })
    .option('-c, --component [component]', descriptions.component, { default: false })
    .option('-d, --database [database]', descriptions.database, { default: false })
    .option('-f, --factory [factory]', descriptions.factory, { default: false })
    .option('-fn, --function [function]', descriptions.function, { default: false })
    .option('-l, --language [language]', descriptions.language, { default: false })
    .option('-m, --model [model]', descriptions.model, { default: false })
    .option('-mw, --middleware [middleware]', descriptions.middleware, { default: false })
    .option('-p, --page [page]', descriptions.page, { default: false })
    .option('-mg, --migration [migration]', descriptions.migration, { default: false })
    .option('-n, --notification [notification]', descriptions.notification, { default: false })
    .option('-qt, --queue-table', descriptions.queue, { default: false })
    .option('-s, --stack [stack]', descriptions.stack, { default: false })
    .option('--dry-run', 'Preview the files that would be generated without writing', { default: false })
    .option('--with-validation', 'Include a validation rules block in the generated stub', { default: false })
    .option('--with-auth', 'Include auth-aware boilerplate in the generated stub', { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (make: string | undefined, options: MakeOptions) => {
      log.debug('Running `buddy make` ...', options)

      const name = buddy.args[0]

      if (!name) {
        console.error('You need to specify a name. Read more about the documentation here.')
        process.exit(ExitCode.FatalError)
      }

      // Flip the global dry-run gate before any scaffolder runs. Reset
      // afterwards so back-to-back invocations in the same process
      // (rare, but possible inside tests) don't leak state.
      setDryRun(Boolean(options.dryRun || options['dry-run']))

      if (make) {
        const subcommandsWithoutName = new Set(['certificate', 'queue-table'])
        const explicitName = buddy.args[1] ?? (typeof options.name === 'string' && options.name.trim() ? options.name.trim() : undefined)
        const isDryRun = Boolean(options.dryRun || options['dry-run'])

        const reportScaffold = (kind: string, result: ReturnType<typeof scaffoldEvent>): void => {
          const rel = relativeScaffoldPath(result.path)
          if (!result.written) {
            log.info(`[dry-run] Would create ${kind}: ${rel}`)
            process.stdout.write(`${result.content}\n`)
          }
          else {
            log.success(`Created ${kind}: ${rel}${result.usedCustomStub ? ' (custom stub)' : ''}`)
          }
        }

        const requireSubcommandName = (): string => {
          if (!explicitName) {
            console.error(`A name is required for \`buddy make ${make} <Name>\`.`)
            process.exit(ExitCode.InvalidArgument)
          }
          return explicitName
        }

        if (!subcommandsWithoutName.has(make))
          options.name = explicitName

        switch (make) {
          case 'action':
            requireSubcommandName()
            await makeAction(options)
            break
          case 'certificate':
            await makeCertificate()
            break
          case 'command':
            requireSubcommandName()
            await makeCommand(options)
            break
          case 'component':
            requireSubcommandName()
            await makeComponent(options)
            break
          case 'database':
            requireSubcommandName()
            makeDatabase(options)
            break
          case 'function':
            requireSubcommandName()
            await makeFunction(options)
            break
          case 'job':
            requireSubcommandName()
            await makeJob(options)
            break
          case 'language':
            requireSubcommandName()
            await makeLanguage(options)
            break
          case 'mail':
            requireSubcommandName()
            await makeMail(options)
            break
          case 'migration':
            requireSubcommandName()
            await createMigration(options)
            break
          case 'middleware':
            requireSubcommandName()
            await createMiddleware(options)
            break
          case 'model':
            requireSubcommandName()
            await createModel(options)
            break
          case 'page':
            requireSubcommandName()
            await createPage(options)
            break
          case 'notification':
            requireSubcommandName()
            await createNotification(options)
            break
          case 'policy':
            requireSubcommandName()
            // Shaped explicitly rather than passing the whole options bag.
            // `model` is a BOOLEAN flag on MakeOptions (`buddy make --model`,
            // "also make a model") and a STRING on these two (`--model Post`,
            // "the model this policy is for"). The two cannot be the same
            // value, and `options` let one be handed over as the other.
            await makePolicy({
              name: options.name,
              model: typeof options.model === 'string' ? options.model : undefined,
              register: options.register,
            })
            break
          case 'resource':
            requireSubcommandName()
            await makeResource({
              name: options.name,
              model: typeof options.model === 'string' ? options.model : undefined,
            })
            break
          case 'queue-table':
            await makeQueueTable()
            break
          case 'stack':
            requireSubcommandName()
            await makeStack(options)
            break
          case 'factory':
            requireSubcommandName()
            await createFactory(options)
            break
          case 'event':
            reportScaffold('event', scaffoldEvent(requireSubcommandName(), { dryRun: isDryRun }))
            break
          case 'listener':
            reportScaffold('listener', scaffoldListener(requireSubcommandName(), { dryRun: isDryRun }))
            break
          case 'seeder':
            reportScaffold('seeder', scaffoldSeeder(requireSubcommandName(), { dryRun: isDryRun }))
            break
          case 'test':
            reportScaffold('test', scaffoldTest(requireSubcommandName(), { dryRun: isDryRun }))
            break
          case 'controller':
            reportScaffold('controller', scaffoldController(requireSubcommandName(), { dryRun: isDryRun }))
            break
          case 'observer':
            reportScaffold('observer', scaffoldObserver(requireSubcommandName(), {
              model: typeof options.model === 'string' ? options.model : undefined,
              dryRun: isDryRun,
            }))
            break
          case 'rule':
            reportScaffold('rule', scaffoldRule(requireSubcommandName(), { dryRun: isDryRun }))
            break
          case 'channel':
            reportScaffold('channel', scaffoldChannel(requireSubcommandName(), { dryRun: isDryRun }))
            break
          case 'exception':
            reportScaffold('exception', scaffoldException(requireSubcommandName(), { dryRun: isDryRun }))
            break
          case 'enum':
            reportScaffold('enum', scaffoldEnum(requireSubcommandName(), { dryRun: isDryRun }))
            break
          case 'cast':
            reportScaffold('cast', scaffoldCast(requireSubcommandName(), { dryRun: isDryRun }))
            break
          default: {
            // console.error (sync) rather than log.error (async-buffered):
            // the message must reach stderr before process.exit fires.
            console.error(`Unknown make subcommand: ${make}`)
            console.error('Valid subcommands: action, cast, certificate, channel, command, component, controller, database, enum, event, exception, factory, function, job, language, listener, mail, middleware, migration, model, notification, observer, page, policy, queue-table, resource, rule, seeder, stack, test')
            process.exit(ExitCode.InvalidArgument)
          }
        }

        setDryRun(false)
        await log.flush()
        process.exit(ExitCode.Success)
      }

      // TODO: uncomment this when prompt is ready
      // if (hasNoOptions(options)) {
      //   let answers = await prompt.require()
      //     .multiselect(descriptions.select, {
      //       options: [
      //         { label: 'Page', value: 'page' },
      //         { label: 'Function', value: 'function' },
      //         { label: 'Component', value: 'component' },
      //         { label: 'Notification', value: 'notification' },
      //         { label: 'Language', value: 'language' },
      //         { label: 'Database', value: 'database' },
      //         { label: 'Migration', value: 'migration' },
      //         { label: 'Factory', value: 'factory' },
      //         { label: 'Stack', value: 'stack' },
      //       ],
      //     })
      //
      //   if (answers !== null)
      //     process.exit(ExitCode.InvalidArgument)
      //
      //   if (isString(answers))
      //     answers = [answers]
      //
      //   // creates an object out of array and sets answers to true
      //   options = answers.reduce((a: any, v: any) => ({ ...a, [v]: true }), {})
      // }

      await invoke(options)

      process.exit(ExitCode.Success)
    })

  buddy
    .command('make:action [name]', descriptions.action)
    .option('-n, --name [name]', descriptions.name, { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--dry-run', 'Preview the file without writing', { default: false })
    .option('--with-validation', 'Generate a stub that calls validate()', { default: false })
    .option('--with-auth', 'Generate a stub that requires an authenticated user', { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (name: string, options: MakeOptions) => {
      log.info('Running `buddy make:action` ...')
      log.debug('Running `buddy make:action` ...', name, options)

      name = name ?? options.name
      options.name = name

      if (!name) {
        console.error('You need to specify a name. Read more about the documentation here.')
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      setDryRun(Boolean(options.dryRun || options['dry-run']))
      await makeAction(options)
    })

  buddy
    .command('make:certificate', descriptions.certificate)
    .alias('make:cert')
    .example('buddy make:certificate')
    .action(async (options: MakeOptions) => {
      log.debug('Running `buddy make:certificate` ...', options)

      await makeCertificate()
    })

  // CRUD scaffolding — generates model + migration + 5 actions in one shot.
  // Mirrors `rails generate scaffold` ergonomics. Honors --dry-run via
  // the shared dry-run flag so the user can preview the entire stack
  // before committing to disk.
  buddy
    .command('scaffold:crud [name]', 'Generate model, migration, and CRUD actions')
    .alias('make:crud')
    .alias('make:scaffold')
    .option('-n, --name [name]', 'Resource name (PascalCase)', { default: false })
    .option('-f, --fields [fields]', 'Comma-separated field list, e.g. title:string,body:text,published:boolean', { default: '' })
    .option('--ts', 'Generate a TypeScript Schema builder migration instead of SQL', { default: false })
    .option('--sql', 'Generate a raw SQL migration even when database.migrationsFormat is "ts"', { default: false })
    .option('--dry-run', 'Preview the generated files without writing', { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy scaffold:crud Post --fields=title:string,body:text,published:boolean')
    .action(async (name: string, options: MakeOptions & { fields?: string }) => {
      name = name ?? options.name
      if (!name) {
        console.error('scaffold:crud requires a resource name. Example: buddy scaffold:crud Post --fields=title:string,body:text')
        process.exit(ExitCode.FatalError)
      }

      const { scaffoldCrud } = await import('@stacksjs/actions')
      setDryRun(Boolean(options.dryRun || options['dry-run']))
      try {
        await scaffoldCrud(name, options)
      }
      catch (err) {
        console.error('scaffold:crud failed:', err)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('make:command [name]', descriptions.command)
    .option('-n, --name [name]', descriptions.name, { default: false })
    .option('-s, --signature [signature]', 'The command signature (CLI name)', { default: false })
    .option('-d, --description [description]', 'The command description', { default: false })
    .option('--register', 'Also add an entry to app/Commands.ts (optional - commands are auto-discovered)', { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy make:command SendEmails')
    .example('buddy make:command SendEmails --signature=send-emails')
    .action(async (name: string, options: MakeOptions & { signature?: string, description?: string, register?: boolean }) => {
      log.debug('Running `buddy make:command` ...', options)

      const perf = await intro('buddy make:command')

      name = name ?? options.name
      options.name = name

      if (!name) {
        console.error('You need to specify a command name.')
        console.error('Example: buddy make:command SendEmails')
        process.exit(ExitCode.FatalError)
      }

      const result = await makeCommand(options)

      if (!result) {
        await outro('While running the make:command command, there was an issue', {
          startTime: perf,
          useSeconds: true,
          type: 'error',
        })
        process.exit(ExitCode.FatalError)
      }

      await outro(`Created your ${italic(name)} command.`, {
        startTime: perf,
        useSeconds: true,
      })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('make:component [name]', descriptions.component)
    .option('-n, --name [name]', descriptions.name, { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (name: string, options: MakeOptions) => {
      log.debug('Running `buddy make:component` ...', options)

      name = name ?? options.name
      options.name = name

      if (!name) {
        console.error('You need to specify a name. Read more about the documentation here.')
        process.exit(ExitCode.FatalError)
      }

      await makeComponent(options)
    })

  buddy
    .command('make:database [name]', descriptions.database)
    .option('-n, --name [name]', descriptions.name, { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action((name: string, options: MakeOptions) => {
      log.debug('Running `buddy make:database` ...', options)

      name = name ?? options.name
      options.name = name

      if (!name) {
        console.error('You need to specify a database name via the `--name` option, or as the command’s argument.')
        console.error('Example: `buddy make:database my-cool-database`')
        console.error('Or: `buddy make:database --name=my-cool-database`')
        console.error('Read more about the documentation here: https://stacksjs.com/docs/make/database')
        process.exit(ExitCode.FatalError)
      }

      makeDatabase(options)
    })

  buddy
    .command('make:factory [name]', descriptions.factory)
    .option('-n, --name [name]', descriptions.name, { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (name: string, options: MakeOptions) => {
      log.debug('Running `buddy make:factory` ...', options)

      name = name ?? options.name
      options.name = name

      if (!name) {
        console.error('You need to specify a name. Read more about the documentation here.')
        process.exit(ExitCode.FatalError)
      }

      await createFactory(options)
    })

  buddy
    .command('make:function [name]', descriptions.function)
    .option('-n, --name [name]', descriptions.name, { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (name: string, options: MakeOptions) => {
      log.debug('Running `buddy make:function` ...', options)

      name = name ?? options.name
      options.name = name

      if (!name) {
        console.error('You need to specify a name. Read more about the documentation here.')
        process.exit(ExitCode.FatalError)
      }

      await makeFunction(options)
    })

  buddy
    .command('make:lang [name]', descriptions.language)
    .option('-n, --name [name]', descriptions.name, { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (name: string, options: MakeOptions) => {
      log.debug('Running `buddy make:lang` ...', options)

      name = name ?? options.name
      options.name = name

      if (!name) {
        console.error('You need to specify a name. Read more about the documentation here.')
        process.exit(ExitCode.FatalError)
      }

      await makeLanguage(options)
    })

  buddy
    .command('make:migration [name]', descriptions.migration)
    .option('-n, --name [name]', descriptions.name, { default: false })
    .option('--ts', 'Create a Laravel-style TypeScript Schema migration (no up()/down() wrapper)', { default: false })
    .option('--schema', 'Alias for --ts (TypeScript Schema migration)', { default: false })
    .option('--sql', 'Create a raw SQL migration (overrides database.migrationsFormat)', { default: false })
    .option('--create [table]', 'Table name to create in the migration', { default: false })
    .option('--table [table]', 'Existing table name to alter in the migration', { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy make:migration create_invoices_table --ts')
    .example('buddy make:migration add_status_to_invoices_table --ts')
    .action(async (name: string, options: MakeOptions) => {
      log.debug('Running `buddy make:migration` ...', options)

      name = name ?? options.name
      options.name = name

      if (!name) {
        console.error('You need to specify a migration name')
        process.exit(ExitCode.FatalError)
      }

      await createMigration(options)
    })

  buddy
    .command('make:model [name]', descriptions.model)
    .option('-n, --name [name]', descriptions.name, { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (name: string, options: MakeOptions) => {
      log.debug('Running `buddy make:model` ...', options)

      name = name ?? options.name
      options.name = name

      if (!name) {
        console.error('You need to specify a model name')
        process.exit(ExitCode.FatalError)
      }

      await createModel(options)
    })

  buddy
    .command('make:auth', descriptions.auth)
    .option('--api', 'Copy the actions only, for an app with its own front end', { default: false })
    .option('-f, --force', 'Overwrite the copies your app already has', { default: false })
    .option('--dry-run', 'List the files it would copy, and copy nothing', { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy make:auth')
    .example('buddy make:auth --api  // actions only, no pages')
    .action(async (options: { api?: boolean, force?: boolean, dryRun?: boolean }) => {
      log.debug('Running `buddy make:auth` ...', options)

      const dryRun = options.dryRun === true
      const result = await makeAuth({
        projectRoot: path.projectPath(),
        defaultsRoot: path.frameworkPath('defaults'),
        api: options.api === true,
        force: options.force === true,
        dryRun,
      })

      if (result.written.length > 0) {
        console.log(dryRun ? `Would scaffold ${result.written.length} files into your app:` : `✓ Scaffolded ${result.written.length} files into your app:`)
        for (const file of result.written)
          console.log(`    ${file}`)
        for (const file of result.carried)
          console.log(`    ${file} (imported by them)`)
      }
      if (result.updated.length > 0) {
        console.log(dryRun ? `Would update ${result.updated.length} default view${result.updated.length === 1 ? '' : 's'}:` : `✓ Updated ${result.updated.length} default view${result.updated.length === 1 ? '' : 's'}:`)
        for (const file of result.updated)
          console.log(`    ${file}`)
      }
      if (result.configured.length > 0) {
        console.log(dryRun ? `Would configure auth routes in ${result.configured.join(', ')}` : `✓ Configured auth routes in ${result.configured.join(', ')}`)
      }
      if (result.kept.length > 0) {
        console.log(`Kept ${result.kept.length} files your app already has (--force overwrites them):`)
        for (const file of result.kept)
          console.log(`    ${file}`)
      }
      if (result.missing.length > 0) {
        console.log(`This version of the framework does not ship ${result.missing.length} of them:`)
        for (const file of result.missing)
          console.log(`    ${file}`)
      }

      if (dryRun) {
        console.log('  Dry run: nothing was written.')
        process.exit(ExitCode.Success)
      }

      if (result.written.length > 0 || result.updated.length > 0) {
        // The action registry maps each action name to a file. Until it is
        // regenerated it still names the framework's copies, and the router
        // warns on every request that it is stale (stacksjs/stacks#2947).
        const { generateAutoImportFiles } = await import('@stacksjs/server')
        await generateAutoImportFiles()

        console.log('  The auth routes now run these copies. `buddy upgrade` no longer updates them.')
      }

      console.log('')
      console.log('Next:')
      console.log('  ./buddy migrate    creates the users, password reset and token tables if they are missing')
      console.log('  ./buddy dev        then open /, /login, /register, or /home')
      process.exit(ExitCode.Success)
    })

  buddy
    .command('make:hq-service [name]', descriptions.hqService)
    .option('-f, --force', 'Overwrite the files your app already has', { default: false })
    .option('--dry-run', 'List the files it would write, and write nothing', { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy make:hq-service mapshq')
    .action(async (name: string | undefined, options: { force?: boolean, dryRun?: boolean }) => {
      log.debug('Running `buddy make:hq-service` ...', name, options)
      if (!name || !HQ_SERVICE_NAME.test(name)) {
        await log.error('Name the service in lowercase letters and digits: `buddy make:hq-service mapshq`.')
        process.exit(ExitCode.InvalidArgument)
      }

      const { activeMigrationDirectory, getDatabaseDialect } = await import('@stacksjs/database')
      const dryRun = options.dryRun === true
      const result = makeHqService({
        projectRoot: path.projectPath(),
        name,
        dialect: getDatabaseDialect() as 'sqlite' | 'mysql' | 'postgres',
        migrationsDir: await activeMigrationDirectory(),
        force: options.force === true,
        dryRun,
      })

      if (result.written.length > 0) {
        console.log(dryRun ? `Would write ${result.written.length} files:` : `✓ Wrote ${result.written.length} files:`)
        for (const file of result.written)
          console.log(`    ${file}`)
      }
      if (result.kept.length > 0) {
        console.log(`Kept ${result.kept.length} files your app already has (--force overwrites them):`)
        for (const file of result.kept)
          console.log(`    ${file}`)
      }
      if (result.registeredRoutes)
        console.log(`  ${dryRun ? 'Would mount' : 'Mounted'} routes/hq.ts at the root in app/Routes.ts`)
      if (dryRun) {
        console.log('  Dry run: nothing was written.')
        process.exit(ExitCode.Success)
      }

      console.log('')
      console.log('Next:')
      console.log('  ./buddy migrate                     creates the connect, project and usage tables')
      console.log('  bun test tests/hq-service.test.ts   runs the HQ contract suite against your adapter')
      console.log(`  Edit METERS in app/Hq/service.ts for what ${name} sells, and register it in @stacksjs/hq/registry so apps can \`buddy hq:connect ${name}\`.`)
      process.exit(ExitCode.Success)
    })

  buddy
    .command('make:mail [name]', descriptions.mail)
    .option('-n, --name [name]', descriptions.name, { default: false })
    .option('-f, --force', 'Overwrite existing files', { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy make:mail OrderShipped')
    .example('buddy make:mail welcome-back  // PascalCases to WelcomeBack, kebab-cases to welcome-back')
    .example('buddy make:mail Welcome --force  // overwrite existing files')
    .action(async (name: string, options: MakeOptions & { force?: boolean }) => {
      log.debug('Running `buddy make:mail` ...', options)

      const perf = await intro('buddy make:mail')

      name = name ?? options.name
      options.name = name

      if (!name) {
        console.error('You need to specify a name (e.g. `buddy make:mail OrderShipped`).')
        process.exit(ExitCode.FatalError)
      }

      await makeMail(options)

      await outro(`Created your ${italic(name)} mailable.`, {
        startTime: perf,
        useSeconds: true,
      })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('make:notification [name]', descriptions.notification)
    .option('-n, --name [name]', descriptions.name, { default: false })
    .option('-e, --email', 'Is it an email notification?', { default: true })
    .option('-c, --chat', 'Is it a chat notification?', { default: false })
    .option('-s, --sms', 'Is it a SMS notification?', { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (name: string, options: MakeOptions) => {
      log.debug('Running `buddy make:notification` ...', options)

      const perf = await intro('buddy make:notification')

      name = name ?? options.name
      options.name = name

      if (!name) {
        console.error('You need to specify a name. Read more about the documentation here.')
        process.exit(ExitCode.FatalError)
      }

      const result = await createNotification(options)

      if (!result) {
        await outro('While running the make:notification command, there was an issue', {
          startTime: perf,
          useSeconds: true,
          type: 'error',
        })
        process.exit(ExitCode.FatalError)
      }

      await outro(`Created your ${italic(name)} notification.`, {
        startTime: perf,
        useSeconds: true,
      })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('make:policy [name]', descriptions.policy)
    .option('-n, --name [name]', descriptions.name, { default: false })
    .option('-m, --model [model]', 'The model this policy is for', { default: false })
    .option('--no-register', 'Do not register in Gates.ts')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy make:policy PostPolicy')
    .example('buddy make:policy CommentPolicy --model=Comment')
    .action(async (name: string, options: MakeOptions & { model?: string, register?: boolean }) => {
      log.debug('Running `buddy make:policy` ...', options)

      const perf = await intro('buddy make:policy')

      name = name ?? options.name
      ;options.name = name

      if (!name) {
        console.error('You need to specify a policy name.')
        console.error('Example: buddy make:policy PostPolicy')
        process.exit(ExitCode.FatalError)
      }

      const result = await makePolicy(options)

      if (!result) {
        await outro('While running the make:policy command, there was an issue', {
          startTime: perf,
          useSeconds: true,
          type: 'error',
        })
        process.exit(ExitCode.FatalError)
      }

      await outro(`Created your ${italic(name)} policy.`, {
        startTime: perf,
        useSeconds: true,
      })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('make:resource [name]', descriptions.resource)
    .option('-n, --name [name]', descriptions.name, { default: false })
    .option('-m, --model [model]', 'The model this resource is for', { default: false })
    .option('-c, --collection', 'Create a collection resource', { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy make:resource UserResource')
    .example('buddy make:resource PostResource --model=Post')
    .example('buddy make:resource PostCollection --collection')
    .action(async (name: string, options: MakeOptions & { model?: string, collection?: boolean }) => {
      log.debug('Running `buddy make:resource` ...', options)

      const perf = await intro('buddy make:resource')

      name = name ?? options.name
      ;options.name = name

      if (!name) {
        console.error('You need to specify a resource name.')
        console.error('Example: buddy make:resource UserResource')
        process.exit(ExitCode.FatalError)
      }

      const result = await makeResource(options)

      if (!result) {
        await outro('While running the make:resource command, there was an issue', {
          startTime: perf,
          useSeconds: true,
          type: 'error',
        })
        process.exit(ExitCode.FatalError)
      }

      await outro(`Created your ${italic(name)} resource.`, {
        startTime: perf,
        useSeconds: true,
      })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('make:queue-table', descriptions.queueTable)
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: MakeOptions) => {
      log.debug('Running `buddy make queue:table` ...', options)

      await makeQueueTable()
    })

  buddy
    .command('make:stack [name]', descriptions.stack)
    .option('-n, --name [name]', descriptions.name, { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (name: string, options: MakeOptions) => {
      log.debug('Running `buddy make:stack` ...', options)

      name = name ?? options.name
      options.name = name

      if (!name) {
        console.error('You need to specify a name. Read more about the documentation here.')
        process.exit(ExitCode.FatalError)
      }

      await makeStack(options)
    })

  buddy
    .command('make:view [name]', descriptions.page)
    .option('-n, --name [name]', descriptions.name, { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (name: string, options: MakeOptions) => {
      log.debug('Running `buddy make:view` ...', options)

      name = name ?? options.name
      options.name = name

      if (!name) {
        console.error('You need to specify a name. Read more about the documentation here.')
        process.exit(ExitCode.FatalError)
      }

      await makePage(options)
    })

  // `make:middleware` and `make:page` were reachable only as `buddy make
  // middleware Foo`. Every other maker has a colon command, the docs list these
  // two in that form, and `buddy make:middleware Foo` answered "Command not
  // found" - so the documented spelling was the one that did not work.
  buddy
    .command('make:middleware [name]', descriptions.middleware)
    .option('-n, --name [name]', descriptions.name, { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (name: string, options: MakeOptions) => {
      log.debug('Running `buddy make:middleware` ...', options)

      const perf = await intro('buddy make:middleware')

      name = name ?? options.name
      options.name = name

      if (!name) {
        await outro('A middleware name is required (e.g. `buddy make:middleware EnsureSubscribed`).', {
          startTime: perf,
          useSeconds: true,
          type: 'error',
        })
        process.exit(ExitCode.FatalError)
      }

      await createMiddleware(options)

      await outro(`Created your ${italic(name)} middleware.`, { startTime: perf, useSeconds: true })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('make:page [name]', descriptions.page)
    .option('-n, --name [name]', descriptions.name, { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (name: string, options: MakeOptions) => {
      log.debug('Running `buddy make:page` ...', options)

      const perf = await intro('buddy make:page')

      name = name ?? options.name
      options.name = name

      if (!name) {
        await outro('A page name is required (e.g. `buddy make:page Pricing`).', {
          startTime: perf,
          useSeconds: true,
          type: 'error',
        })
        process.exit(ExitCode.FatalError)
      }

      await createPage(options)

      await outro(`Created your ${italic(name)} page.`, { startTime: perf, useSeconds: true })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('make:job [name]', descriptions.job)
    .option('-n, --name [name]', descriptions.name, { default: false })
    .option('-q, --queue [queue]', 'The queue to dispatch to', { default: 'default' })
    .option('-c, --class', 'Create a class-based job', { default: false })
    .option('-t, --tries [tries]', 'Number of retry attempts', { default: 3 })
    .option('-b, --backoff [backoff]', 'Backoff delay in seconds', { default: 3 })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (name: string, options: MakeOptions) => {
      log.debug('Running `buddy make:job` ...', options)

      const perf = await intro('buddy make:job')

      name = name ?? options.name
      options.name = name

      if (!name) {
        console.error('You need to specify a job name.')
        console.error('Example: buddy make:job SendWelcomeEmail')
        process.exit(ExitCode.FatalError)
      }

      const result = await makeJob(options)

      if (!result) {
        await outro('While running the make:job command, there was an issue', {
          startTime: perf,
          useSeconds: true,
          type: 'error',
        })
        process.exit(ExitCode.FatalError)
      }

      await outro(`Created your ${italic(name)} job.`, {
        startTime: perf,
        useSeconds: true,
      })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('make:event <name>', 'Create a new typed application event class in app/Events/')
    .option('--force', 'Overwrite an existing event file', { default: false })
    .option('--dry-run', 'Preview the generated file without writing', { default: false })
    .example('buddy make:event OrderShipped')
    .action(async (name: string, options: { force?: boolean, dryRun?: boolean }) => {
      const perf = await intro('buddy make:event')
      try {
        const result = scaffoldEvent(name, { force: Boolean(options.force), dryRun: Boolean(options.dryRun) })
        if (options.dryRun) {
          process.stdout.write(`Would create ${relativeScaffoldPath(result.path)}\n\n${result.content}`)
        }
        else {
          log.success(`Created event ${italic(result.name)} at ${relativeScaffoldPath(result.path)}`)
        }
        await outro(`Created your ${italic(result.name)} event.`, { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to create event:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('make:listener <name>', 'Create a new event listener in app/Listeners/')
    .option('--event <event>', 'Event name this listener subscribes to')
    .option('--queued', 'Mark the listener with shouldQueue: true so it executes via @stacksjs/queue', { default: false })
    .option('--force', 'Overwrite an existing listener file', { default: false })
    .option('--dry-run', 'Preview the generated file without writing', { default: false })
    .example('buddy make:listener SendOrderReceipt --event order:paid --queued')
    .action(async (name: string, options: { event?: string, queued?: boolean, force?: boolean, dryRun?: boolean }) => {
      const perf = await intro('buddy make:listener')
      try {
        const result = scaffoldListener(name, {
          event: options.event,
          queued: Boolean(options.queued),
          force: Boolean(options.force),
          dryRun: Boolean(options.dryRun),
        })
        if (options.dryRun) {
          process.stdout.write(`Would create ${relativeScaffoldPath(result.path)}\n\n${result.content}`)
        }
        else {
          log.success(`Created listener ${italic(result.name)} at ${relativeScaffoldPath(result.path)}`)
        }
        await outro(`Created your ${italic(result.name)} listener.`, { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to create listener:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('make:seeder <name>', 'Create a new database seeder class in database/seeders/')
    .option('--force', 'Overwrite an existing seeder file', { default: false })
    .option('--dry-run', 'Preview the generated file without writing', { default: false })
    .example('buddy make:seeder UserSeeder')
    .action(async (name: string, options: { force?: boolean, dryRun?: boolean }) => {
      const perf = await intro('buddy make:seeder')
      try {
        const result = scaffoldSeeder(name, { force: Boolean(options.force), dryRun: Boolean(options.dryRun) })
        if (options.dryRun) {
          process.stdout.write(`Would create ${relativeScaffoldPath(result.path)}\n\n${result.content}`)
        }
        else {
          log.success(`Created seeder ${italic(result.name)} at ${relativeScaffoldPath(result.path)}`)
        }
        await outro(`Created your ${italic(result.name)} seeder.`, { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to create seeder:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('make:test <name>', 'Create a new Bun test file in tests/feature/ (or tests/unit/ with --unit)')
    .option('--unit', 'Generate a unit test under tests/unit/', { default: false })
    .option('--force', 'Overwrite an existing test file', { default: false })
    .option('--dry-run', 'Preview the generated file without writing', { default: false })
    .example('buddy make:test CheckoutFlow')
    .example('buddy make:test PriceCalculator --unit')
    .action(async (name: string, options: { unit?: boolean, force?: boolean, dryRun?: boolean }) => {
      const perf = await intro('buddy make:test')
      try {
        const result = scaffoldTest(name, {
          unit: Boolean(options.unit),
          force: Boolean(options.force),
          dryRun: Boolean(options.dryRun),
        })
        if (options.dryRun) {
          process.stdout.write(`Would create ${relativeScaffoldPath(result.path)}\n\n${result.content}`)
        }
        else {
          log.success(`Created test ${italic(result.name)} at ${relativeScaffoldPath(result.path)}`)
        }
        await outro(`Created your ${italic(result.name)} test.`, { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to create test:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('make:controller <name>', 'Create a new controller class in app/Controllers/')
    .option('--resource', 'Generate full CRUD resource methods (index, create, store, show, edit, update, destroy)', { default: false })
    .option('--api', 'Generate API resource methods (index, store, show, update, destroy)', { default: false })
    .option('--force', 'Overwrite an existing controller file', { default: false })
    .option('--dry-run', 'Preview the generated file without writing', { default: false })
    .example('buddy make:controller OrderController --api')
    .action(async (name: string, options: { resource?: boolean, api?: boolean, force?: boolean, dryRun?: boolean }) => {
      const perf = await intro('buddy make:controller')
      try {
        const result = scaffoldController(name, {
          resource: Boolean(options.resource),
          api: Boolean(options.api),
          force: Boolean(options.force),
          dryRun: Boolean(options.dryRun),
        })
        if (options.dryRun) {
          process.stdout.write(`Would create ${relativeScaffoldPath(result.path)}\n\n${result.content}`)
        }
        else {
          log.success(`Created controller ${italic(result.name)} at ${relativeScaffoldPath(result.path)}`)
        }
        await outro(`Created your ${italic(result.name)} controller.`, { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to create controller:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('make:observer <name>', 'Create a new model lifecycle observer in app/Observers/')
    .option('--model <model>', 'Model name observed by this observer')
    .option('--force', 'Overwrite an existing observer file', { default: false })
    .option('--dry-run', 'Preview the generated file without writing', { default: false })
    .example('buddy make:observer UserObserver --model User')
    .action(async (name: string, options: { model?: string, force?: boolean, dryRun?: boolean }) => {
      const perf = await intro('buddy make:observer')
      try {
        const result = scaffoldObserver(name, {
          model: options.model,
          force: Boolean(options.force),
          dryRun: Boolean(options.dryRun),
        })
        if (options.dryRun) {
          process.stdout.write(`Would create ${relativeScaffoldPath(result.path)}\n\n${result.content}`)
        }
        else {
          log.success(`Created observer ${italic(result.name)} at ${relativeScaffoldPath(result.path)}`)
        }
        await outro(`Created your ${italic(result.name)} observer.`, { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to create observer:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('make:rule <name>', 'Create a new custom validation rule in app/Rules/')
    .option('--force', 'Overwrite an existing rule file', { default: false })
    .option('--dry-run', 'Preview the generated file without writing', { default: false })
    .example('buddy make:rule ValidSlug')
    .action(async (name: string, options: { force?: boolean, dryRun?: boolean }) => {
      const perf = await intro('buddy make:rule')
      try {
        const result = scaffoldRule(name, { force: Boolean(options.force), dryRun: Boolean(options.dryRun) })
        if (options.dryRun) {
          process.stdout.write(`Would create ${relativeScaffoldPath(result.path)}\n\n${result.content}`)
        }
        else {
          log.success(`Created rule ${italic(result.name)} at ${relativeScaffoldPath(result.path)}`)
        }
        await outro(`Created your ${italic(result.name)} validation rule.`, { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to create validation rule:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('make:channel <name>', 'Create a new broadcasting channel authorizer in app/Broadcasting/')
    .option('--force', 'Overwrite an existing channel file', { default: false })
    .option('--dry-run', 'Preview the generated file without writing', { default: false })
    .example('buddy make:channel OrderChannel')
    .action(async (name: string, options: { force?: boolean, dryRun?: boolean }) => {
      const perf = await intro('buddy make:channel')
      try {
        const result = scaffoldChannel(name, { force: Boolean(options.force), dryRun: Boolean(options.dryRun) })
        if (options.dryRun) {
          process.stdout.write(`Would create ${relativeScaffoldPath(result.path)}\n\n${result.content}`)
        }
        else {
          log.success(`Created channel ${italic(result.name)} at ${relativeScaffoldPath(result.path)}`)
        }
        await outro(`Created your ${italic(result.name)} channel.`, { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to create channel:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('make:exception <name>', 'Create a new custom HttpError exception class in app/Exceptions/')
    .option('--status <code>', 'Default HTTP status code for this exception (default: 500)', { default: '500' })
    .option('--force', 'Overwrite an existing exception file', { default: false })
    .option('--dry-run', 'Preview the generated file without writing', { default: false })
    .example('buddy make:exception PaymentRequiredException --status 402')
    .action(async (name: string, options: { status?: string | number, force?: boolean, dryRun?: boolean }) => {
      const perf = await intro('buddy make:exception')
      try {
        const result = scaffoldException(name, {
          status: options.status,
          force: Boolean(options.force),
          dryRun: Boolean(options.dryRun),
        })
        if (options.dryRun) {
          process.stdout.write(`Would create ${relativeScaffoldPath(result.path)}\n\n${result.content}`)
        }
        else {
          log.success(`Created exception ${italic(result.name)} at ${relativeScaffoldPath(result.path)}`)
        }
        await outro(`Created your ${italic(result.name)} exception.`, { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to create exception:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('make:enum <name>', 'Create a new backed TypeScript enum in app/Enums/')
    .option('--backed <type>', 'Backing primitive type: string (default), int, or number', { default: 'string' })
    .option('--force', 'Overwrite an existing enum file', { default: false })
    .option('--dry-run', 'Preview the generated file without writing', { default: false })
    .example('buddy make:enum OrderStatus')
    .example('buddy make:enum Priority --backed int')
    .action(async (name: string, options: { backed?: string, force?: boolean, dryRun?: boolean }) => {
      const perf = await intro('buddy make:enum')
      try {
        const result = scaffoldEnum(name, {
          backed: options.backed,
          force: Boolean(options.force),
          dryRun: Boolean(options.dryRun),
        })
        if (options.dryRun) {
          process.stdout.write(`Would create ${relativeScaffoldPath(result.path)}\n\n${result.content}`)
        }
        else {
          log.success(`Created enum ${italic(result.name)} at ${relativeScaffoldPath(result.path)}`)
        }
        await outro(`Created your ${italic(result.name)} enum.`, { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to create enum:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('make:cast <name>', 'Create a new CastsAttributes value-object caster in app/Casts/')
    .option('--force', 'Overwrite an existing cast file', { default: false })
    .option('--dry-run', 'Preview the generated file without writing', { default: false })
    .example('buddy make:cast MoneyCast')
    .action(async (name: string, options: { force?: boolean, dryRun?: boolean }) => {
      const perf = await intro('buddy make:cast')
      try {
        const result = scaffoldCast(name, { force: Boolean(options.force), dryRun: Boolean(options.dryRun) })
        if (options.dryRun) {
          process.stdout.write(`Would create ${relativeScaffoldPath(result.path)}\n\n${result.content}`)
        }
        else {
          log.success(`Created cast ${italic(result.name)} at ${relativeScaffoldPath(result.path)}`)
        }
        await outro(`Created your ${italic(result.name)} cast.`, { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to create cast:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  onUnknownSubcommand(buddy, "make")
}

// function hasNoOptions(options: MakeOptions) {
//   return !options.component && !options.page && !options.function && !options.language && !options.database && !options.migration && !options.notification && !options.stack
// }
