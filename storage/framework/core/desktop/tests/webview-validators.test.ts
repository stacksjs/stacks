/**
 * Compiled desktop apps bundle and register custom validators (`app/Validators/*`,
 * framework defaults) and validator alias registries (`Validators.ts`) so
 * `Action.validations` resolves them without the source tree on disk
 * (stacksjs/stacks#3768).
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { appBundleFiles } from '../../actions/src/build/macos-native'
import { renderAgentEntry } from '../src/agent-launcher'
import { renderWebviewEntry } from '../src/webview-launcher'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

describe('desktop validator bundling (stacksjs/stacks#3768)', () => {
  test('renderWebviewEntry and renderAgentEntry emit static validator and alias loaders', () => {
    const manifest = {
      appName: 'ValApp',
      appId: 'org.stacksjs.valapp',
      version: '0.1.0',
      runtime: '/bin/craft',
      window: { title: 'ValApp', width: 800, height: 600 },
    }
    const bundle = {
      routes: [{ file: '/p/routes/api.ts', prefix: '/api' }],
      actions: { 'Actions/QueueAction': '/p/app/Actions/QueueAction.ts' },
      middleware: { Auth: '/p/app/Middleware/Auth.ts' },
      middlewareAliases: [
        '/p/storage/framework/defaults/app/Middleware.ts',
        '/p/app/Middleware.ts',
      ],
      validators: {
        'IsoDate': '/p/storage/framework/defaults/app/Validators/IsoDate.ts',
        'Postline/ChannelHandle': '/p/app/Validators/Postline/ChannelHandle.ts',
      },
      validatorAliases: [
        '/p/storage/framework/defaults/app/Validators.ts',
        '/p/app/Validators.ts',
      ],
    }

    const webviewEntry = renderWebviewEntry({ manifest, launcherModule: '@stacksjs/desktop-build', ...bundle })
    expect(webviewEntry).toContain('middlewareAliases: [')
    expect(webviewEntry).toContain('() => import("/p/storage/framework/defaults/app/Middleware.ts"),')
    expect(webviewEntry).toContain('() => import("/p/app/Middleware.ts"),')
    expect(webviewEntry).toContain('validators: {')
    expect(webviewEntry).toContain('"IsoDate": () => import("/p/storage/framework/defaults/app/Validators/IsoDate.ts"),')
    expect(webviewEntry).toContain('"Postline/ChannelHandle": () => import("/p/app/Validators/Postline/ChannelHandle.ts"),')
    expect(webviewEntry).toContain('validatorAliases: [')
    expect(webviewEntry).toContain('() => import("/p/storage/framework/defaults/app/Validators.ts"),')
    expect(webviewEntry).toContain('() => import("/p/app/Validators.ts"),')

    const agentEntry = renderAgentEntry({ launcherModule: '@stacksjs/desktop-build', ...bundle })
    expect(agentEntry).toContain('middlewareAliases: [')
    expect(agentEntry).toContain('() => import("/p/app/Middleware.ts"),')
    expect(agentEntry).toContain('validators: {')
    expect(agentEntry).toContain('"Postline/ChannelHandle": () => import("/p/app/Validators/Postline/ChannelHandle.ts"),')
    expect(agentEntry).toContain('validatorAliases: [')
    expect(agentEntry).toContain('() => import("/p/app/Validators.ts"),')
  })

  test('compiled webview agent resolves built-in validators, app validators, and aliases outside the project root', async () => {
    const projectRoot = makeTempDir('stacks-desktop-validators-proj-')
    const buildDir = makeTempDir('stacks-desktop-validators-out-')
    const outsideCwd = makeTempDir('stacks-desktop-validators-cwd-')
    const workspaceHome = makeTempDir('stacks-desktop-validators-home-')

    const put = (relPath: string, content: string): void => {
      const fullPath = join(projectRoot, relPath)
      mkdirSync(dirname(fullPath), { recursive: true })
      writeFileSync(fullPath, content)
    }

    // Copy real framework default validators and alias registry into the fixture project.
    const defaultsValidatorsSrc = join(import.meta.dir, '../../../defaults/app/Validators')
    const defaultsAliasesSrc = join(import.meta.dir, '../../../defaults/app/Validators.ts')
    mkdirSync(join(projectRoot, 'storage/framework/defaults/app/Validators'), { recursive: true })
    for (const file of ['IsoDate.ts', 'Unique.ts', 'Exists.ts'])
      copyFileSync(join(defaultsValidatorsSrc, file), join(projectRoot, 'storage/framework/defaults/app/Validators', file))
    copyFileSync(defaultsAliasesSrc, join(projectRoot, 'storage/framework/defaults/app/Validators.ts'))

    // App-defined nested validator + app alias registry (overriding/extending defaults).
    put('app/Validators/Postline/ChannelHandle.ts', `
      import { defineValidator } from '@stacksjs/validation'
      export default defineValidator<string>({
        name: 'ChannelHandle',
        message: 'Must start with @ followed by letters, digits, or underscores.',
        validate: value => typeof value === 'string' && /^@[a-z0-9_]+$/i.test(value),
      })
    `)
    put('app/Validators.ts', `
      export default {
        'channel-handle': 'Postline/ChannelHandle',
      } as const
    `)

    // Action using built-in parameterized validator, default aliases, user alias, and bare nested basename.
    put('app/Actions/QueueListAction.ts', `
      export default {
        name: 'QueueListAction',
        validations: {
          since: 'IsoDate:2020-01-01,2030-12-31',
          publishedOn: 'iso-date',
          handle: 'channel-handle',
          bareHandle: 'ChannelHandle',
          slug: 'Unique:posts,slug',
          teamId: 'exists:teams,id',
        },
        async handle(request: { all: () => Record<string, unknown> }) {
          return Response.json({ ok: true, input: request.all() })
        },
      }
    `)
    put('app/Routes.ts', `export default { api: 'api' }\n`)
    put('app/Middleware/Csrf.ts', `export default { async handle() {} }\n`)
    put('routes/api.ts', `
      import { route } from '@stacksjs/router'
      route.post('/postline/queue', 'Actions/QueueListAction')
    `)

    // Agent module installs a deterministic in-memory DB rule runner for Unique/Exists.
    put('app/Desktop/Agent.ts', `
      import { Rule } from '@stacksjs/validation'
      Rule.useDatabaseRunner(async (query) => {
        if (query.kind === 'unique') return query.value === 'taken-slug'
        if (query.kind === 'exists') return String(query.value) === '42'
        return false
      })
      export default {}
    `)

    // Prepare hook chdirs into dataDir, mimicking Postline's app/Desktop/Prepare.ts.
    put('app/Desktop/Prepare.ts', `
      import { mkdirSync } from 'node:fs'
      import process from 'node:process'
      export default async function prepare(context: { dataDir: string }) {
        mkdirSync(context.dataDir, { recursive: true })
        process.chdir(context.dataDir)
      }
    `)

    const bundle = await appBundleFiles(projectRoot, [join(projectRoot, 'app/Desktop/Agent.ts')])
    expect(Object.keys(bundle.validators)).toEqual(['Exists', 'IsoDate', 'Postline/ChannelHandle', 'Unique'])
    expect(bundle.validatorAliases).toHaveLength(2)

    const launcher = join(import.meta.dir, '../src/webview-launcher.ts')
    const agentModule = join(import.meta.dir, '../src/webview-agent.ts')
    const shim = join(buildDir, 'test-launcher.ts')
    writeFileSync(shim, `
      import { runWebviewApp as launch } from ${JSON.stringify(launcher)}
      import { desktopAppPaths } from ${JSON.stringify(agentModule)}

      export function runWebviewApp(options: Parameters<typeof launch>[0]) {
        const paths = desktopAppPaths('ValidatorFixture', {
          platform: process.platform,
          home: process.env.FIXTURE_HOME!,
          env: {},
        })
        return launch({
          ...options,
          paths,
          argv: [],
          logWhenDetached: false,
          spawn: (command) => {
            const url = command[command.indexOf('--url') + 1]!
            return {
              exited: (async () => {
                const trade = await fetch(url, { redirect: 'manual' })
                const cookie = (trade.headers.get('set-cookie') ?? '').split(';')[0]!
                const origin = new URL(url).origin

                const validRes = await fetch(origin + '/api/postline/queue', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json', cookie },
                  body: JSON.stringify({
                    since: '2026-12-28',
                    publishedOn: '2026-12-28',
                    handle: '@postline',
                    bareHandle: '@stacks_js',
                    slug: 'fresh-slug',
                    teamId: '42',
                  }),
                })
                const validBody = await validRes.json()

                const invalidRes = await fetch(origin + '/api/postline/queue', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json', cookie },
                  body: JSON.stringify({
                    since: '2019-01-01',
                    publishedOn: '2025-02-29',
                    handle: 'missing-at',
                    bareHandle: 'bad handle!',
                    slug: 'taken-slug',
                    teamId: '999',
                  }),
                })
                const invalidBody = await invalidRes.json()

                console.log('TEST_RESULT=' + JSON.stringify({
                  cwd: process.cwd(),
                  validStatus: validRes.status,
                  validBody,
                  invalidStatus: invalidRes.status,
                  invalidBody,
                }))
                return 0
              })(),
              kill: () => {},
            }
          },
        })
      }
    `)

    const entry = join(buildDir, 'entry.ts')
    const binary = join(buildDir, process.platform === 'win32' ? 'validator-agent.exe' : 'validator-agent')
    writeFileSync(entry, renderWebviewEntry({
      manifest: {
        appName: 'ValidatorFixture',
        appId: 'org.stacksjs.validatorfixture',
        version: '0.1.0',
        runtime: process.execPath,
        window: { title: 'ValidatorFixture', width: 800, height: 600 },
      },
      launcherModule: shim,
      agentEntry: join(projectRoot, 'app/Desktop/Agent.ts'),
      prepareEntry: join(projectRoot, 'app/Desktop/Prepare.ts'),
      ...bundle,
    }))

    const compiled = Bun.spawn([
      process.execPath,
      'build',
      '--compile',
      '--no-compile-autoload-bunfig',
      '--no-compile-autoload-dotenv',
      '--tsconfig-override',
      join(import.meta.dir, '../../../tsconfig.framework.json'),
      '--outfile',
      binary,
      entry,
    ], {
      cwd: projectRoot,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [compileCode, compileErr] = await Promise.all([compiled.exited, new Response(compiled.stderr).text()])
    expect(compileCode, compileErr).toBe(0)

    // Remove the source tree completely so nothing can be discovered off disk at runtime.
    rmSync(projectRoot, { recursive: true, force: true })

    const run = Bun.spawn([binary], {
      cwd: outsideCwd,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: workspaceHome,
        FIXTURE_HOME: workspaceHome,
        SKIP_CONFIG_VALIDATION: 'true',
        SKIP_CONFIG_LOADING: 'true',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(run.stdout).text(),
      new Response(run.stderr).text(),
      run.exited,
    ])
    const combined = `${stdout}\n${stderr}`
    expect(exitCode, combined).toBe(0)
    expect(combined).not.toContain('Unknown custom validator')

    const parsed = JSON.parse(stdout.match(/TEST_RESULT=(.*)/)?.[1] ?? '{}') as {
      cwd: string
      validStatus: number
      validBody: { ok?: boolean }
      invalidStatus: number
      invalidBody: { errors?: Record<string, string[]> }
    }
    expect(parsed.validStatus, combined).toBe(200)
    expect(parsed.validBody.ok).toBe(true)
    expect(parsed.invalidStatus, combined).toBe(422)
    expect(Object.keys(parsed.invalidBody.errors ?? {}).sort()).toEqual([
      'bareHandle',
      'handle',
      'publishedOn',
      'since',
      'slug',
      'teamId',
    ])
  }, 60_000)
})
