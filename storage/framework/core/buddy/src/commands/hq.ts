import type { CLI, HqServicesConfig } from '@stacksjs/types'
import type { HqCliDeps } from '../hq'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { defineCommand } from '@stacksjs/cli'
import { HQ_SERVICE_NAMES, hqEnvFile, resolveHqServices, runHqConnect, runHqRouteSync, runHqStatus, runSupportDoctor } from '../hq'
import { buildHqDeepLink, findInstalledDesktopApp, HQ_DESKTOP_APPS, HQ_DESKTOP_SERVICES, hqDesktopRegistryPath, isHqDesktopService, recordHqDesktopProfile, syncProjectHqProfiles } from '../hq-desktop'
import { runSupportVerification } from '../support-verification'
import { runSupportDocsSync, selectSupportDocuments } from '../support-documentation'
import { runSupportImport } from '../support-import'
import { installSupportMessenger, installSupportSdk } from '../support-installation'
import { version as frameworkVersion } from '../../package.json'

/**
 * `buddy hq:connect` and `buddy hq:status`.
 *
 * The HQ services are separate products: each has its own account, keys, plan
 * and subscription. Connecting is therefore one approval per service, in that
 * service, and this file only wires the terminal, the browser and `.env` to
 * the logic in `../hq`.
 */

async function hqConfig(): Promise<{ config: HqServicesConfig, app: string }> {
  const { config, overridesReady } = await import('@stacksjs/config')
  // Before the app's own config files are layered in, a read answers the
  // framework defaults with no error at all.
  await overridesReady.catch(() => {})
  // The HQ entries sit beside every other service in config/services.ts.
  return { config: config.services ?? {}, app: String(config.app?.name || 'app') }
}

function browserCommand(url: string): string[] {
  if (process.platform === 'darwin')
    return ['open', url]
  if (process.platform === 'win32')
    return ['cmd', '/c', 'start', '', url]
  return ['xdg-open', url]
}

function openBrowser(url: string): void {
  if (!process.stdout.isTTY || process.env.CI)
    return
  Bun.spawn(browserCommand(url), { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }).unref()
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted)
      return resolve()
    const done = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

/**
 * Write entries to the app's `.env`, or to `.env.<environment>` when one is
 * named, and only there.
 *
 * A file that already encrypts its values gets these encrypted too; a plain
 * file stays plain, because encrypting one value would start a keypair the
 * rest of the file does not use. Nothing here prints: `setEnv` answers a
 * summary that names the key, and it is dropped rather than shown.
 *
 * An environment's file that does not exist yet is the one exception: it is
 * created encrypted. `.env` is ignored by git and `.env.production` is not, so
 * a new one written plain would be a file of keys waiting to be committed.
 */
export async function writeEnvEntries(entries: Record<string, string>, directory: string, environment?: string): Promise<void> {
  const { envHasCiphertext, setEnv } = await import('@stacksjs/env')
  const name = environment ? hqEnvFile(environment) : '.env'
  const file = join(directory, name)
  const exists = existsSync(file)
  const content = exists ? readFileSync(file, 'utf8') : ''
  const deployed = name !== '.env'
  const plain = deployed && !exists ? false : !envHasCiphertext(content)

  for (const [key, value] of Object.entries(entries)) {
    const result = setEnv(key, value, { cwd: directory, plain, ...(deployed ? { file: name } : {}) })
    if (!result.success)
      throw new Error(result.error ?? `could not set ${key}`)
    // The running process reads the new value too, so a later step in the
    // same command does not see the old one. Only from `.env`: another
    // environment's file is not this process's environment.
    if (!deployed)
      process.env[key] = value
  }
}

