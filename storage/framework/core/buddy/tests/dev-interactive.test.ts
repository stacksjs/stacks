import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildRpxProxySpecs, developmentBrowserCommand, developmentUrl, dispatchInteractiveDevSelection, interactiveDevChoices, resolveDevelopmentEntryPath, resolveDevelopmentLaunch, resolvePrettyDevDomain, shouldUsePrettyDevUrls } from '../src/commands/dev'

describe('buddy dev interactive selection', () => {
  it('dispatches every visible choice to exactly one runner', async () => {
    const calls: string[] = []
    const runners = Object.fromEntries(
      interactiveDevChoices.map(choice => [choice.value, async () => calls.push(choice.value)]),
    ) as Parameters<typeof dispatchInteractiveDevSelection>[1]

    for (const choice of interactiveDevChoices) {
      calls.length = 0
      expect(await dispatchInteractiveDevSelection(choice.value, runners)).toBe(true)
      expect(calls).toEqual([choice.value])
    }
  })

  it('rejects values that are not displayed', async () => {
    const runners = Object.fromEntries(
      interactiveDevChoices.map(choice => [choice.value, async () => {}]),
    ) as Parameters<typeof dispatchInteractiveDevSelection>[1]

    expect(await dispatchInteractiveDevSelection('email', runners)).toBe(false)
  })
})

