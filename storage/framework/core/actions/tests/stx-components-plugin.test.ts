/**
 * The shipped stx components plugin, and the precedence it encodes.
 *
 * stx searches a plugin's `components` list in order and takes the FIRST
 * match, so this array is the precedence rule for every bare tag in every
 * template the process renders. Verified against real stx resolution:
 * a package-only component resolves from the package, and a component that
 * exists in both the framework defaults and a package resolves from the
 * framework.
 */
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const pluginFile = resolve(import.meta.dir, '../../../defaults/stx-components-plugin.ts')

describe('the stx components plugin', () => {
  test('offers a list, not a single directory', () => {
    // A single string is what it used to be, and it is what stx accepts too -
    // so this regresses silently rather than failing to compile.
    const source = readFileSync(pluginFile, 'utf8')
    expect(source).toContain('components: [')
  })

  test('puts the library, then the framework defaults, ahead of any package', () => {
    const source = readFileSync(pluginFile, 'utf8')
    const list = source.slice(source.indexOf('components: ['), source.indexOf('...packageDirs()'))

    const defaults = source.indexOf(`'resources/components'`)
    const packages = source.indexOf('...packageDirs()')

    expect(defaults).toBeGreaterThan(-1)
    expect(packages).toBeGreaterThan(-1)

    // This ordering is the entire guarantee that an installed package is
    // ADDITIVE: it answers for tags nothing else defines, and cannot replace
    // a framework component that templates already render.
    expect(defaults).toBeLessThan(packages)

    // `library` is a package root as well - the installed
    // `@stacksjs/components` ui directory - and it comes FIRST, ahead of the
    // framework tree. Below it, the dashboard's own `Dashboard/UI/Button.stx`
    // and the other names both trees define answered for every app view, so
    // an app's buttons ignored its design tokens and the library's
    // `<Dropdown>` / `<Tabs>` rendered empty (stacksjs/stacks#3592). The
    // dashboard keeps its own by importing them explicitly
    // (dashboard-ui-isolation.test.ts), which is what #2927's EmptyState
    // needed in the first place.
    const libraryEntry = list.search(/^\s*library,\s*$/m)
    expect(libraryEntry).toBeGreaterThan(-1)
    expect(libraryEntry).toBeLessThan(list.indexOf(`'resources/components'`))
  })

  test('survives package resolution failing', () => {
    // stx wraps plugin loading in its own try/catch, so an exception raised
    // while resolving package directories would drop the WHOLE plugin - and
    // this plugin supplies the dashboard sidebar. The failure has to be
    // contained here, degrading to "no package components".
    const source = readFileSync(pluginFile, 'utf8')
    const fn = source.slice(source.indexOf('function packageDirs'))

    expect(fn.slice(0, fn.indexOf('}\n'))).toContain('try {')
    expect(fn).toContain('return []')
  })

  test('loads, and reports directories that exist', async () => {
    const plugin = (await import(pluginFile)).default

    // Its own name: `@stacksjs/components` is the library's, and stx gives a
    // plugin with that name the library's role on native screens (#3213).
    expect(plugin.name).toBe('@stacksjs/defaults/components')
    expect(Array.isArray(plugin.components)).toBe(true)
    // The library and the framework defaults, at minimum. Package entries
    // depend on what is installed, so they are not asserted here.
    expect(plugin.components.length).toBeGreaterThanOrEqual(2)
    expect(plugin.components).toContain('resources/components')
    // stx resolves a relative entry against the plugin file.
    const missing = (plugin.components as string[]).filter(dir => !existsSync(resolve(dirname(pluginFile), dir)))
    expect(missing).toEqual([])
  })
})

/** The plugin's component list and warnings, from a fresh process started in `cwd`. */
function pluginIn(cwd: string): { components: string[], stderr: string } {
  const child = Bun.spawnSync([process.execPath, '--no-env-file', '--eval',
    `import plugin from ${JSON.stringify(pluginFile)}; console.log(JSON.stringify(plugin.components))`,
  ], { cwd, env: { ...process.env, STX_COMPONENTS_DIR: undefined }, stdout: 'pipe', stderr: 'pipe' })
  expect({ code: child.exitCode, stderr: child.exitCode ? child.stderr.toString() : '' }).toEqual({ code: 0, stderr: '' })
  return { components: JSON.parse(child.stdout.toString().trim().split('\n').at(-1)!), stderr: child.stderr.toString() }
}

/**
 * stacksjs/stacks#3593. Only `<cwd>/node_modules` was searched, which holds
 * no copy when a workspace hoists its dependencies or the process starts below
 * the app root. The plugin then listed that missing directory as the library,
 * and an app view's `<Button>` became the dashboard's (#3592) without a word.
 */
