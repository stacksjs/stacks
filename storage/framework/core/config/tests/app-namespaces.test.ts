/**
 * An app's own `config/<name>.ts` becomes `config.<name>` (stacksjs/stacks#3582).
 *
 * `config.*` used to be built only from the framework's fixed list of files,
 * so an app's `config/maps.ts` was never loaded and `config.maps` was
 * undefined. The loader runs once per process, so each boot case starts a
 * child in a throwaway project; the classification rules are tested directly.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import process from 'node:process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appConfigNamespaces, runConfigValidators } from '../src/overrides'
import { appConfigFileNames, describeConfigSource, TOOL_CONFIG_FILES, userConfigFileNames } from '../src/sources'

const configEntry = join(import.meta.dir, '../src/index.ts')
const sourcesEntry = join(import.meta.dir, '../src/sources.ts')
const roots: string[] = []

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

/** A throwaway project whose `config/` holds `files`. */
function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'stacks-config-app-ns-'))
  roots.push(root)
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'config-app-ns-fixture', private: true }))
  mkdirSync(join(root, 'config'))
  for (const [name, source] of Object.entries(files))
    writeFileSync(join(root, name), source)
  return root
}

interface Boot {
  out: Record<string, any>
  stderr: string
}

/** Boot config in `root` and report `config[key]`, the source, and any boot error. */
async function boot(root: string, keys: string[], options: { prelude?: string, env?: Record<string, string> } = {}): Promise<Boot> {
  const script = `
    ${options.prelude ?? ''}
    const { config, overridesReady, configSource, describeConfigSource } = await import(${JSON.stringify(configEntry)})
    let error = null
    try { await overridesReady } catch (e) { error = e.message }
    const values = {}
    for (const key of ${JSON.stringify(keys)}) values[key] = config[key]
    const source = configSource()
    console.log('RESULT=' + JSON.stringify({ values, source, described: source && describeConfigSource(source), error }))
    process.exit(0)
  `
  const child = Bun.spawn([process.execPath, '-e', script], {
    cwd: root,
    env: { ...process.env, SKIP_CONFIG_VALIDATION: '', SKIP_CONFIG_LOADING: '', ...options.env },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  const line = stdout.match(/RESULT=(.*)/)?.[1]
  return { out: line ? JSON.parse(line) : {}, stderr }
}

describe('which config/ files are app namespaces', () => {
  test('anything that is not a framework or tool config file, skipping helpers, tests and declarations', () => {
    expect(appConfigFileNames([
      'maps.ts', 'app2.ts', 'app.ts', 'stx.ts', 'feature-flags.ts', 'lint.ts', 'env.ts', 'health.ts',
      'README.md', '_shared.ts', '.hidden.ts', 'types.d.ts', 'maps.test.ts', 'maps.spec.ts',
    ])).toEqual(['app2', 'maps'])
  })

  test('no framework config file is also a tool file', () => {
    const framework = new Set(userConfigFileNames())
    expect([...TOOL_CONFIG_FILES].filter(name => framework.has(name))).toEqual([])
  })

  test('a valid, unclaimed name loads', () => {
    expect(appConfigNamespaces(['maps.ts', 'app2.ts'])).toEqual({ names: ['app2', 'maps'], issues: [], skipped: [] })
  })

  test('a name that is a framework key is refused, naming both files', () => {
    const { names, issues } = appConfigNamespaces(['featureFlags.ts', 'searchEngine.ts'])
    expect(names).toEqual([])
    expect(issues).toHaveLength(2)
    expect(issues[0]!.path).toBe('config/featureFlags.ts')
    expect(issues[0]!.message).toContain('config/feature-flags.ts')
    expect(issues[1]!.message).toContain('config/search-engine.ts')
  })

  test('a name that is not an identifier is skipped, not fatal, with the name that would work', () => {
    // Before namespaces every non-framework file in config/ was ignored; a
    // hyphenated helper or fixture there must not stop the app booting.
    const { names, issues, skipped } = appConfigNamespaces(['my-maps.ts', 'editor-sibling.ts'])
    expect(names).toEqual([])
    expect(issues).toEqual([])
    expect(skipped).toHaveLength(2)
    expect(skipped).toEqual(expect.arrayContaining([
      { path: 'config/editor-sibling.ts', message: expect.stringContaining('config/editorSibling.ts') },
      { path: 'config/my-maps.ts', message: expect.stringContaining('config/myMaps.ts') },
    ]))
  })

  test('names that would break the config object are refused', () => {
    // (`__proto__.ts` never gets this far: a leading `_` marks a helper.)
    const { names, issues } = appConfigNamespaces(['then.ts', 'constructor.ts', 'toString.ts'])
    expect(names).toEqual([])
    expect(issues.map(issue => issue.path).sort()).toEqual(['config/constructor.ts', 'config/then.ts', 'config/toString.ts'])
  })
})

describe('a config file\'s validate export', () => {
  const run = (validate: (section: unknown) => unknown, section: unknown = { engine: 'typesense' }) =>
    runConfigValidators([{ key: 'maps', name: 'maps', validate }], { maps: section })

  test('nothing, true or an empty list is a pass', async () => {
    expect(await run(() => undefined)).toEqual([])
    expect(await run(() => true)).toEqual([])
    expect(await run(() => [])).toEqual([])
  })

  test('receives the section the file exported', async () => {
    let seen: unknown
    await run((section) => { seen = section }, { engine: 'meilisearch' })
    expect(seen).toEqual({ engine: 'meilisearch' })
  })

  test('messages and issues are reported under the section', async () => {
    expect(await run(() => 'engine is required')).toEqual([{ path: 'maps', message: 'engine is required' }])
    expect(await run(async () => [{ path: 'engine', message: 'unknown engine' }, 'second'])).toEqual([
      { path: 'maps.engine', message: 'unknown engine' },
      { path: 'maps', message: 'second' },
    ])
  })

  test('false and a throw are issues, not crashes', async () => {
    expect(await run(() => false)).toEqual([{ path: 'maps', message: 'rejected by validate() in config/maps.ts' }])
    expect(await run(() => { throw new Error('boom') })).toEqual([{ path: 'maps', message: 'validate() in config/maps.ts threw: boom' }])
  })
})

describe('booting an app with its own config namespaces', () => {
  test('config/maps.ts is config.maps, beside a second namespace, and the source names them', async () => {
    const root = project({
      'config/maps.ts': `export default { engine: 'typesense' }\n`,
      'config/app2.ts': `export default { colour: 'blue' }\n`,
      'config/app.ts': `export default { name: 'Namespaced' }\n`,
    })
    const { out, stderr } = await boot(root, ['maps', 'app2'])

    expect(out.error, stderr).toBeNull()
    expect(out.values).toEqual({ maps: { engine: 'typesense' }, app2: { colour: 'blue' } })
    expect(out.source).toMatchObject({ from: 'files', loaded: ['app', 'app2', 'maps'], app: ['app2', 'maps'], failed: [] })
    expect(out.described).toContain('app namespaces: config.app2, config.maps')
  }, 30_000)

  test('tool config files are not loaded as namespaces', async () => {
    const root = project({
      'config/maps.ts': `export default { engine: 'typesense' }\n`,
      'config/lint.ts': `throw new Error('lint.ts must not be imported by the config loader')\n`,
    })
    const { out, stderr } = await boot(root, ['maps', 'lint'])

    expect(out.error, stderr).toBeNull()
    expect(out.values.lint).toBeUndefined()
    expect(out.source.failed).toEqual([])
  }, 30_000)

  test('a file named after a framework key does not shadow it, and the boot error names both files', async () => {
    const root = project({
      'config/featureFlags.ts': `export default { shadowed: true }\n`,
    })
    const { out, stderr } = await boot(root, ['featureFlags'])

    expect(out.error).toContain('config/featureFlags.ts')
    expect(out.error).toContain('config/feature-flags.ts')
    expect(stderr).toContain('config/featureFlags.ts')
    expect(out.values.featureFlags?.shadowed).toBeUndefined()
  }, 30_000)

  test('with validation skipped, a refused file is still not loaded, and says so', async () => {
    const root = project({
      'config/featureFlags.ts': `export default { shadowed: true }\n`,
      'config/my-maps.ts': `export default { engine: 'typesense' }\n`,
    })
    const { out, stderr } = await boot(root, ['featureFlags', 'my-maps'], { env: { SKIP_CONFIG_VALIDATION: 'true' } })

    expect(out.error).toBeNull()
    expect(out.values.featureFlags?.shadowed).toBeUndefined()
    expect(out.values['my-maps']).toBeUndefined()
    expect(stderr).toContain('config/my-maps.ts')
    expect(stderr).toContain('not loaded')
  }, 30_000)

  test('a validate export runs at boot with the framework validators', async () => {
    const failing = project({
      'config/maps.ts': `
        export const validate = maps => maps.engine === 'typesense' || maps.engine === 'meilisearch' ? undefined : [{ path: 'engine', message: 'expected typesense or meilisearch' }]
        export default { engine: 'elastic' }
      `,
    })
    const passing = project({
      'config/maps.ts': `
        export const validate = maps => maps.engine === 'typesense' ? undefined : 'wrong engine'
        export default { engine: 'typesense' }
      `,
    })

    const failed = await boot(failing, ['maps'])
    expect(failed.out.error).toContain('maps.engine: expected typesense or meilisearch')

    const passed = await boot(passing, ['maps'])
    expect(passed.out.error, passed.stderr).toBeNull()
    expect(passed.out.values.maps).toEqual({ engine: 'typesense' })
  }, 30_000)

  test('bundled mode reads the same namespace from the compiled-in loader', async () => {
    const root = project({})
    writeFileSync(join(root, 'bundled-maps.ts'), `export default { engine: 'typesense' }\n`)
    const { out, stderr } = await boot(root, ['maps'], {
      prelude: `
        const { registerBundledConfig } = await import(${JSON.stringify(sourcesEntry)})
        registerBundledConfig({ maps: () => import(${JSON.stringify(join(root, 'bundled-maps.ts'))}) })
      `,
    })

    expect(out.error, stderr).toBeNull()
    expect(out.values.maps).toEqual({ engine: 'typesense' })
    expect(out.source).toEqual({ from: 'bundled', loaded: ['maps'], app: ['maps'], failed: [] })
  }, 30_000)
})

describe('describeConfigSource with app namespaces', () => {
  test('lists them after the files', () => {
    expect(describeConfigSource({ from: 'bundled', loaded: ['app', 'maps'], app: ['maps'], failed: [] }))
      .toBe('config: app.ts, maps.ts compiled into the app; app namespaces: config.maps; framework defaults for the rest')
  })
})
