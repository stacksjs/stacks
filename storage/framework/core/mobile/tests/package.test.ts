import { expect, test } from 'bun:test'
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

test('the built mobile package has usable declarations and bundles for browsers', async () => {
  const source = join(import.meta.dir, '..')
  const runtime = join(source, '../../runtime')
  await mkdir(runtime, { recursive: true })
  const directory = await mkdtemp(join(runtime, 'mobile-package-'))
  try {
    const workspace = join(directory, 'workspace')
    const pkg = join(workspace, 'mobile')
    await mkdir(pkg, { recursive: true })
    await symlink(join(source, '../build'), join(workspace, 'build'), 'dir')
    await cp(join(source, 'src'), join(pkg, 'src'), { recursive: true })
    await cp(join(source, 'build.ts'), join(pkg, 'build.ts'))
    await cp(join(source, 'package.json'), join(pkg, 'package.json'))
    await writeFile(join(directory, 'tsconfig.json'), JSON.stringify({
      compilerOptions: {
        target: 'ESNext', module: 'ESNext', moduleResolution: 'bundler',
        strict: true, noEmit: true, skipLibCheck: false, noUncheckedIndexedAccess: true,
        types: [], lib: ['ESNext', 'DOM'],
      },
      files: ['consumer.ts'],
    }))

    async function run(cmd: string[], cwd: string) {
      const proc = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, APP_ENV: 'test' } })
      const watchdog = setTimeout(() => proc.kill(), 15_000)
      try {
        const [code, out, error] = await Promise.all([
          proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text(),
        ])
        expect(code, out + error).toBe(0)
      }
      finally {
        clearTimeout(watchdog)
      }
    }
    await run([process.execPath, 'run', 'build.ts'], pkg)

    const installed = join(directory, 'node_modules/@stacksjs/mobile')
    await mkdir(installed, { recursive: true })
    await cp(join(pkg, 'package.json'), join(installed, 'package.json'))
    await cp(join(pkg, 'dist'), join(installed, 'dist'), { recursive: true })
    // The package depends on @stacksjs/types, whose mobile entry the testing
    // declarations import. An install brings it in; the sandbox does so with
    // the entry's declarations alone (the source has no runtime code).
    const installedTypes = join(directory, 'node_modules/@stacksjs/types')
    await mkdir(installedTypes, { recursive: true })
    await writeFile(join(installedTypes, 'package.json'), JSON.stringify({
      name: '@stacksjs/types', version: '0.0.0', type: 'module',
      exports: { './mobile': { types: './mobile.d.ts' } },
    }))
    await cp(join(source, '../types/src/mobile.ts'), join(installedTypes, 'mobile.d.ts'))
    await cp(join(import.meta.dir, 'fixtures/consumer.ts'), join(directory, 'consumer.ts'))
    const compiler = join(dirname(Bun.resolveSync('typescript', import.meta.dir)), '../bin/tsc')
    await run([process.execPath, compiler, '--project', join(directory, 'tsconfig.json'), '--pretty', 'false'], directory)

    // Resolve the installed package, not workspace source aliases. Bundle Craft's
    // real browser entrypoint as a consumer would, then import without a window.
    await writeFile(join(directory, 'browser.ts'), "export { mobile, getNativeMobileBridge } from '@stacksjs/mobile'\n")
    const bundle = await Bun.build({
      entrypoints: [join(directory, 'browser.ts')], outdir: join(directory, 'browser'),
      target: 'browser', format: 'esm', tsconfig: join(directory, 'tsconfig.json'),
    })
    expect(bundle.success, JSON.stringify(bundle.logs)).toBe(true)
    const output = bundle.outputs[0]!
    expect(new Bun.Transpiler({ loader: 'js' }).scanImports(await output.text())).toEqual([])
    const loaded = await import(pathToFileURL(output.path).href)
    expect(loaded.mobile.nativeBridge).toBeNull()
    expect(loaded.getNativeMobileBridge()).toBeNull()
    expect(typeof loaded.mobile.location.startRecording).toBe('function')

    // One API bundles to about what importing it from Craft directly does
    // (#2670). Reading the APIs off the namespace object kept all of them:
    // secureStorage alone came to 25.4 KB against Craft's own 1.8 KB. The
    // margin is what waiting for a loading bridge costs (afterBridge), about
    // 1.2 KB, paid once however many services are imported.
    async function bundledLength(name: string, source: string): Promise<number> {
      await writeFile(join(directory, `${name}.ts`), source)
      const result = await Bun.build({
        entrypoints: [join(directory, `${name}.ts`)], outdir: join(directory, name),
        target: 'browser', format: 'esm', tsconfig: join(directory, 'tsconfig.json'),
      })
      expect(result.success, JSON.stringify(result.logs)).toBe(true)
      return (await result.outputs[0]!.text()).length
    }
    const throughPackage = await bundledLength('one-api', "import { secureStorage } from '@stacksjs/mobile'\nconsole.log(secureStorage)\n")
    const direct = await bundledLength('one-api-direct', "import { secureStorage } from 'craft-native/mobile'\nconsole.log(secureStorage)\n")
    expect(throughPackage).toBeLessThanOrEqual(direct + 1536)

    const bridgeBytes = await bundledLength('web-bridge', "export { craftRoot, hasNativeMobileHost, whenBridgeReady, deepLinks, followDeepLinks, deepLinkPath } from '@stacksjs/mobile/browser'\n")
    expect(bridgeBytes).toBeLessThan(8192)
    const bridge = await import(pathToFileURL(join(directory, 'web-bridge/web-bridge.js')).href)
    expect(bridge.hasNativeMobileHost()).toBe(false)
    expect(await bridge.whenBridgeReady()).toBe(false)
    expect(await bridge.deepLinks.getInitialURL()).toBeNull()
    expect(bridge.deepLinkPath('tipami://t?checkout=receipt')).toBe('/t?checkout=receipt')
    expect(bridge.deepLinkPath('https://elsewhere.example/orders', 'https://tipami.org')).toBeNull()

    const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const host = Object.assign(new EventTarget(), { CraftAndroid: {} })
    Object.defineProperty(globalThis, 'window', { configurable: true, value: host })
    try {
      const opened: string[] = []
      let deliver!: (detail: unknown) => void
      let removed = false
      const stop = bridge.followDeepLinks((path: string) => opened.push(path), bridge.deepLinks)
      expect(bridge.hasNativeMobileHost()).toBe(true)
      Object.assign(host, { craft: { platform: 'android', deepLinks: {
        getInitialURL: async () => ({ url: 'tipami://places/cafe' }),
        onLink(callback: typeof deliver) {
          deliver = callback
          return () => { removed = true }
        },
      } } })
      host.dispatchEvent(new Event('craftReady'))
      await Bun.sleep(0)
      deliver({ url: 'tipami://places/cafe', initial: true })
      deliver('tipami://t?checkout=receipt')
      deliver({ url: 'tipami://orders' })
      deliver('https://elsewhere.example/orders')
      expect(opened).toEqual(['/places/cafe', '/t?checkout=receipt', '/orders'])
      stop()
      expect(removed).toBe(true)
    }
    finally {
      if (original) Object.defineProperty(globalThis, 'window', original)
      else Reflect.deleteProperty(globalThis, 'window')
    }

    // Exercise the installed testing runtime without starting a simulator.
    await writeFile(join(directory, 'testing-runtime.ts'), `
import assert from 'node:assert/strict'
import { serializeSimulatorSteps } from '@stacksjs/mobile/testing'
assert.equal(serializeSimulatorSteps([{ command: 'launch' }]), 'launch\\n')
`)
    await run([process.execPath, 'testing-runtime.ts'], directory)

    // The Bun-only testing subpath also retains types in an installed package.
    await writeFile(join(directory, 'testing-consumer.ts'), `
import { prepareIosSimulatorDriver, serializeSimulatorSteps, createNativeMutationValidator, restoreIosShell } from '@stacksjs/mobile/testing'
const driver: { output: string, projectName: string } = prepareIosSimulatorDriver({ appName: 'Example', bundleId: 'org.example.app' }, '/tmp/example')
const script: string = serializeSimulatorSteps([{ command: 'wait', seconds: 1 }])
// @ts-expect-error root is a path string
prepareIosSimulatorDriver({ appName: 'Example', bundleId: 'org.example.app' }, 42)
// @ts-expect-error the duration is numeric
serializeSimulatorSteps([{ command: 'wait', seconds: 'one' }])
// @ts-expect-error native restoration takes a directory path
restoreIosShell(42)
void [driver, script, createNativeMutationValidator]
`)
    await run([process.execPath, compiler, 'testing-consumer.ts', '--noEmit', '--strict', '--skipLibCheck', 'false', '--noUncheckedIndexedAccess', '--module', 'esnext', '--moduleResolution', 'bundler', '--target', 'esnext', '--types', 'bun', '--ignoreConfig'], directory)
  }
  finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 40_000)