test('finds the library the app\'s imports resolve, from below the app root', () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'stacks-component-hoisted-')))
  try {
    const hoisted = join(project, 'node_modules/@stacksjs/components/src/ui')
    const app = join(project, 'apps/web')
    mkdirSync(hoisted, { recursive: true })
    mkdirSync(app, { recursive: true })
    expect(pluginIn(app).components[0]).toBe(hoisted)

    // The nearest copy, as for an import.
    const own = join(app, 'node_modules/@stacksjs/components/src/ui')
    mkdirSync(own, { recursive: true })
    expect(pluginIn(app).components[0]).toBe(own)
  }
  finally { rmSync(project, { recursive: true, force: true }) }
})

test('leaves out a library that is not installed, and says so', () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'stacks-component-missing-')))
  try {
    const { components, stderr } = pluginIn(project)
    expect(components[0]).toBe('resources/components')
    expect(stderr).toContain('@stacksjs/components is not installed')
  }
  finally { rmSync(project, { recursive: true, force: true }) }
})


test('the app keeps installed templates with the controllers it imports', () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'stacks-component-cohort-')))
  const packageRoot = join(project, 'node_modules/@stacksjs/components')
  const installed = join(packageRoot, 'src/ui')
  try {
    mkdirSync(installed, { recursive: true })
    writeFileSync(join(installed, 'PackageOnly.stx'), '<p>Installed component cohort</p>')
    mkdirSync(join(packageRoot, 'dist'), { recursive: true })
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: '@stacksjs/components', type: 'module', exports: { './chat': './dist/chat.js' } }))
    writeFileSync(join(packageRoot, 'dist/chat.js'), "export const controllerVersion = 'Installed component cohort'")
    const child = Bun.spawnSync([process.execPath, '--no-env-file', '--eval',
      `import plugin from ${JSON.stringify(pluginFile)}; import { controllerVersion } from '@stacksjs/components/chat'; console.log(JSON.stringify({ library: plugin.components[0], controllerVersion }))`,
    ], { cwd: project, env: { ...process.env, STX_COMPONENTS_DIR: undefined }, stdout: 'pipe', stderr: 'pipe' })
    expect(child.exitCode).toBe(0)
    const result = JSON.parse(child.stdout.toString().trim().split('\n').at(-1)!)
    expect(result.library).toBe(installed)
    expect(readFileSync(join(result.library, 'PackageOnly.stx'), 'utf8')).toBe(`<p>${result.controllerVersion}</p>`)
    const explicit = join(project, 'explicit-ui')
    mkdirSync(explicit)
    const override = Bun.spawnSync([process.execPath, '--no-env-file', '--eval',
      `import plugin from ${JSON.stringify(pluginFile)}; console.log(JSON.stringify({ library: plugin.components[0] }))`,
    ], { cwd: project, env: { ...process.env, STX_COMPONENTS_DIR: explicit }, stdout: 'pipe', stderr: 'pipe' })
    expect(override.exitCode).toBe(0)
    expect(JSON.parse(override.stdout.toString().trim().split('\n').at(-1)!).library).toBe(explicit)
  }
  finally { rmSync(project, { recursive: true, force: true }) }
})

/**
 * On a native screen the shared names resolve to the library's native-safe
 * component, not the framework's web one (stacksjs/stacks#3213). In its own
 * process: stx keeps resolution state per process, and an earlier compile in
 * the same one decided a later one's answer while this was being diagnosed.
 */
test('a native <Button> resolves to the library, through the real plugin', () => {
  const child = Bun.spawnSync([process.execPath, resolve(import.meta.dir, 'fixtures/native-shared-button.ts'), pluginFile], {
    cwd: resolve(import.meta.dir, '../../../../..'),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const line = child.stdout.toString().trim().split('\n').filter(entry => entry.startsWith('{')).at(-1)
  expect({ code: child.exitCode, error: line ? '' : child.stderr.toString() }).toEqual({ code: 0, error: '' })
  const result = JSON.parse(line!)
  // The library's file; the path may be its realpath in Bun's install cache.
  expect(result.button).toMatch(/@stacksjs\/components[^/]*\/src\/ui\/button\/Button\.stx$/)
  // A client script the native compiler drops by design is the only report.
  expect(result.unrenderable).toEqual([])
  // Control: a name only the framework defines still gets the framework's
  // component, diagnostics and all, so the probe sees the host. (A shared
  // name such as `<Avatar>` is the library's everywhere outside the
  // dashboard now, stacksjs/stacks#3592.)
  expect(result.framework).toMatch(/Dashboard\/UI\/StatsCard\.stx$/)
  expect(result.frameworkUnrenderable).toBeGreaterThan(0)
}, 60_000)
