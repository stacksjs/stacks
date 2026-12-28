import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { renderViewsBuildScript, resolveWebviewComponents } from '../src/webview-app'
import { startWebviewAgent, webviewComponentDirs } from '../src/webview-agent'

/**
 * A component name two directories define, drawn by the real stx: once by
 * the static build `buddy build:desktop` runs, once by the server
 * `buddy dev:desktop` starts. Both must pick the same file, or the app that
 * ships is not the app that was developed.
 *
 * The project lives under this package so its scripts resolve the installed
 * stx, and each half runs in its own process, as it does in the commands.
 */
const root = mkdtempSync(join(import.meta.dir, '.tmp-components-'))
const children: Array<{ kill: () => void }> = []
afterAll(() => {
  for (const child of children) child.kill()
  rmSync(root, { recursive: true, force: true })
})

mkdirSync(join(root, 'views'))
mkdirSync(join(root, 'app-components'))
mkdirSync(join(root, 'library-components'))
writeFileSync(join(root, 'views/index.stx'), '<html><body><main><Badge /></main></body></html>\n')
writeFileSync(join(root, 'app-components/Badge.stx'), '<span data-from="app">badge</span>\n')
writeFileSync(join(root, 'library-components/Badge.stx'), '<span data-from="library">badge</span>\n')

const drawnFrom = (html: string): string[] => [...html.matchAll(/data-from="([a-z]+)"/g)].map(match => match[1]!)

async function built(components: string[], name: string): Promise<string[]> {
  const script = join(root, `build-${name}.ts`)
  const outDir = join(root, `out-${name}`)
  writeFileSync(script, renderViewsBuildScript({ appName: 'Fixture', root, viewsDir: join(root, 'views'), outDir, components }))
  const run = Bun.spawn(['bun', script], { cwd: root, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, STX_DIR: join(root, `.stx-build-${name}`) } })
  children.push(run)
  const deadline = setTimeout(() => run.kill(), 60_000)
  const code = await run.exited
  clearTimeout(deadline)
  if (code !== 0) throw new Error(`The view build failed (${code}):\n${await new Response(run.stderr).text()}`)
  return drawnFrom(readFileSync(join(outDir, 'index.html'), 'utf8'))
}

