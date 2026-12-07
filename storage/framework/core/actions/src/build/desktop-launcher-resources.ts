import type { DesktopLauncherConfig } from '@stacksjs/types'
import { chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import process from 'node:process'
import { runBuildStep } from './run-build-step'

const assetOrigin = 'https://desktop.invalid'

/**
 * Normalize permissions on copied bundle resources so files staged from
 * `mkdtempSync` (`0o700`) or private directories remain readable/traversable
 * when macOS Installer owns the installed `.app` bundle as `root:wheel`.
 */
export function ensureWorldReadableTree(target: string): void {
  if (process.platform === 'win32') return
  const stat = lstatSync(target)
  if (stat.isSymbolicLink()) return
  if (stat.isDirectory()) {
    chmodSync(target, 0o755)
    for (const entry of readdirSync(target))
      ensureWorldReadableTree(join(target, entry))
    return
  }
  if (stat.isFile())
    chmodSync(target, (stat.mode & 0o111) !== 0 ? 0o755 : 0o644)
}

/** Copy the selected pages and trace their local assets. Keep generated chunks for dynamic imports. */
export async function stageLauncherViews(source: string, destination: string, routes: string[]): Promise<void> {
  const root = resolve(source)
  const files = [...new Bun.Glob('**/*').scanSync({ cwd: root, onlyFiles: true })]
  const available = new Set(files)
  const prefixes = routes.map(route => route.replace(/^\/+|\/+$/g, ''))
  const pages = files.filter(file => file.endsWith('.html') && prefixes.some(prefix =>
    !prefix || file === `${prefix}.html` || file.startsWith(`${prefix}/`)))
  if (!pages.length) throw new Error('The desktop build rendered no pages for the declared routes')

  // Seed only the selected pages and lazy STX chunks so marketing-only
  // stylesheets, runtimes, routers, and unhashed duplicate scripts stay out of
  // the desktop bundle unless a selected page actually references them.
  const pending = [
    ...pages,
    ...files.filter(file =>
      file.startsWith('_stx/')
      && !file.startsWith('_stx/runtime.')
      && !file.startsWith('_stx/router.')
      && file.endsWith('.js'),
    ),
  ]
  const copied = new Set<string>()

  function include(reference: string, parent: string): void {
    if (!reference || reference.startsWith('#')) return
    const url = new URL(reference, `${assetOrigin}/${parent}`)
    if (url.origin !== assetOrigin || url.pathname.startsWith('/api/')) return
    const file = decodeURIComponent(url.pathname).replace(/^\//, '')
    if (!resolve(root, file).startsWith(`${root}${sep}`))
      throw new Error(`Desktop asset escapes the rendered site: ${reference}`)
    if (!available.has(file))
      throw new Error(`${parent} references a missing desktop asset: ${reference}`)
    pending.push(file)
  }

  while (pending.length) {
    const file = pending.pop()!
    if (copied.has(file)) continue
    copied.add(file)
    const input = join(root, file)
    const output = join(destination, file)
    mkdirSync(dirname(output), { recursive: true })
    cpSync(input, output)
    if (!/\.(?:html|css)$/.test(file)) continue
    const content = await Bun.file(input).text()
    if (file.endsWith('.html')) {
      await new HTMLRewriter()
        .on('script[src], link[rel="stylesheet"][href], link[rel="icon"][href], link[rel="preload"][href], img[src], source[src]', {
          element(element) {
            include(element.getAttribute('src') ?? element.getAttribute('href') ?? '', file)
          },
        })
        .on('img[srcset], source[srcset]', {
          element(element) {
            const srcset = element.getAttribute('srcset')
            if (!srcset) return
            for (const candidate of srcset.split(',')) {
              const url = candidate.trim().split(/\s+/)[0]
              if (url) include(url, file)
            }
          },
        })
        .transform(new Response(content)).text()
    }
    for (const match of content.matchAll(/url\(\s*['"]?([^'"\s)]+)['"]?\s*\)/g))
      include(match[1]!, file)
  }

  // Deduplicate per-page STX generated utility/icon CSS (`_stx/css.*.css`).
  // Every route emits its own copy of shared layout/icon rules (~95% identical),
  // so merging unique rules into a single `_stx/generated.css` shrinks the web
  // payload and gives WKWebView a single cached stylesheet across navigations.
  const generatedCssFiles = [...copied].filter(file => /^_stx\/css\.[^/]+\.css$/.test(file)).sort()
  if (generatedCssFiles.length > 1) {
    const seenRules = new Set<string>()
    const mergedRules: string[] = []
    for (const cssFile of generatedCssFiles) {
      const cssPath = join(destination, cssFile)
      const text = await Bun.file(cssPath).text()
      for (const block of text.split(/\n{2,}/)) {
        const trimmed = block.trim()
        if (!trimmed || seenRules.has(trimmed)) continue
        seenRules.add(trimmed)
        mergedRules.push(trimmed)
      }
      rmSync(cssPath, { force: true })
    }
    const mergedFile = '_stx/generated.css'
    await Bun.write(join(destination, mergedFile), `${mergedRules.join('\n\n')}\n`)
    for (const htmlFile of copied) {
      if (!htmlFile.endsWith('.html')) continue
      const htmlPath = join(destination, htmlFile)
      const html = await Bun.file(htmlPath).text()
      let replaced = false
      const updated = html.replace(/<link\b[^>]*\bhref=["']\/_stx\/css\.[^"']+\.css["'][^>]*>/g, (tag) => {
        if (replaced) return ''
        replaced = true
        return tag.replace(/\/_stx\/css\.[^"']+\.css/, `/${mergedFile}`)
      })
      if (updated !== html)
        await Bun.write(htmlPath, updated)
    }
  }
}

export async function stageLauncherResources(root: string, destination: string, config: DesktopLauncherConfig): Promise<void> {
  for (const [name, path] of Object.entries(config.resources ?? {})) {
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name) || name === 'web' || name === 'migrations')
      throw new Error(`Invalid desktop resource name: ${name}`)
    const resourceTarget = join(destination, name)
    mkdirSync(destination, { recursive: true })
    cpSync(resolve(root, path), resourceTarget, { recursive: true })
    ensureWorldReadableTree(resourceTarget)
  }

  const view = config.views
  if (view) {
    if (view.clientScripts) {
      const source = resolve(root, view.clientScripts)
      const entrypoints = readdirSync(source, { withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name.endsWith('.ts'))
        .map(entry => join(source, entry.name))
      if (entrypoints.length) {
        const compiled = await Bun.build({ entrypoints, outdir: join(root, 'public'), root: source, target: 'browser', format: 'iife', minify: true })
        if (!compiled.success)
          throw new Error('Building desktop client scripts failed', { cause: compiled.logs })
      }
    }
    const out = mkdtempSync(join(tmpdir(), 'stacks-desktop-views-'))
    const clean = () => rmSync(out, { recursive: true, force: true })
    process.once('exit', clean)
    try {
      await runBuildStep(['bunx', '--bun', '@stacksjs/stx', 'build', '--pages', 'resources/views', '--out', out], {
        cwd: root,
        env: { ...process.env, ...view.env, NODE_ENV: 'production', APP_ENV: 'production' },
        describe: 'Rendering desktop views',
      })
      const webTarget = join(destination, 'web')
      await stageLauncherViews(out, webTarget, view.routes)
      ensureWorldReadableTree(webTarget)
    }
    finally {
      process.off('exit', clean)
      clean()
    }
  }
  if (config.sqliteMigrations) {
    const { regenerateMigrationCorpus } = await import('@stacksjs/database')
    // A bundled schema is a build artifact. Generate it outside the checkout
    // so the source migration generator never registers it in Git.
    const dir = mkdtempSync(join(tmpdir(), 'stacks-desktop-migrations-'))
    try {
      const result = await regenerateMigrationCorpus({ dialect: 'sqlite', dir })
      if (result.isErr) throw result.error
      const migrationsTarget = join(destination, 'migrations')
      cpSync(dir, migrationsTarget, { recursive: true })
      // mkdtempSync creates `dir` with 0o700, which cpSync preserves. Installed
      // App Store bundles are owned by root:wheel, so migrations must be 0o755.
      ensureWorldReadableTree(migrationsTarget)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}
