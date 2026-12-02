import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterAll, describe, expect, test } from 'bun:test'
import { renderTemplate } from '@stacksjs/stx'
import { resolveComponentsLibraryRoot } from '../src/dev/defaults-resources'

/**
 * stacksjs/stacks#3592. The framework's dashboard ships its own `Button`,
 * `Dropdown`, `Tabs`, `Drawer`, `EmptyState` and other components under
 * `Dashboard/UI`, with the same names as `@stacksjs/components`. The defaults
 * plugin listed the framework tree ahead of the library, and tag lookup walks
 * subdirectories, so an app view's `<Button>` rendered the dashboard's (blind
 * to the app's design tokens) and the library's `<Dropdown>` / `<Tabs>` markup
 * rendered empty against the dashboard's props.
 *
 * The library now answers for app views; the dashboard's components import
 * their own explicitly.
 */

const defaultsRoot = join(import.meta.dir, '../../../defaults')
const frameworkComponents = join(defaultsRoot, 'resources/components')
const dashboardComponents = join(frameworkComponents, 'Dashboard')
const scratch = mkdtempSync(join(tmpdir(), 'dashboard-ui-isolation-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

/** The plugin's component roots, in its order, as stx resolves them: relative to the plugin file. */
async function pluginRoots(): Promise<string[]> {
  // An app's cwd holds node_modules/@stacksjs/components; this package's may not.
  process.env.STX_COMPONENTS_DIR ??= join(resolveComponentsLibraryRoot()!, 'ui')
  const pluginFile = join(defaultsRoot, 'stx-components-plugin.ts')
  const plugin = (await import(pluginFile)).default as { components: string[] }
  return plugin.components.map(dir => (dir.startsWith('/') ? dir : join(dirname(pluginFile), dir)))
}

/** The names the library and the framework's dashboard both define. */
function sharedNames(): Set<string> {
  const framework = new Set(stxFiles(frameworkComponents).map(file => file.split('/').pop()!.slice(0, -4)))
  return new Set([...libraryNames()].filter(name => framework.has(name)))
}

/** The library's own `.stx` names. */
function libraryNames(): Set<string> {
  const names = new Set<string>()
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry)
      if (statSync(path).isDirectory()) walk(path)
      else if (entry.endsWith('.stx')) names.add(entry.slice(0, -4))
    }
  }
  walk(join(resolveComponentsLibraryRoot()!, 'ui'))
  return names
}

function stxFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry)
    return statSync(path).isDirectory() ? stxFiles(path) : entry.endsWith('.stx') ? [path] : []
  })
}

const unscoped = (html: string) => html.replace(/stx_[a-z0-9_]+/g, 'stx_')

describe('an app view', () => {
  test('renders the library\'s Button, not the dashboard\'s, under the views server\'s roots', async () => {
    const app = mkdtempSync(join(scratch, 'app-'))
    mkdirSync(join(app, 'resources/components'), { recursive: true })
    const page = join(app, 'page.stx')
    writeFileSync(page, '<div><Button variant="outline">Save</Button></div>\n')
    const roots = {
      componentsDir: join(app, 'resources/components'),
      fallbackComponentsDir: frameworkComponents,
      _pluginComponentDirs: await pluginRoots(),
    }
    const html = await renderTemplate(page, { options: roots as never })
    expect(html).not.toContain('data-dashboard-button')

    const library = await renderTemplate(page, { options: { componentsDir: join(app, 'resources/components'), fallbackComponentsDir: resolveComponentsLibraryRoot() } as never })
    expect(unscoped(html)).toBe(unscoped(library))
  }, 30_000)
})

describe('the dashboard', () => {
  test('still renders its own Button from a dashboard component under the same roots', async () => {
    const page = join(scratch, 'not-found.stx')
    writeFileSync(page, '<div><NotFoundDashboard /></div>\n')
    const html = await renderTemplate(page, {
      options: { componentsDir: join(scratch, 'none'), fallbackComponentsDir: frameworkComponents, _pluginComponentDirs: await pluginRoots() } as never,
    })
    expect(html).toContain('data-dashboard-button')
  }, 30_000)

  test('imports every component it shares a name with the library', () => {
    const shared = sharedNames()
    const offenders: string[] = []
    for (const file of stxFiles(dashboardComponents)) {
      const source = readFileSync(file, 'utf8')
      const imported = new Set([...source.matchAll(/@import\(([^)]*)\)/g)].flatMap(m => [...m[1]!.matchAll(/'([^']+)'/g)].map(a => a[1]!.split('/').pop()!)))
      const own = file.endsWith('.stx') ? file.split('/').pop()!.slice(0, -4) : ''
      for (const [, tag] of source.matchAll(/<([A-Z][A-Za-z0-9]*)(?=[\s>/])/g)) {
        if (tag && shared.has(tag) && !imported.has(tag) && tag !== own && !source.includes(`<${tag}` + '-'))
          offenders.push(`${relative(dashboardComponents, file)}: <${tag}>`)
      }
    }
    expect([...new Set(offenders)]).toEqual([])
  })
})
