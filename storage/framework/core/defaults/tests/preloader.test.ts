import { afterEach, describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { belongsToThisProject, findStacksScopeDirs, isProtectedGlobal } from '../../../defaults/resources/plugins/preloader'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

describe('default preloader', () => {
  it('keeps repository documentation and releases independent of the application runtime', async () => {
    const tempDir = await mkdtemp(resolve(tmpdir(), 'stacks-preloader-docs-'))
    tempDirs.push(tempDir)
    // Fast commands still load encrypted configuration and runtime paths.
    // Supply those real source graphs while leaving application packages absent.
    for (const [source, destination] of [
      ['../../../defaults/resources/plugins', 'storage/framework/defaults/resources/plugins'],
      ['../../env/src', 'storage/framework/core/env/src'],
      ['../../path/src', 'storage/framework/core/path/src'],
    ]) {
      await mkdir(resolve(tempDir, destination!), { recursive: true })
      for (const file of (await readdir(resolve(import.meta.dir, source!))).filter(file => file.endsWith('.ts')))
        await Bun.write(resolve(tempDir, destination!, file), Bun.file(resolve(import.meta.dir, source!, file)))
    }
    await mkdir(resolve(tempDir, 'resources/functions'), { recursive: true })
    await Bun.write(resolve(tempDir, 'resources/functions/app-only.ts'), 'globalThis.__stacksAppRuntimeLoaded = true; export function appOnly() {}')
    await Bun.write(resolve(tempDir, '.env'), 'STACKS_REPOSITORY_TOOL_FIXTURE=loaded\n')
    const runner = resolve(tempDir, 'run.ts')
    await Bun.write(runner, `
      await import('./storage/framework/defaults/resources/plugins/preloader.ts')
      console.log(JSON.stringify({ envLoaded: process.env.STACKS_REPOSITORY_TOOL_FIXTURE, appRuntimeLoaded: Boolean(globalThis.__stacksAppRuntimeLoaded) }))
    `)

    for (const command of ['docs:native-skills', 'docs:buddy', 'docs:artifacts', 'release', 'release:patch']) {
      const child = Bun.spawn([process.execPath, '--no-install', '--no-env-file', runner, command], {
        cwd: tempDir,
        env: { PATH: process.env.PATH ?? '', HOME: tempDir, BUN_INSTALL_CACHE_DIR: resolve(tempDir, 'bun-cache') },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const stderr = await new Response(child.stderr).text()
      const stdout = await new Response(child.stdout).text()
      expect(await child.exited, command).toBe(0)
      expect(stderr, command).toBe('')
      expect(JSON.parse(stdout), command).toEqual({ envLoaded: 'loaded', appRuntimeLoaded: false })
    }

    // runAction launches a file, not `buddy release`: its argv starts with
    // flags (or is empty). Exercise those real source and published layouts.
    for (const entry of [
      'storage/framework/core/actions/src/release.ts',
      'storage/framework/core/actions/src/bump.ts',
      'storage/framework/core/actions/src/generate/lib-entries.ts',
      'node_modules/@stacksjs/actions/dist/release.js',
      'node_modules/@stacksjs/actions/dist/src/bump.js',
      'pantry/@stacksjs/actions/dist/generate/lib-entries.js',
      // An application script with the same basename still needs its globals.
      'app/Actions/release.ts',
    ]) {
      const entryPath = resolve(tempDir, entry)
      await mkdir(resolve(entryPath, '..'), { recursive: true })
      await Bun.write(entryPath, `
        console.log(JSON.stringify({ envLoaded: process.env.STACKS_REPOSITORY_TOOL_FIXTURE, appRuntimeLoaded: Boolean(globalThis.__stacksAppRuntimeLoaded) }))
      `)
      const child = Bun.spawn([process.execPath, '--no-install', '--no-env-file', '--preload', resolve(tempDir, 'storage/framework/defaults/resources/plugins/preloader.ts'), entryPath, '--bump', 'patch'], {
        cwd: tempDir,
        env: { PATH: process.env.PATH ?? '', HOME: tempDir, BUN_INSTALL_CACHE_DIR: resolve(tempDir, 'bun-cache') },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [stderr, stdout] = await Promise.all([new Response(child.stderr).text(), new Response(child.stdout).text()])
      expect(await child.exited, entry).toBe(0)
      expect(stderr, entry).toBe('')
      expect(JSON.parse(stdout), entry).toEqual({ envLoaded: 'loaded', appRuntimeLoaded: entry.startsWith('app/') })
    }
  })

  it('skips eager auto-imports for webview dev entrypoints and STACKS_DEV_SERVER=1 (stacksjs/stacks#3766)', async () => {
    const tempDir = await mkdtemp(resolve(tmpdir(), 'stacks-preloader-webview-'))
    tempDirs.push(tempDir)
    for (const [source, destination] of [
      ['../../../defaults/resources/plugins', 'storage/framework/defaults/resources/plugins'],
      ['../../env/src', 'storage/framework/core/env/src'],
      ['../../path/src', 'storage/framework/core/path/src'],
    ]) {
      await mkdir(resolve(tempDir, destination!), { recursive: true })
      for (const file of (await readdir(resolve(import.meta.dir, source!))).filter(file => file.endsWith('.ts')))
        await Bun.write(resolve(tempDir, destination!, file), Bun.file(resolve(import.meta.dir, source!, file)))
    }
    await mkdir(resolve(tempDir, 'resources/functions'), { recursive: true })
    await Bun.write(resolve(tempDir, 'resources/functions/app-only.ts'), 'globalThis.__stacksAppRuntimeLoaded = true; export function appOnly() {}')
    await Bun.write(resolve(tempDir, '.env'), 'STACKS_WEBVIEW_PRELOAD_FIXTURE=loaded\n')

    const preloadPath = resolve(tempDir, 'storage/framework/defaults/resources/plugins/preloader.ts')
    const cases = [
      { entry: 'storage/framework/desktop/webview/.build/dev-entry.ts', devServer: false, expectedAutoImports: false },
      { entry: 'app/Actions/check.ts', devServer: true, expectedAutoImports: false },
      { entry: 'app/Actions/check.ts', devServer: false, expectedAutoImports: true },
    ] as const

    for (const item of cases) {
      const entryPath = resolve(tempDir, item.entry)
      await mkdir(resolve(entryPath, '..'), { recursive: true })
      await Bun.write(entryPath, `
        console.log(JSON.stringify({ envLoaded: process.env.STACKS_WEBVIEW_PRELOAD_FIXTURE, appRuntimeLoaded: Boolean(globalThis.__stacksAppRuntimeLoaded) }))
      `)
      const child = Bun.spawn([process.execPath, '--no-install', '--no-env-file', '--preload', preloadPath, entryPath], {
        cwd: tempDir,
        env: {
          PATH: process.env.PATH ?? '',
          HOME: tempDir,
          BUN_INSTALL_CACHE_DIR: resolve(tempDir, 'bun-cache'),
          ...(item.devServer ? { STACKS_DEV_SERVER: '1' } : {}),
        },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [stderr, stdout, code] = await Promise.all([
        new Response(child.stderr).text(),
        new Response(child.stdout).text(),
        child.exited,
      ])
      expect(code, `${item.entry} (devServer=${item.devServer}): ${stderr}`).toBe(0)
      expect(stderr, item.entry).toBe('')
      expect(JSON.parse(stdout.trim()), `${item.entry} (devServer=${item.devServer})`).toEqual({
        envLoaded: 'loaded',
        appRuntimeLoaded: item.expectedAutoImports,
      })
    }
  })

  it('stays inert while a package postinstall script is running', async () => {
    const tempDir = await mkdtemp(resolve(tmpdir(), 'stacks-preloader-'))
    tempDirs.push(tempDir)

    const sourcePath = resolve(import.meta.dir, '../../../defaults/resources/plugins/preloader.ts')
    const isolatedPreloader = resolve(tempDir, 'preloader.ts')
    await Bun.write(isolatedPreloader, Bun.file(sourcePath))

    const child = Bun.spawn([process.execPath, isolatedPreloader], {
      cwd: tempDir,
      env: {
        ...process.env,
        npm_lifecycle_event: 'postinstall',
      },
      stderr: 'pipe',
      stdout: 'pipe',
    })

    const stderr = await new Response(child.stderr).text()
    expect(await child.exited).toBe(0)
    expect(stderr).toBe('')
  })

  it('loads without workspace packages being linked', async () => {
    const tempDir = await mkdtemp(resolve(tmpdir(), 'stacks-preloader-'))
    tempDirs.push(tempDir)

    const defaultsRoot = resolve(import.meta.dir, '../../../defaults')
    const envRoot = resolve(import.meta.dir, '../../env/src')
    const isolatedRunner = resolve(tempDir, 'run.ts')
    const isolatedPreloader = resolve(tempDir, 'storage/framework/defaults/resources/plugins/preloader.ts')
    const isolatedEnvRoot = resolve(tempDir, 'storage/framework/core/env/src')
    const isolatedPathRoot = resolve(tempDir, 'storage/framework/core/path/src')

    await mkdir(resolve(isolatedPreloader, '..'), { recursive: true })
    await mkdir(isolatedEnvRoot, { recursive: true })
    await mkdir(isolatedPathRoot, { recursive: true })
    await Promise.all([
      'resources/functions',
      'app/Models',
      'app/Jobs',
      'app/Controllers',
      'storage/framework/defaults/app/Models',
      'storage/framework/defaults/app/Controllers',
    ].map(path => mkdir(resolve(tempDir, path), { recursive: true })))
    // Every source file beside it, for the third time in this fixture and for
    // the same reason as `env` and `path` below: the plugins directory is a
    // source graph, not one entry. `preloader.ts` imports `./user-functions`,
    // and copying the entry alone left the isolated tree unable to resolve it.
    const pluginsSrc = resolve(defaultsRoot, 'resources/plugins')
    await Promise.all(
      (await readdir(pluginsSrc))
        .filter(file => file.endsWith('.ts'))
        .map(file => Bun.write(resolve(isolatedPreloader, '..', file), Bun.file(resolve(pluginsSrc, file)))),
    )
    // Like path below, env is a source graph, not a frozen three-file bundle.
    // Missing plaintext-env.ts made this fixture load a cached npm package
    // instead of the vendored source it was meant to exercise.
    await Promise.all(
      (await readdir(envRoot))
        .filter(file => file.endsWith('.ts'))
        .map(file => Bun.write(resolve(isolatedEnvRoot, file), Bun.file(resolve(envRoot, file)))),
    )
    // Every source file, not just `index.ts`. The package was one file when
    // this fixture was written; `index.ts` now imports `./project`, and copying
    // the entry alone left the isolated tree unable to resolve
    // `@stacksjs/path` at all. Copying the directory means the next split does
    // not break this test either.
    const pathSrc = resolve(import.meta.dir, '../../path/src')
    await Promise.all(
      (await readdir(pathSrc))
        .filter(file => file.endsWith('.ts'))
        .map(file => Bun.write(resolve(isolatedPathRoot, file), Bun.file(resolve(pathSrc, file)))),
    )
    await Bun.write(resolve(tempDir, '.env'), 'STACKS_PRELOADER_FIXTURE=vendored-source\n')
    await Bun.write(isolatedRunner, `
      import assert from 'node:assert/strict'
      await import('./storage/framework/defaults/resources/plugins/preloader.ts')
      assert.equal(process.env.STACKS_PRELOADER_FIXTURE, 'vendored-source')
    `)

    // A curated environment rather than the developer's. This test is about
    // whether the preloader resolves with nothing linked, and it asserts on
    // empty stdout/stderr, so inheriting the ambient environment made it
    // assert on whatever database the machine running it happened to have
    // configured: a local `DB_CONNECTION=postgres` is enough to put a
    // bun-query-builder dialect warning on stderr and fail a test that has
    // nothing to do with databases.
    // No automatic npm fallback and no native dotenv loading: the vendored
    // preloader must load the fixture env itself, without a global cache.
    const child = Bun.spawn([process.execPath, '--no-install', '--no-env-file', isolatedRunner], {
      cwd: tempDir,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? tempDir,
        BUN_INSTALL_CACHE_DIR: resolve(tempDir, 'bun-cache'),
        // Passed through deliberately. Code in this graph gates on it, and a
        // child that believes it is interactive can sit on a prompt instead of
        // exiting, which reads as a hang rather than a failure.
        ...(process.env.CI ? { CI: process.env.CI } : {}),
      },
      stderr: 'pipe',
      stdout: 'pipe',
    })

    const [stderr, stdout] = await Promise.all([
      new Response(child.stderr).text(),
      new Response(child.stdout).text(),
    ])
    expect(stderr).toBe('')
    expect(stdout).toBe('')
    expect(await child.exited).toBe(0)
  })
})

// Auto-imports write framework exports onto globalThis. A name the runtime
// already owns must survive that: `@stacksjs/queue` exports a queue `Worker`,
// and it replaced Bun's Web Worker in every Stacks process, so `new Worker(url)`
// built a queue worker. stx's image warm-up failed silently on it and an app's
// own highlighter worker broke. `reportError` from `@stacksjs/validation` was
// overwriting the web `reportError` the same way.
describe('auto-imports leave host globals alone', () => {
  it('protects whatever the runtime defined, not only a hand-kept list', () => {
    expect(isProtectedGlobal('Worker')).toBeTrue()
    expect(isProtectedGlobal('reportError')).toBeTrue()
    expect(isProtectedGlobal('structuredClone')).toBeTrue()
    expect(isProtectedGlobal('EventTarget')).toBeTrue()
  })

  it('still protects reserved names the runtime does not define', () => {
    expect(isProtectedGlobal('window', new Set())).toBeTrue()
    expect(isProtectedGlobal('Deno', new Set())).toBeTrue()
  })

  it('lets framework names through', () => {
    expect(isProtectedGlobal('collect')).toBeFalse()
    expect(isProtectedGlobal('Post')).toBeFalse()
    expect(isProtectedGlobal('Worker', new Set())).toBeFalse()
  })

  it('recognizes ORM models without replacing pre-existing globals when the ORM loads first', async () => {
    const tempDir = await mkdtemp(resolve(tmpdir(), 'stacks-orm-first-'))
    tempDirs.push(tempDir)
    const orm = resolve(import.meta.dir, '../../orm/src/index.ts')
    const preloader = resolve(import.meta.dir, '../../../defaults/resources/plugins/preloader.ts')
    const probe = resolve(tempDir, 'probe.ts')
    await Bun.write(probe, `
      globalThis.Product = class HostProduct {}
      await import(${JSON.stringify(orm)})
      const { isProtectedGlobal } = await import(${JSON.stringify(preloader)})
      console.log(JSON.stringify({
        registered: globalThis[Symbol.for('stacks.ormModelGlobals')].has('Post'),
        post: isProtectedGlobal('Post'),
        product: isProtectedGlobal('Product'),
        worker: isProtectedGlobal('Worker'),
      }))
    `)
    const child = Bun.spawn([process.execPath, '--no-install', '--no-env-file', probe, 'test'], {
      cwd: tempDir,
      stdout: 'pipe',
    })
    const output = await new Response(child.stdout).text()
    expect(await child.exited).toBe(0)
    expect(JSON.parse(output.trim().split('\n').at(-1)!)).toEqual({ registered: true, post: false, product: true, worker: true })
  })

  it('the real preloader keeps the Web Worker and reportError', async () => {
    // From the repository root, so bunfig.toml preloads the real preloader
    // with the full auto-import graph, the way a Stacks process starts.
    const tempDir = await mkdtemp(resolve(tmpdir(), 'stacks-preloader-globals-'))
    tempDirs.push(tempDir)
    const probe = resolve(tempDir, 'probe.ts')
    await Bun.write(probe, `
      console.log(JSON.stringify({
        workerIsWeb: typeof Worker === 'function' && typeof Worker.prototype.addEventListener === 'function',
        reportErrorIsNative: String(globalThis.reportError).includes('[native code]'),
        autoImported: typeof (globalThis as any).collect === 'function',
      }))
    `)
    const child = Bun.spawn([process.execPath, probe], {
      cwd: resolve(import.meta.dir, '../../../../..'),
      stderr: 'pipe',
      stdout: 'pipe',
    })
    const stdout = await new Response(child.stdout).text()
    expect(await child.exited).toBe(0)
    const line = stdout.trim().split('\n').filter(l => l.startsWith('{')).at(-1)!
    expect(JSON.parse(line)).toEqual({ workerIsWeb: true, reportErrorIsNative: true, autoImported: true })
  }, 60_000)
})

describe('packaged preloader scope resolution (stacksjs/stacks#3740)', () => {
  it('checks every ancestor node_modules/@stacksjs directory when defaults has nested @stacksjs deps', async () => {
    const tempDir = await mkdtemp(resolve(tmpdir(), 'stacks-preloader-nested-unit-'))
    tempDirs.push(tempDir)

    const pluginsDir = resolve(tempDir, 'node_modules/@stacksjs/defaults/resources/plugins')
    const nestedScope = resolve(tempDir, 'node_modules/@stacksjs/defaults/node_modules/@stacksjs')
    const rootScope = resolve(tempDir, 'node_modules/@stacksjs')
    await mkdir(pluginsDir, { recursive: true })
    await mkdir(resolve(nestedScope, 'sanitizer'), { recursive: true })
    await mkdir(resolve(rootScope, 'database'), { recursive: true })
    await mkdir(resolve(rootScope, 'router'), { recursive: true })

    expect(await findStacksScopeDirs(pluginsDir)).toEqual([nestedScope, rootScope])
    expect(await belongsToThisProject('@stacksjs/sanitizer', pluginsDir)).toBeTrue()
    expect(await belongsToThisProject('@stacksjs/database', pluginsDir)).toBeTrue()
    expect(await belongsToThisProject('@stacksjs/router', pluginsDir)).toBeTrue()
    expect(await belongsToThisProject('@stacksjs/not-installed', pluginsDir)).toBeFalse()
  })

  it('still loads hoisted framework globals when @stacksjs/defaults has a nested node_modules/@stacksjs package', async () => {
    const tempDir = await mkdtemp(resolve(tmpdir(), 'stacks-preloader-nested-e2e-'))
    tempDirs.push(tempDir)

    const pluginsSrc = resolve(import.meta.dir, '../../../defaults/resources/plugins')
    const pluginsDest = resolve(tempDir, 'node_modules/@stacksjs/defaults/resources/plugins')
    await mkdir(pluginsDest, { recursive: true })
    for (const file of (await readdir(pluginsSrc)).filter(f => f.endsWith('.ts')))
      await Bun.write(resolve(pluginsDest, file), Bun.file(resolve(pluginsSrc, file)))

    // Nested @stacksjs dependency under @stacksjs/defaults — the exact layout from #3740.
    const nestedSanitizer = resolve(tempDir, 'node_modules/@stacksjs/defaults/node_modules/@stacksjs/sanitizer')
    await mkdir(nestedSanitizer, { recursive: true })
    await Bun.write(resolve(nestedSanitizer, 'package.json'), JSON.stringify({ name: '@stacksjs/sanitizer', version: '0.0.0' }))

    // Hoisted framework packages in the project's top-level node_modules/@stacksjs/.
    const writeStub = async (name: string, code: string) => {
      const dir = resolve(tempDir, 'node_modules/@stacksjs', name)
      await mkdir(dir, { recursive: true })
      await Bun.write(resolve(dir, 'package.json'), JSON.stringify({ name: `@stacksjs/${name}`, version: '0.0.0', module: 'index.js', main: 'index.js' }))
      await Bun.write(resolve(dir, 'index.js'), code)
    }

    await writeStub('env', 'export function autoLoadEnv() {}\n')
    await writeStub('path', `
      import { resolve } from 'node:path'
      export function applyRuntimeDirectoryEnv() {}
      export function linkPackagedDefaults() {}
      export const resourcesPath = (p = '') => resolve(${JSON.stringify(tempDir)}, 'resources', p)
      export const userModelsPath = () => resolve(${JSON.stringify(tempDir)}, 'app/Models')
      export const defaultsPath = (p = '') => resolve(${JSON.stringify(tempDir)}, 'storage/framework/defaults', p)
      export const userJobsPath = () => resolve(${JSON.stringify(tempDir)}, 'app/Jobs')
      export const userControllersPath = () => resolve(${JSON.stringify(tempDir)}, 'app/Controllers')
    `)
    await writeStub('database', 'export const db = { marker: "hoisted-db" }\n')
    await writeStub('router', 'export const route = { marker: "hoisted-route" }\n')

    const probe = resolve(tempDir, 'probe.ts')
    await Bun.write(probe, `
      console.log(JSON.stringify({
        db: (globalThis as any).db?.marker ?? null,
        route: (globalThis as any).route?.marker ?? null,
      }))
    `)

    const preloadPath = resolve(pluginsDest, 'preloader.ts')
    const baseEnv = {
      PATH: process.env.PATH ?? '',
      HOME: tempDir,
      BUN_INSTALL_CACHE_DIR: resolve(tempDir, 'bun-cache'),
    }

    const normal = Bun.spawn([process.execPath, '--no-install', '--no-env-file', '--preload', preloadPath, probe], {
      cwd: tempDir,
      env: baseEnv,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [normalOut, normalErr, normalCode] = await Promise.all([
      new Response(normal.stdout).text(),
      new Response(normal.stderr).text(),
      normal.exited,
    ])
    expect(normalCode, normalErr).toBe(0)
    expect(normalErr).toBe('')
    expect(JSON.parse(normalOut.trim())).toEqual({ db: 'hoisted-db', route: 'hoisted-route' })

    // Opt-in debug flag logs skipped packages to stderr without corrupting stdout.
    const debug = Bun.spawn([process.execPath, '--no-install', '--no-env-file', '--preload', preloadPath, probe], {
      cwd: tempDir,
      env: { ...baseEnv, STACKS_PRELOADER_DEBUG: '1' },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [debugOut, debugErr, debugCode] = await Promise.all([
      new Response(debug.stdout).text(),
      new Response(debug.stderr).text(),
      debug.exited,
    ])
    expect(debugCode, debugErr).toBe(0)
    expect(JSON.parse(debugOut.trim())).toEqual({ db: 'hoisted-db', route: 'hoisted-route' })
    expect(debugErr).toContain('[stacks:preloader] skipping @stacksjs/orm: not found in ancestor scope dirs')
  })
})
