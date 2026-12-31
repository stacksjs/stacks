import type { BuildOptions, BuildTarget, ExtensionConfig, ExtensionPage, ExtensionPages } from './types'
import { Glob } from 'bun'
import { cp, mkdir, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { cleanOutput, containsPath } from './output'
import { bundleScript, loadModuleValue } from './bundle'
import { contentScriptOut, generateManifest } from './manifest'
import { sanitizeExtensionHtml } from './sanitize'
import { buildWebKit } from './webkit-build'

/** Resolve the output directory for a target. */
export function resolveOutdir(config: ExtensionConfig, target: BuildTarget, override?: string): string {
  if (override)
    return override
  if (typeof config.outdir === 'string')
    return config.outdir
  if (config.outdir?.[target])
    return config.outdir[target] as string

  return target === 'chrome' ? 'dist' : `dist-${target}`
}

/**
 * The complete promise-style `chrome.*` API surface a built extension can
 * hold (audited across background/content/page bundles). Safari's `chrome.*`
 * namespace is callback-flavoured while its `browser.*` namespace is
 * promise-native, so Safari builds rewrite `chrome.<ns>.` to `browser.<ns>.`.
 * The rewrite is anchored to this known-namespace list, so string literals
 * (UA labels, docs) can never match. `[?.]` also covers optional-chained
 * namespaces (`chrome.alarms?.create`).
 */
const browserApiNamespaces = ['runtime', 'tabs', 'declarativeNetRequest', 'storage', 'action', 'alarms', 'scripting', 'webNavigation', 'cookies', 'contextMenus', 'notifications', 'i18n', 'downloads', 'permissions', 'windows', 'bookmarks', 'history', 'search', 'sidePanel', 'omnibox', 'idle', 'management', 'commands', 'sessions', 'topSites', 'extension', 'types', 'devtools', 'offscreen', 'clipboard']
const browserNamespacePattern = new RegExp(`\\bchrome\\.(?=(?:${browserApiNamespaces.join('|')})[?.])`, 'g')

/** Rewrite promise-style `chrome.*` API access in `code` to `browser.*`. */
export function rewriteBrowserNamespace(code: string): { code: string, replacements: number } {
  const replacements = (code.match(browserNamespacePattern) ?? []).length
  if (!replacements)
    return { code, replacements: 0 }

  return { code: code.replace(browserNamespacePattern, 'browser.'), replacements }
}

function normalizePage(page: string | ExtensionPage): ExtensionPage {
  return typeof page === 'string' ? { template: page } : page
}

/** `<name, page>` entries for the configured pages (popup/options/extra). */
function pageEntries(pages?: ExtensionPages): Array<{ name: string, page: ExtensionPage }> {
  if (!pages)
    return []

  const out: Array<{ name: string, page: ExtensionPage }> = []
  if (pages.popup)
    out.push({ name: 'popup', page: normalizePage(pages.popup) })
  if (pages.options)
    out.push({ name: 'options', page: normalizePage(pages.options) })
  for (const [name, page] of Object.entries(pages.extra ?? {}))
    out.push({ name, page: normalizePage(page) })
  return out
}

async function buildScript(entry: string, dest: string, cwd: string, minify: boolean): Promise<void> {
  await mkdir(dirname(dest), { recursive: true })
  await Bun.write(dest, await bundleScript(entry, cwd, minify))
}

/**
 * Build a browser extension for one target from `ExtensionConfig`:
 * - static assets (`public/**`) + extra `assets` copied in
 * - stx pages → `<name>.html` (+ companion `<name>.js`), sanitized for the
 *   extension CSP, with stx dev chunks removed
 * - content + background scripts → classic IIFE bundles
 * - declarativeNetRequest rulesets compiled from their `source` modules
 * - `manifest.json` generated per target
 * - the app's `hooks.postBuild` run last
 *
 * Replaces the hand-rolled `build-extension.ts` every extension used to carry.
 */
export async function buildExtension(config: ExtensionConfig, options: BuildOptions): Promise<{ outdir: string, target: BuildTarget }> {
  const target = options.target ?? 'chrome'
  const cwd = options.cwd ?? process.cwd()
  const outdir = resolve(cwd, resolveOutdir(config, target, options.outdir))
  const minify = options.minify ?? true

  // WebKit apps get rule lists and user scripts, not an extension package.
  if (target === 'webkit') {
    await buildWebKit(config, { outdir, cwd, version: options.version, minify })
    await config.hooks?.postBuild?.({ config, target, outdir, version: options.version, cwd })
    return { outdir, target }
  }

  const pages = pageEntries(config.pages)
  const scripts = new Map<string, string>()

  function addScript(entry: string, out: string): void {
    const dest = join(outdir, out)
    const other = scripts.get(dest)
    if (other && resolve(cwd, other) !== resolve(cwd, entry))
      throw new Error(`[browser-extension] ${entry} and ${other} both write ${out}. Choose distinct output filenames.`)

    scripts.set(dest, entry)
  }

  if (config.background)
    addScript(config.background, 'background.js')
  for (const cs of config.content ?? [])
    addScript(cs.entry, contentScriptOut(cs.entry, cs.out))

  for (const { name, page } of pages) {
    if (page.script)
      addScript(page.script, `${name}.js`)
  }

  await cleanOutput(outdir, cwd)
  await mkdir(join(outdir, 'rules'), { recursive: true })
  await mkdir(join(outdir, 'icons'), { recursive: true })

  // 1. Static assets first, so generated files can overwrite on top.
  if (config.public) {
    const pub = resolve(cwd, config.public)
    if (existsSync(pub))
      await cp(pub, outdir, { recursive: true })
  }

  for (const [dest, src] of Object.entries(config.assets ?? {})) {
    const s = resolve(cwd, src)
    if (existsSync(s))
      await Bun.write(join(outdir, dest), Bun.file(s))
  }

  // 2. stx pages → HTML, then sanitize each for the extension CSP.
  if (pages.length) {
    const { default: stxPlugin } = await import('bun-plugin-stx')
    const resourcesPartials = resolve(cwd, 'resources/partials')
    const legacyPartials = resolve(cwd, 'partials')
    const partialsDir = existsSync(resourcesPartials) ? resourcesPartials : legacyPartials

    for (const { name, page } of pages) {
      const result = await Bun.build({
        entrypoints: [resolve(cwd, page.template)],
        outdir,
        minify,
        naming: { entry: `${name}.html` },
        plugins: [(stxPlugin as unknown as (options: { partialsDir: string }) => import('bun').BunPlugin)({ partialsDir })],
      })
      if (!result.success)
        throw new Error(`[browser-extension] failed to build page "${name}": ${result.logs.join('\n')}`)

      const targetFile = join(outdir, `${name}.html`)
      const builtFile = existsSync(targetFile)
        ? targetFile
        : result.outputs.find(output => output.path.endsWith('.html'))?.path

      if (builtFile && existsSync(builtFile)) {
        const own = page.script ? [`${name}.js`] : []
        const sanitized = sanitizeExtensionHtml(await Bun.file(builtFile).text(), own)
        await mkdir(dirname(targetFile), { recursive: true })
        await Bun.write(targetFile, sanitized)
        if (builtFile !== targetFile)
          await rm(builtFile, { force: true })
      }
    }

    // stx emits `chunk-*.js` helpers that extension pages must not ship.
    for await (const chunk of new Glob('**/chunk-*.js').scan(outdir))
      await rm(join(outdir, chunk), { force: true })
  }

  // 3. Bundle scripts after removing stx chunks so explicitly named scripts survive.
  await Promise.all(Array.from(scripts, ([dest, entry]) => buildScript(entry, dest, cwd, minify)))

  // 4. Safari: promise-style chrome.* does not exist there (Safari's chrome.*
  //     is callback-flavoured; browser.* is promise-native), so every shipped
  //     bundle (including nested scripts) is rewritten to the browser.* namespace.
  if (target === 'safari') {
    for await (const file of new Glob('**/*.js').scan(outdir)) {
      const path = join(outdir, file)
      const { code, replacements } = rewriteBrowserNamespace(await Bun.file(path).text())
      if (replacements)
        await Bun.write(path, code)
    }
  }

  // 5. Compile declarativeNetRequest rulesets from their source modules.
  for (const rule of config.rules ?? []) {
    if (!rule.source)
      continue

    const data = await loadModuleValue(cwd, rule.source)
    if (!Array.isArray(data))
      throw new Error(`[browser-extension] "${rule.id}" did not produce an array of rules`)

    await Bun.write(join(outdir, rule.path ?? `rules/${rule.id}.json`), `${JSON.stringify(data, null, 2)}\n`)
  }

  // 6. manifest.json
  await Bun.write(
    join(outdir, 'manifest.json'),
    `${JSON.stringify(generateManifest(config, { version: options.version, target }), null, 2)}\n`,
  )

  // 7. App-specific post-processing.
  await config.hooks?.postBuild?.({ config, target, outdir, version: options.version, cwd })

  return { outdir, target }
}

/** Build every configured target. */
export async function buildAllTargets(config: ExtensionConfig, options: Omit<BuildOptions, 'target'>): Promise<void> {
  const targets = new Set<BuildTarget>(config.targets ?? ['chrome', 'firefox'])
  const destinations = new Map<BuildTarget, string>()

  for (const target of targets) {
    const dir = resolve(options.cwd ?? process.cwd(), resolveOutdir(config, target, options.outdir))

    for (const [other, path] of destinations) {
      if (containsPath(dir, path) || containsPath(path, dir))
        throw new Error(`[browser-extension] output directories for ${other} and ${target} overlap: ${path}, ${dir}`)
    }

    destinations.set(target, dir)
  }

  for (const target of targets)
    await buildExtension(config, { ...options, target })
}