async function served(components: string[], name: string): Promise<string[]> {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
  const port = probe.port
  await probe.stop(true)
  // The options startWebviewAgent hands stx's server.
  const options = { patterns: [join(root, 'views')], port, quiet: true, ...webviewComponentDirs(resolveWebviewComponents(root, components)) }
  const script = join(root, `serve-${name}.ts`)
  writeFileSync(script, `import { serve } from 'bun-plugin-stx/serve'\nvoid serve(${JSON.stringify(options)})\n`)
  const run = Bun.spawn(['bun', script], { cwd: root, stdout: 'ignore', stderr: 'ignore', env: { ...process.env, STX_DIR: join(root, `.stx-serve-${name}`) } })
  children.push(run)
  for (let attempt = 0; attempt < 240; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`)
      if (response.ok) return drawnFrom(await response.text())
    }
    catch {
      // Not listening yet.
    }
    await Bun.sleep(250)
  }
  throw new Error('The stx server never answered.')
}

describe('a component two directories define', () => {
  test('is drawn from the first directory by the build and by the dev server alike', async () => {
    const components = ['app-components', 'library-components']
    const [build, dev] = await Promise.all([built(components, 'app-first'), served(components, 'app-first')])
    expect(build).toEqual(['app'])
    expect(dev).toEqual(build)
  }, 90_000)

  test('and follows the order the config lists them in, in both', async () => {
    const components = ['library-components', 'app-components']
    const [build, dev] = await Promise.all([built(components, 'library-first'), served(components, 'library-first')])
    expect(build).toEqual(['library'])
    expect(dev).toEqual(build)
  }, 90_000)
})

describe('stx dev server after initialize calls process.chdir(dataDir) (stacksjs/stacks#3767)', () => {
  test('renders layouts, components, partials, public files, and /assets scripts from views.root', async () => {
    const projectRoot = mkdtempSync(join(import.meta.dir, '.tmp-chdir-project-'))
    const dataDir = mkdtempSync(join(tmpdir(), 'stacks-webview-chdir-data-'))
    const savedCwd = process.cwd()
    const warnings: string[] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(arg => String(arg)).join(' '))
    }

    let agent: Awaited<ReturnType<typeof startWebviewAgent>> | undefined
    try {
      mkdirSync(join(projectRoot, 'resources/views'), { recursive: true })
      mkdirSync(join(projectRoot, 'resources/layouts'), { recursive: true })
      mkdirSync(join(projectRoot, 'resources/components'), { recursive: true })
      mkdirSync(join(projectRoot, 'resources/partials'), { recursive: true })
      mkdirSync(join(projectRoot, 'resources/assets/scripts'), { recursive: true })
      mkdirSync(join(projectRoot, 'public'), { recursive: true })

      writeFileSync(join(projectRoot, 'resources/layouts/app.stx'), '<!doctype html><html><body data-layout="app-shell">@yield(\'content\')</body></html>\n')
      writeFileSync(join(projectRoot, 'resources/components/StatusPill.stx'), '<span data-component="status-pill">Ready</span>\n')
      writeFileSync(join(projectRoot, 'resources/partials/banner.stx'), '<div data-partial="banner">Workspace</div>\n')
      writeFileSync(join(projectRoot, 'resources/views/composer.stx'), '@extends(\'layouts/app\')\n@section(\'content\')\n@include(\'banner\')\n<StatusPill />\n@endsection\n')
      writeFileSync(join(projectRoot, 'public/favicon.svg'), '<svg data-public="favicon"></svg>\n')
      writeFileSync(join(projectRoot, 'resources/assets/scripts/splash.js'), 'window.__splashReady = true;\n')
      writeFileSync(join(projectRoot, 'resources/assets/scripts/view-code.ts'), 'export const workspaceCode: string = "loaded";\n')

      agent = await startWebviewAgent({
        appName: 'ChdirFixture',
        views: { kind: 'stx', dir: join(projectRoot, 'resources/views'), root: projectRoot },
        initialize: async () => {
          process.chdir(dataDir)
        },
      })

      const trade = await fetch(agent.launchUrl('/composer'), { redirect: 'manual' })
      expect(trade.status).toBe(302)
      const cookie = trade.headers.get('set-cookie')!.split(';')[0]!

      const page = await fetch(`${agent.origin}/composer`, { headers: { cookie } })
      const html = await page.text()
      expect(page.status, html).toBe(200)
      expect(html).toContain('data-layout="app-shell"')
      expect(html).toContain('data-component="status-pill"')
      expect(html).toContain('data-partial="banner"')
      expect(warnings.join('\n')).not.toContain('rejected resolved template path')
      expect(warnings.join('\n')).not.toContain('Layout not found')

      const favicon = await fetch(`${agent.origin}/favicon.svg`, { headers: { cookie } })
      expect(favicon.status).toBe(200)
      expect(await favicon.text()).toContain('data-public="favicon"')

      const jsAsset = await fetch(`${agent.origin}/assets/scripts/splash.js`)
      expect(jsAsset.status).toBe(200)
      expect(await jsAsset.text()).toContain('__splashReady')

      const tsAsset = await fetch(`${agent.origin}/assets/scripts/view-code.ts`)
      expect(tsAsset.status).toBe(200)
      expect(tsAsset.headers.get('content-type')).toContain('javascript')
      expect(await tsAsset.text()).toContain('loaded')
    }
    finally {
      agent?.stop()
      console.warn = originalWarn
      process.chdir(savedCwd)
      rmSync(projectRoot, { recursive: true, force: true })
      rmSync(dataDir, { recursive: true, force: true })
    }
  }, 90_000)
})