function deps(signal?: AbortSignal, root?: string): HqCliDeps {
  return {
    fetch: (input, init) => fetch(input, init),
    print: line => console.log(line),
    open: openBrowser,
    sleep,
    now: () => Date.now(),
    writeEnv: async (entries, environment) => {
      const { projectPath } = await import('@stacksjs/path')
      await writeEnvEntries(entries, projectPath(), environment)
    },
    envFileExists: file => root !== undefined && existsSync(join(root, file)),
    // Sync read-only credentials to the native HQ desktop apps, and configure
    // CommsHQ's sending domain once connected.
    afterConnect: async (service, url, grant) => {
      if (isHqDesktopService(service) && grant.readKey) {
        const { config, overridesReady } = await import('@stacksjs/config')
        await overridesReady.catch(() => {})
        recordHqDesktopProfile({
          service,
          name: grant.project?.name || String(config.app?.name || 'app'),
          url,
          readKey: grant.readKey,
          project: grant.project?.id || undefined,
        })
      }
      if (service !== 'commshq' || !grant.ingestKey)
        return
      const { config, overridesReady } = await import('@stacksjs/config')
      await overridesReady.catch(() => {})
      const { setUpSendingDomainForApp } = await import('../commshq-domain-run')
      await setUpSendingDomainForApp({
        url,
        key: grant.ingestKey,
        mailFrom: process.env.MAIL_FROM_ADDRESS,
        appUrl: String(config.app?.url || ''),
        print: line => console.log(line),
      })
    },
    signal,
  }
}