describe('buddy dev URL selection', () => {
  it('uses the configured native window for a plain app development session', () => {
    expect(resolveDevelopmentLaunch({ configuredLaunch: 'native' })).toBe('native')
    expect(resolveDevelopmentLaunch()).toBe('browser')
  })

  it('reads the development launch target from config/app.ts', () => {
    const root = mkdtempSync(join(tmpdir(), 'buddy-dev-launch-'))
    try {
      mkdirSync(join(root, 'config'), { recursive: true })
      writeFileSync(join(root, 'config/app.ts'), "export default { devLaunch: 'native' }")
      expect(resolveDevelopmentLaunch({ root })).toBe('native')
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('lets browser and site flags override a configured native window', () => {
    expect(resolveDevelopmentLaunch({ browser: true, configuredLaunch: 'native' })).toBe('browser')
    expect(resolveDevelopmentLaunch({ site: true, configuredLaunch: 'native' })).toBe('browser')
  })

  it('honors an explicit native launch for browser-first apps', () => {
    expect(resolveDevelopmentLaunch({ native: true, configuredLaunch: 'browser' })).toBe('native')
  })

  it('keeps loopback URLs on the zero-setup localhost path', () => {
    expect(resolvePrettyDevDomain('http://localhost:3000')).toBeNull()
    expect(resolvePrettyDevDomain('localhost')).toBeNull()
    expect(resolvePrettyDevDomain('http://127.0.0.1:3000')).toBeNull()
  })

  it('recognizes explicitly configured pretty domains', () => {
    expect(resolvePrettyDevDomain('stacks.localhost')).toBe('stacks.localhost')
    expect(resolvePrettyDevDomain('https://app.example.com')).toBe('app.example.com')
  })

  it('keeps pretty URLs as the default after one-time system authorization', () => {
    expect(shouldUsePrettyDevUrls({
      domain: 'stacks.localhost',
      localhostOnly: false,
      proxyManagedExternally: false,
      systemAuthorized: true,
    })).toBe(true)
  })

  it('falls back immediately until the explicit setup is authorized', () => {
    expect(shouldUsePrettyDevUrls({
      domain: 'stacks.localhost',
      localhostOnly: false,
      proxyManagedExternally: false,
      systemAuthorized: false,
    })).toBe(false)
  })

  it('honors the explicit localhost override', () => {
    expect(shouldUsePrettyDevUrls({
      domain: 'stacks.localhost',
      localhostOnly: true,
      proxyManagedExternally: false,
      systemAuthorized: true,
    })).toBe(false)
  })

  it('uses an explicitly configured application entry', () => {
    expect(resolveDevelopmentEntryPath({ configuredPath: '/workspace' })).toBe('/workspace')
  })

  it('detects an application view without mistaking the marketing homepage for it', () => {
    const root = mkdtempSync(join(tmpdir(), 'buddy-dev-app-'))
    try {
      mkdirSync(join(root, 'resources/views'), { recursive: true })
      writeFileSync(join(root, 'resources/views/index.stx'), "@extends('layouts/marketing')")
      writeFileSync(join(root, 'resources/views/composer.stx'), "@extends('layouts/product-shell')")

      expect(resolveDevelopmentEntryPath({ root })).toBe('/composer')
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps site-only projects at the root', () => {
    const root = mkdtempSync(join(tmpdir(), 'buddy-dev-site-'))
    try {
      mkdirSync(join(root, 'resources/views'), { recursive: true })
      writeFileSync(join(root, 'resources/views/index.stx'), "@extends('layouts/marketing')")

      expect(resolveDevelopmentEntryPath({ root })).toBe('/')
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('lets --site override a detected or configured application', () => {
    expect(resolveDevelopmentEntryPath({ site: true, configuredPath: '/dashboard' })).toBe('/')
  })

  it('adds the selected entry path without changing the frontend origin', () => {
    expect(developmentUrl('https://postline.localhost', '/composer')).toBe('https://postline.localhost/composer')
    expect(developmentUrl('http://localhost:3000', '/')).toBe('http://localhost:3000')
  })

  it('uses shell-free browser commands on every supported platform', () => {
    expect(developmentBrowserCommand('https://postline.localhost/composer', 'darwin')).toEqual(['open', 'https://postline.localhost/composer'])
    expect(developmentBrowserCommand('https://postline.localhost/composer', 'linux')).toEqual(['xdg-open', 'https://postline.localhost/composer'])
    expect(developmentBrowserCommand('https://postline.localhost/composer', 'win32')).toEqual(['rundll32', 'url.dll,FileProtocolHandler', 'https://postline.localhost/composer'])
  })
})

// stacksjs/stacks#3678: new apps have no docs/ folder, yet `buddy dev` started
// the docs server and printed a Docs URL that only answered 500.
describe('buddy dev docs server', () => {
  it('routes /docs on the pretty domain only when the app has docs', () => {
    const routes = (includeDocs: boolean) => buildRpxProxySpecs({ domain: 'app.localhost', frontendPort: 3000, apiPort: 3008, docsPort: 3006, dashboardPort: 3002, dashboardDomain: null, includeDocs })[0]?.pathRewrites?.map(rewrite => rewrite.from)
    expect(routes(true)).toEqual(['/api', '/docs'])
    expect(routes(false)).toEqual(['/api'])
  })

  it('starts it and prints its URL only for an app with docs/', () => {
    const source = readFileSync(join(import.meta.dir, '../src/commands/dev.ts'), 'utf8')
    expect(source).toContain(`const includeDocs = existsSync(projectPath('docs'))`)
    expect(source).toMatch(/const docsPromise = includeDocs\s*\?\s*a\.runDocsDevServer\(/)
    expect(source).toMatch(/if \(includeDocs\)\s*console\.log\(`[^`]*bold\('Docs'\)/)
  })

  it('is left out of buddy share for an app without docs/', () => {
    const source = readFileSync(join(import.meta.dir, '../src/commands/share.ts'), 'utf8')
    expect(source).toContain(`const hasDocs = existsSync(projectPath('docs'))`)
    expect(source).toMatch(/serviceType === 'docs' && !hasDocs/)
    expect(source).toMatch(/\.filter\(companion => companion\.suffix !== 'docs' \|\| hasDocs\)/)
  })

  it('stops with a message when started on its own in an app without docs/', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stacks-dev-docs-'))
    try {
      const child = Bun.spawn([process.execPath, join(import.meta.dir, '../../actions/src/dev/docs.ts')], {
        cwd: root,
        env: { ...process.env, PORT_DOCS: String(40_000 + Math.floor(Math.random() * 10_000)) },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const timer = setTimeout(() => child.kill(), 15_000)
      const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      clearTimeout(timer)
      expect(exit, `${stdout}\n${stderr}`).toBe(1)
      expect(stderr).toContain('no docs/ folder')
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)
})