function connectCommand(supportOnly = false) {
  return defineCommand({
    name: supportOnly ? 'support:install' : 'hq:connect [...services]',
    description: supportOnly ? 'Install the HQ Support SDK and connect a project' : 'Connect this app to HQ services (BugHQ and LogHQ by default) and write their keys to .env',
    options: {
      '--env <environment>': 'Also write the keys to .env.<environment>, the file a deploy to that environment reads (production, staging)',
      '--no-open': 'Print the approve link without opening the browser',
      '--bundle': { description: 'Select the Stacks bundle email check on the first approval page', default: false },
      '--no-verify': 'Skip service read checks and test log/error delivery',
      '--timeout <seconds>': { description: 'How long to wait for each approval', default: 600 },
      '--messenger': { description: 'Explicitly mount the identified HQ.support messenger in the app layout', default: false },
      '--layout <path>': 'App-local stx layout to mount the opt-in messenger in',
      ...(supportOnly ? {
        '--sdk-only': 'Install the published HQ Support SDK without connecting a project',
        '--sdk-version <version>': 'Install this exact published HQ Support SDK version',
      } : {}),
    },
    examples: supportOnly ? ['buddy support:install', 'buddy support:install --no-open', 'buddy support:install --env production', 'buddy support:install --sdk-only', 'buddy support:install --sdk-only --sdk-version 0.75.701'] : [
      'buddy hq:connect',
      'buddy hq:connect loghq',
      'buddy hq:connect bughq --bundle',
      'buddy hq:connect bughq loghq --no-open',
      'buddy hq:connect bughq loghq --env production',
      'buddy hq:connect mapshq',
    ],
    handle: async (options, ...args) => {
      // clapp hands a variadic argument over as one array.
      const requested = (args as unknown[]).flat().filter((value): value is string => typeof value === 'string')
      const resolved = resolveHqServices(supportOnly ? ['supporthq'] : requested)
      if ('error' in resolved) {
        console.error(resolved.error)
        process.exit(1)
      }

      const flags = options as { env?: string, open?: boolean, bundle?: boolean, verify?: boolean, timeout?: number | string, messenger?: boolean, layout?: string, sdkOnly?: boolean, 'sdk-only'?: boolean, sdkVersion?: string }
      const sdkOnly = supportOnly && (flags.sdkOnly || flags['sdk-only'])
      const sdkVersion = flags.sdkVersion
      if (sdkVersion !== undefined && !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/.test(sdkVersion)) {
        console.error('Use an exact published SDK version with --sdk-version, such as 0.75.701.')
        process.exitCode = 1
        return
      }
      if (sdkOnly && flags.messenger) {
        console.error('Use --sdk-only for the SDK alone, or --messenger to connect and mount the Messenger.')
        process.exitCode = 1
        return
      }
      const installSdk = async (directory: string, signal?: AbortSignal) => {
        const pantry = existsSync(join(directory, 'pantry.lock'))
          ? Bun.which(join(directory, 'pantry/.bin/pantry')) ?? Bun.which('pantry')
          : null
        const runInstall = async (cwd: string, args: string[]) => {
          const child = Bun.spawn(args, { cwd, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', signal })
          return await child.exited === 0
        }
        return installSupportSdk(directory, frameworkVersion, {
          print: line => console.log(line),
          install: (cwd, args) => runInstall(cwd, [process.execPath, ...args]),
          installPantry: pantry ? async (cwd) => {
            const { chooseInstaller } = await import('../unvendor-rewrite')
            const [, ...args] = chooseInstaller(cwd, 'pantry')
            return runInstall(cwd, [pantry, ...args, '--ignore-scripts'])
          } : undefined,
        }, sdkVersion)
      }
      if (sdkOnly) {
        const { projectPath } = await import('@stacksjs/path')
        process.exitCode = await installSdk(projectPath()) ? 0 : 1
        return
      }
      const environment = typeof flags.env === 'string' && flags.env.trim() ? flags.env.trim() : undefined
      if (environment) {
        try {
          hqEnvFile(environment)
        }
        catch (error) {
          console.error(error instanceof Error ? error.message : 'Use an environment name with --env, such as production.')
          process.exitCode = 1
          return
        }
      }
      const seconds = Number(flags.timeout)
      const { config, app } = await hqConfig()
      const { projectPath: appPath } = await import('@stacksjs/path')

      // Ctrl+C stops the wait cleanly: nothing is written for the service that
      // was still pending, and what was already connected is reported.
      const controller = new AbortController()
      const cancel = (): void => controller.abort()
      process.once('SIGINT', cancel)

      try {
        const result = await runHqConnect(resolved.services, config, {
          app,
          environment,
          open: flags.open !== false,
          bundle: flags.bundle === true,
          verify: flags.verify !== false,
          timeoutMs: (Number.isFinite(seconds) && seconds > 0 ? seconds : 600) * 1000,
          routes: routeSyncInput,
        }, deps(controller.signal, appPath()))
        const supportConnected = result.outcomes.some(outcome => outcome.service === 'supporthq' && outcome.status === 'connected')
        if (supportConnected && !controller.signal.aborted) {
          const { projectPath } = await import('@stacksjs/path')
          if (!await installSdk(projectPath(), controller.signal)) {
            process.exitCode = controller.signal.aborted ? 130 : 1
            return
          }
        }
        if (result.ok && flags.messenger && supportConnected && !controller.signal.aborted) {
          const { projectPath, frameworkPath } = await import('@stacksjs/path')
          const { config: fullConfig, overridesReady } = await import('@stacksjs/config')
          await overridesReady.catch(() => {})
          const installed = await installSupportMessenger({ ...config, supporthq: { ...config.supporthq!, key: process.env.SUPPORTHQ_KEY || config.supporthq?.key, project: process.env.SUPPORTHQ_PROJECT_ID || config.supporthq?.project } }, {
            directory: projectPath(), origin: String(fullConfig.app.url || ''), frameworkVersion,
            componentSource: await Bun.file(frameworkPath('defaults/resources/components/HqSupport.stx')).text(), layout: flags.layout,
          }, deps(controller.signal))
          if (!installed) { process.exitCode = 1; return }
        }
        process.exit(controller.signal.aborted ? 130 : result.ok && (!supportOnly || supportConnected) ? 0 : 1)
      }
      finally {
        process.off('SIGINT', cancel)
      }
    },
  })
}

/** The app's address and its routes, collected for StatusHQ. */
async function routeSyncInput(): Promise<{ baseUrl: string, manifest: Awaited<ReturnType<typeof import('../hq-routes').collectRouteManifest>> }> {
  const { collectRouteManifest, readProductionRouteContext } = await import('../hq-routes')
  const context = await readProductionRouteContext()
  return { baseUrl: context.baseUrl, manifest: await collectRouteManifest(context.env) }
}

const sync = defineCommand({
  name: 'hq:sync',
  description: 'Send this app\'s routes to StatusHQ, which checks each one',
  options: {
    '--dry-run': { description: 'Show what would be checked and what is left out, and send nothing', default: false },
  },
  examples: ['buddy hq:sync', 'buddy hq:sync --dry-run'],
  handle: async (options) => {
    const { config, app } = await hqConfig()
    const input = await routeSyncInput()
    if ((options as { dryRun?: boolean }).dryRun) {
      const { print } = deps()
      const { summarizeRouteManifest } = await import('@stacksjs/hq/route-manifest')
      const counts = summarizeRouteManifest(input.manifest)
      print(`${counts.total} route check(s) for ${input.baseUrl || 'an app with no APP_URL'}: ${counts.page} page(s), ${counts.public} public, ${counts.guard} behind auth, ${counts.validation} validated.`)
      for (const check of input.manifest.checks)
        print(`  ${check.kind.padEnd(10)} ${check.id}  expects ${check.expect.join(' or ')}`)
      if (input.manifest.skipped.length) {
        print(`${input.manifest.skipped.length} left out:`)
        for (const route of input.manifest.skipped)
          print(`  ${route.method} ${route.path}: ${route.reason}`)
      }
      print('Nothing was sent.')
      process.exit(0)
    }
    const ok = await runHqRouteSync(config, { name: app }, input, deps())
    process.exit(ok ? 0 : 1)
  },
})

const connect = connectCommand()
const install = connectCommand(true)

const doctor = defineCommand({
  name: 'support:doctor',
  description: 'Check HQ.support configuration and read access without creating a conversation',
  handle: async () => {
    const { config } = await hqConfig()
    const { config: fullConfig, overridesReady } = await import('@stacksjs/config')
    await overridesReady.catch(() => {})
    const result = await runSupportDoctor(config, deps(), { origin: fullConfig.app.url })
    process.exit(result.ok ? 0 : 1)
  },
})

const status = defineCommand({
  name: 'hq:status [...services]',
  description: 'Show usage against the allowance of each connected HQ service',
  examples: ['buddy hq:status'],
  handle: async (...args) => {
    const { config } = await hqConfig()
    const requested = (args as unknown[]).flat().filter((value): value is string => typeof value === 'string')
    const resolved = resolveHqServices(requested, HQ_SERVICE_NAMES)
    if ('error' in resolved) { console.error(resolved.error); process.exitCode = 1; return }
    await runHqStatus(config, deps(), resolved.services)
    process.exit(0)
  },
})

const syncDocs = defineCommand({
  name: 'support:sync-docs [...files]',
  description: 'Synchronize explicitly selected Markdown documents as private draft support knowledge',
  options: {
    '--dry-run': { description: 'Show selected sources without sending content', default: false },
    '--public': { description: 'Explicitly make selected articles customer-visible', default: false },
    '--publish': { description: 'Publish selected articles instead of keeping drafts', default: false },
    '--locale <locale>': { description: 'Knowledge locale', default: 'en' },
  },
  examples: ['buddy support:sync-docs docs/getting-started.md --dry-run', 'buddy support:sync-docs docs/getting-started.md --public --publish'],
  async handle(options, ...args) {
    try {
      const { projectPath } = await import('@stacksjs/path')
      const files = (args as unknown[]).flat().filter((value): value is string => typeof value === 'string')
      const documents = await selectSupportDocuments(projectPath(), files, options)
      const { config } = await hqConfig()
      const ok = await runSupportDocsSync(config, documents, options, { fetch: (input, init) => fetch(input, init), print: line => console.log(line) })
      process.exitCode = ok ? 0 : 1
    }
    catch (error) {
      const detail = error instanceof Error && error.message ? ` (${error.message})` : ''
      console.error(`Select one to twenty Markdown files inside this app, each up to 100 KB.${detail} No data was sent.`)
      process.exitCode = 1
    }
  },
})

const verify = defineCommand({
  name: 'support:verify <origin>',
  description: 'Publish a Stacks deployment challenge and confirm the permanent HQ.support free tier',
  options: { '--confirm': { description: 'Confirm the public challenge after deployment', default: false } },
  examples: ['buddy support:verify https://my-app.example', 'buddy support:verify https://my-app.example --confirm'],
  async handle(options, origin) {
    const { config } = await hqConfig()
    const { projectPath } = await import('@stacksjs/path')
    const statePath = projectPath('storage/framework/runtime/support-verification.json')
    const ok = await runSupportVerification(config, String(origin || ''), { confirm: options.confirm, frameworkVersion }, {
      fetch: (input, init) => fetch(input, init), print: line => console.log(line),
      writeDocument: async document => { await Bun.write(projectPath('public/.well-known/hq-support'), JSON.stringify(document)) },
      readState: async () => { try { return await Bun.file(statePath).json() } catch { return null } },
      writeState: async state => { await Bun.write(statePath, JSON.stringify(state)) },
    })
    process.exitCode = ok ? 0 : 1
  },
})

const importSupport = defineCommand({
  name: 'support:import <provider> [file]',
  description: 'Preview or resume a private Intercom migration using the connected support project',
  options: {
    '--dry-run': { description: 'Run the server compatibility rehearsal without importing data', default: false },
    '--resume <id>': 'Resume a saved migration run',
    '--status <id>': 'Read counts and status without reading customer transcripts',
  },
  examples: ['buddy support:import intercom export.json --dry-run', 'buddy support:import intercom export.json', 'buddy support:import intercom --resume 1'],
  async handle(options, provider, file) {
    if (provider !== 'intercom') { console.error('The supported migration provider is intercom.'); process.exitCode = 1; return }
    const { config } = await hqConfig()
    const ok = await runSupportImport(config, { file: typeof file === 'string' ? file : undefined, ...options }, { fetch: (input, init) => fetch(input, init), print: line => console.log(line) })
    process.exitCode = ok ? 0 : 1
  },
})

const openDesktop = defineCommand({
  name: 'hq:open [service]',
  description: 'Sync this app\'s HQ profiles to desktop apps and open a native HQ dashboard (or web fallback)',
  options: {
    '--sync': { description: 'Sync read-only profiles to ~/.config/stacks/hq-desktop.json without launching', default: false },
    '--web': { description: 'Open the web dashboard instead of the native desktop app', default: false },
  },
  examples: ['buddy hq:open statushq', 'buddy hq:open loghq', 'buddy hq:open --sync'],
  handle: async (options, serviceArg) => {
    const flags = options as { sync?: boolean, web?: boolean }
    const { config, app } = await hqConfig()
    const synced = syncProjectHqProfiles(config, app)

    if (flags.sync || !serviceArg) {
      if (synced.length === 0) {
        console.log('No connected HQ read keys found in this app. Run `buddy hq:connect` first.')
      }
      else {
        console.log(`Synced ${synced.length} HQ desktop profile(s) to ${hqDesktopRegistryPath()}:`)
        for (const p of synced)
          console.log(`  ${HQ_DESKTOP_APPS[p.service].appName.padEnd(12)} ${p.name} (${p.url})`)
      }
      if (!serviceArg)
        process.exit(0)
    }

    const requested = String(serviceArg || '').toLowerCase()
    if (!isHqDesktopService(requested)) {
      console.error(`Unknown desktop HQ service ${JSON.stringify(serviceArg)}. Available: ${HQ_DESKTOP_SERVICES.join(', ')}.`)
      process.exit(1)
    }

    const profile = synced.find(p => p.service === requested)
    const info = HQ_DESKTOP_APPS[requested]
    const webUrl = `${profile?.url || info.defaultUrl}${info.dashboardPath}`

    if (flags.web) {
      console.log(`Opening ${info.appName} web dashboard: ${webUrl}`)
      openBrowser(webUrl)
      process.exit(0)
    }

    const deepLink = buildHqDeepLink(requested, profile)
    const installedApp = findInstalledDesktopApp(requested)
    if (installedApp && process.platform === 'darwin') {
      console.log(`Opening ${info.appName} desktop app (${installedApp})...`)
      Bun.spawn(['open', '-a', installedApp, deepLink], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }).unref()
      process.exit(0)
    }

    console.log(`${info.appName}.app not found in /Applications; opening web dashboard (${webUrl}).`)
    openBrowser(webUrl)
    process.exit(0)
  },
})

export function hq(buddy: CLI): void {
  connect(buddy)
  sync(buddy)
  status(buddy)
  openDesktop(buddy)
  install(buddy)
  doctor(buddy)
  verify(buddy)
  syncDocs(buddy)
  importSupport(buddy)
}
