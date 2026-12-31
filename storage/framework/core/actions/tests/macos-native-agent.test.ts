import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { resolveMacosDesktop } from '@stacksjs/desktop-build'
import { appBundleFiles, appClientScripts, appConfigFiles, appMigrationFiles, appSchemaDump, buddyMigrateCommand, craftSupportsMaps, craftSupportsRouteBundles, craftSupportsWebkit, macosAgentDevManifest, macosAgentEntry, macosHostMinimumVersionProblem } from '../src/build/macos-native'

/**
 * The build side of `macos.agent` and `macos.webkit`: which routes the agent
 * bundles, the manifest a development run starts from, and whether the Craft
 * in use can link WebKit at all.
 */

const browser = { appName: 'Browser', bundleId: 'com.stacksjs.browser', nativeScreens: ['Main'], agent: true }

describe('craftSupportsWebkit', () => {
  test('recognises the option in source and once minified', () => {
    expect(craftSupportsWebkit('if (options.webkit) args.push("-framework", "WebKit")')).toBe(true)
    expect(craftSupportsWebkit('e.webkit&&t.push("-framework","WebKit")')).toBe(true)
    expect(craftSupportsWebkit('const { outdir, webkit } = options')).toBe(true)
  })

  test('a host that only mentions WebKit in a comment does not count', () => {
    expect(craftSupportsWebkit('/** Compile Craft\'s AppKit host. No WebKit. */')).toBe(false)
  })

  /*
   * The real question: does the craft-native this framework resolves take the
   * option yet? Craft is adding it separately; until a release carries it, this
   * says so instead of passing on a host that would build without WebKit.
   */
  let source = ''
  try {
    const desktop = Bun.resolveSync('@stacksjs/desktop-build/package.json', import.meta.dir)
    source = readFileSync(Bun.resolveSync('craft-native/macos', dirname(desktop)), 'utf8')
  }
  catch {}
  const supported = source !== '' && craftSupportsWebkit(source)
  if (!supported)
    console.warn('[macos-native-agent.test] skipping: the installed craft-native buildMacOSNative does not accept `webkit` yet. Raise the craft-native floor in core/desktop/package.json once a release links WebKit.')
  test.skipIf(!supported)('the installed craft-native links WebKit when asked', () => {
    expect(craftSupportsWebkit(source)).toBe(true)
  })
})

describe('craftSupportsMaps', () => {
  test('recognises the option in source and once minified', () => {
    expect(craftSupportsMaps("if (options.maps) flags.push('-D', 'CRAFT_MAPS')")).toBe(true)
    expect(craftSupportsMaps('e.maps&&t.push("-D","CRAFT_MAPS")')).toBe(true)
    expect(craftSupportsMaps('const { outdir, maps } = options')).toBe(true)
  })

  test('a host that only mentions maps in prose does not count', () => {
    expect(craftSupportsMaps('/** Compile Craft\'s AppKit host; no maps here. */')).toBe(false)
    expect(craftSupportsMaps('const sourcemaps = true')).toBe(false)
  })
})

describe('craftSupportsRouteBundles', () => {
  test('recognises the exported nativeRouteBundles capability marker', () => {
    expect(craftSupportsRouteBundles('export const nativeRouteBundles = true')).toBe(true)
    expect(craftSupportsRouteBundles('var t=!0;export{t as nativeRouteBundles};')).toBe(true)
    expect(craftSupportsRouteBundles('export function buildMacOSNative() {}')).toBe(false)
  })
})

describe('the agent entry', () => {
  test('app/Desktop/Agent.ts by convention, nothing when the project has none', () => {
    const root = mkdtempSync(join(tmpdir(), 'stacks-agent-entry-'))
    try {
      const config = resolveMacosDesktop(browser, '1.0.0')
      expect(macosAgentEntry(root, config)).toBeUndefined()
      mkdirSync(join(root, 'app/Desktop'), { recursive: true })
      writeFileSync(join(root, 'app/Desktop/Agent.ts'), '')
      expect(macosAgentEntry(root, config)).toBe(join(root, 'app/Desktop/Agent.ts'))
      expect(macosAgentEntry(root, resolveMacosDesktop({ ...browser, agent: false, url: 'https://x.example' }, '1.0.0'))).toBeUndefined()
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('a configured entry that does not exist fails the build by name', () => {
    expect(() => macosAgentEntry('/nowhere', resolveMacosDesktop({ ...browser, agent: { entry: 'agent/routes.ts' } }, '1.0.0'))).toThrow('agent/routes.ts')
  })
})

describe('the development manifest', () => {
  test('loads the project routes from the project, with the host and screens just built', () => {
    const manifest = macosAgentDevManifest(resolveMacosDesktop({ ...browser, agent: { port: 4810, staticDir: 'storage/web' } }, '1.2.0'), { root: '/p', host: '/p/host', nativeBundle: '/p/screens.js' })
    expect(manifest).toMatchObject({ appName: 'Browser', version: '1.2.0', host: '/p/host', nativeBundle: '/p/screens.js', port: 4810, staticDir: '/p/storage/web', projectRoot: '/p', appRoutes: true })
    expect(manifest.hostArguments).not.toContain('--api-url')
  })

  test('names each runtime resource by its path in the project', () => {
    const config = resolveMacosDesktop({ ...browser, agent: { resources: { lists: 'node_modules/lib/webkit', 'rules.json': '/abs/rules.json' } } }, '1.0.0')
    expect(macosAgentDevManifest(config, { root: '/p', host: '/h', nativeBundle: '/s' }).resources).toEqual({ 'lists': '/p/node_modules/lib/webkit', 'rules.json': '/abs/rules.json' })
    expect(macosAgentDevManifest(resolveMacosDesktop({ ...browser, agent: true }, '1.0.0'), { root: '/p', host: '/h', nativeBundle: '/s' }).resources).toBeUndefined()
  })

  test('appRoutes: false serves only the agent entry', () => {
    expect(macosAgentDevManifest(resolveMacosDesktop({ ...browser, agent: { appRoutes: false } }, '1.0.0'), { root: '/p', host: '/h', nativeBundle: '/s' }).appRoutes).toBe(false)
  })
})

// stacksjs/stacks#3368: what a compiled app carries of the project, the same
// for the macOS agent and the web view one.
describe('appBundleFiles', () => {
  test('the registry\'s route files, the actions they and the agent name, and every middleware', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stacks-app-bundle-'))
    try {
      const put = (path: string, body: string) => {
        mkdirSync(dirname(join(root, path)), { recursive: true })
        writeFileSync(join(root, path), body)
      }
      put('app/Routes.ts', "export default { api: { path: 'api', middleware: 'auth' }, web: 'web' }\n")
      put('routes/api.ts', "route.post('/queue', 'Actions/QueueAction')\n")
      put('routes/web.ts', "route.get('/', 'Actions/HomeAction')\n")
      put('app/Desktop/Agent.ts', "route.get('/native', 'Actions/NativeAction')\n")
      put('app/Actions/QueueAction.ts', 'export default {}\n')
      put('app/Actions/NativeAction.ts', 'export default {}\n')
      put('storage/framework/defaults/app/Actions/HomeAction.ts', 'export default {}\n')
      put('storage/framework/defaults/app/Middleware/Auth.ts', 'export default {}\n')
      put('app/Middleware/Auth.ts', 'export default {}\n')
      put('app/Middleware/Team.ts', 'export default {}\n')
      put('storage/framework/defaults/app/Validators/IsoDate.ts', 'export default {}\n')
      put('storage/framework/defaults/app/Validators/Unique.ts', 'export default {}\n')
      put('storage/framework/defaults/app/Validators.ts', "export default { 'iso-date': 'IsoDate' }\n")
      put('app/Validators/IsoDate.ts', 'export default {}\n')
      put('app/Validators/Postline/ChannelHandle.ts', 'export default {}\n')
      put('app/Validators/Postline/ChannelHandle.test.ts', 'export default {}\n')
      put('app/Validators/index.ts', 'export default {}\n')
      put('app/Validators.ts', "export default { 'channel-handle': 'Postline/ChannelHandle' }\n")

      const files = await appBundleFiles(root, [join(root, 'app/Desktop/Agent.ts')])

      expect(files.routes).toEqual([
        { file: join(root, 'routes/api.ts'), prefix: '/api', middleware: ['auth'] },
        { file: join(root, 'routes/web.ts') },
      ])
      expect(files.actions).toEqual({
        'Actions/QueueAction': join(root, 'app/Actions/QueueAction.ts'),
        'Actions/HomeAction': join(root, 'storage/framework/defaults/app/Actions/HomeAction.ts'),
        'Actions/NativeAction': join(root, 'app/Actions/NativeAction.ts'),
      })
      // The app's middleware replaces the default of the same name.
      expect(files.middleware).toEqual({ Auth: join(root, 'app/Middleware/Auth.ts'), Team: join(root, 'app/Middleware/Team.ts') })
      // The app's validators override defaults of the same key, include nested
      // subdirectories, and skip tests and barrel files (stacksjs/stacks#3768).
      expect(files.validators).toEqual({
        'IsoDate': join(root, 'app/Validators/IsoDate.ts'),
        'Postline/ChannelHandle': join(root, 'app/Validators/Postline/ChannelHandle.ts'),
        'Unique': join(root, 'storage/framework/defaults/app/Validators/Unique.ts'),
      })
      // Defaults first, user second so app/Validators.ts overrides framework aliases.
      expect(files.validatorAliases).toEqual([
        join(root, 'storage/framework/defaults/app/Validators.ts'),
        join(root, 'app/Validators.ts'),
      ])
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('prunes unreferenced framework default middleware while keeping Csrf, referenced defaults, and all app middleware', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stacks-app-bundle-mw-'))
    try {
      const put = (path: string, body: string) => {
        mkdirSync(dirname(join(root, path)), { recursive: true })
        writeFileSync(join(root, path), body)
      }
      put('app/Routes.ts', "export default { desktop: { path: 'desktop', prefix: '/api/desktop' } }\n")
      put('routes/desktop.ts', "route.get('/ping', 'Actions/PingAction').middleware('throttle:60,1')\n")
      put('app/Actions/PingAction.ts', 'export default {}\n')
      put('storage/framework/defaults/app/Middleware.ts', "export default { csrf: 'Csrf', auth: 'Auth', throttle: 'Throttle', waf: 'Waf' }\n")
      for (const name of ['Csrf', 'Auth', 'Throttle', 'Waf'])
        put(`storage/framework/defaults/app/Middleware/${name}.ts`, 'export default {}\n')
      put('app/Middleware/CustomDesktop.ts', 'export default {}\n')

      const files = await appBundleFiles(root)
      expect(Object.keys(files.middleware).sort()).toEqual(['Csrf', 'CustomDesktop', 'Throttle'])

      // Dynamic middleware expression falls back conservatively to all defaults.
      put('routes/desktop.ts', "const mw = 'auth'; route.get('/ping', 'Actions/PingAction').middleware(mw)\n")
      const fallback = await appBundleFiles(root)
      expect(Object.keys(fallback.middleware).sort()).toEqual(['Auth', 'Csrf', 'CustomDesktop', 'Throttle', 'Waf'])
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// stacksjs/stacks#3368: a compiled app has no config/ beside it, so the
// entry names each config file the loader reads, and only those.
describe('appConfigFiles', () => {
  test('every config file the loader reads that the project has, including stx\'s other name', () => {
    const root = mkdtempSync(join(tmpdir(), 'stacks-app-config-'))
    try {
      mkdirSync(join(root, 'config'))
      for (const name of ['app', 'database', 'feature-flags', 'stx', 'desktop', 'lint', 'maps', '_helpers'])
        writeFileSync(join(root, 'config', `${name}.ts`), 'export default {}\n')

      // `maps` is the app's own namespace (stacksjs/stacks#3582); `desktop`
      // and `lint` belong to tools that read them directly, and `_helpers`
      // is a helper, so none of those is compiled in.
      expect(appConfigFiles(root)).toEqual({
        'app': join(root, 'config/app.ts'),
        'database': join(root, 'config/database.ts'),
        'feature-flags': join(root, 'config/feature-flags.ts'),
        'maps': join(root, 'config/maps.ts'),
        'stx': join(root, 'config/stx.ts'),
      })
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('a project with no config/ carries none', () => {
    const root = mkdtempSync(join(tmpdir(), 'stacks-app-config-'))
    try { expect(appConfigFiles(root)).toEqual({}) }
    finally { rmSync(root, { recursive: true, force: true }) }
  })
})

// stacksjs/stacks#3368: the migrations a compiled app applies are exactly
// the ones buddy migrate applies, which skips those of features the app has
// not installed. So they are read from a scratch run, not chosen here.
describe('appMigrationFiles', () => {
  const project = () => {
    const root = mkdtempSync(join(tmpdir(), 'stacks-app-migrations-'))
    mkdirSync(join(root, 'database/migrations'), { recursive: true })
    for (const name of ['0000000001-create-posts-table.sql', '0000000002-create-carts-table.sql', '0000000003-create-tags-table.sql'])
      writeFileSync(join(root, 'database/migrations', name), '-- sql\n')
    return root
  }

  test('lists what buddy migrate applied to a scratch database, in order, as files', async () => {
    const root = project()
    const calls: Array<{ command: string[], env: Record<string, string | undefined> }> = []
    try {
      const files = await appMigrationFiles(root, (command, env) => {
        calls.push({ command, env })
        const db = new Database(env.DB_DATABASE_PATH!)
        db.exec('CREATE TABLE migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, migration TEXT)')
        // The commerce table is left out, as buddy migrate leaves out an uninstalled feature.
        db.exec("INSERT INTO migrations (migration) VALUES ('0000000001-create-posts-table.sql'), ('0000000003-create-tags-table.sql')")
        db.close()
        return { exitCode: 0, output: '' }
      })

      expect(files).toEqual({
        '0000000001-create-posts-table.sql': join(root, 'database/migrations/0000000001-create-posts-table.sql'),
        '0000000003-create-tags-table.sql': join(root, 'database/migrations/0000000003-create-tags-table.sql'),
      })
      expect(calls[0]!.command).toEqual(['./buddy', 'migrate', '--no-generate'])
      expect(calls[0]!.env.DB_CONNECTION).toBe('sqlite')
      // A scratch file, never the project's own database.
      expect(calls[0]!.env.DB_DATABASE_PATH!.startsWith(root)).toBe(false)
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('fails the build when buddy migrate fails, with its output', async () => {
    const root = project()
    try {
      await expect(appMigrationFiles(root, () => ({ exitCode: 1, output: 'no such column: title' }))).rejects.toThrow('no such column: title')
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('leaves the migrations the schema dump records to the dump', async () => {
    const root = project()
    mkdirSync(join(root, 'database/schema'), { recursive: true })
    writeFileSync(join(root, 'database/schema/sqlite-schema.sql'), "INSERT OR IGNORE INTO migrations (migration, batch) VALUES ('0000000000-create-users-table.sql', 1);\n")
    try {
      const files = await appMigrationFiles(root, (_command, env) => {
        const db = new Database(env.DB_DATABASE_PATH!)
        db.exec("CREATE TABLE migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, migration TEXT); INSERT INTO migrations (migration) VALUES ('0000000000-create-users-table.sql'), ('0000000001-create-posts-table.sql')")
        db.close()
        return { exitCode: 0, output: '' }
      })

      expect(files).toEqual({ '0000000001-create-posts-table.sql': join(root, 'database/migrations/0000000001-create-posts-table.sql') })
      expect(appSchemaDump(root)).toBe(join(root, 'database/schema/sqlite-schema.sql'))
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('reads a folder of the app\'s own, and never the site\'s migrations or dump', async () => {
    const root = project()
    mkdirSync(join(root, 'database/schema'), { recursive: true })
    writeFileSync(join(root, 'database/schema/sqlite-schema.sql'), "INSERT OR IGNORE INTO migrations (migration, batch) VALUES ('0000000001-create-connections-table.sql', 1);\n")
    mkdirSync(join(root, 'database/desktop'), { recursive: true })
    writeFileSync(join(root, 'database/desktop/0000000001-create-connections-table.sql'), '-- sql\n')
    const calls: Array<Record<string, string | undefined>> = []
    try {
      const files = await appMigrationFiles(root, (_command, env) => {
        calls.push(env)
        const db = new Database(env.DB_DATABASE_PATH!)
        db.exec("CREATE TABLE migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, migration TEXT); INSERT INTO migrations (migration) VALUES ('0000000001-create-connections-table.sql')")
        db.close()
        return { exitCode: 0, output: '' }
      }, 'database/desktop')

      expect(files).toEqual({ '0000000001-create-connections-table.sql': join(root, 'database/desktop/0000000001-create-connections-table.sql') })
      expect(calls[0]!.DB_MIGRATIONS_PATH).toBe(join(root, 'database/desktop'))
      expect(calls[0]!.DB_SCHEMA_PATH).toBe(join(root, 'database/desktop/schema'))
      expect(appSchemaDump(root, 'database/desktop')).toBeUndefined()

      mkdirSync(join(root, 'database/desktop/schema'))
      writeFileSync(join(root, 'database/desktop/schema/sqlite-schema.sql'), '-- sql\n')
      expect(appSchemaDump(root, 'database/desktop')).toBe(join(root, 'database/desktop/schema/sqlite-schema.sql'))
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('fails the build when the app\'s own migrations folder is missing', async () => {
    const root = project()
    try {
      await expect(appMigrationFiles(root, () => ({ exitCode: 0, output: '' }), 'database/desktop')).rejects.toThrow('agent.database.migrations does not exist')
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('uses bun + buddy cli.js on Windows instead of the POSIX ./buddy shim', () => {
    const root = project()
    try {
      const cli = join(root, 'node_modules/@stacksjs/buddy/dist/cli.js')
      mkdirSync(dirname(cli), { recursive: true })
      writeFileSync(cli, '')
      expect(buddyMigrateCommand(root, 'win32', 'C:\\bun.exe')).toEqual(['C:\\bun.exe', cli, 'migrate', '--no-generate'])
      expect(buddyMigrateCommand(root, 'darwin', '/bin/bun')).toEqual(['./buddy', 'migrate', '--no-generate'])
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('fails the build when the ledger names a migration that is not on disk', async () => {
    const root = project()
    try {
      await expect(appMigrationFiles(root, (_command, env) => {
        const db = new Database(env.DB_DATABASE_PATH!)
        db.exec("CREATE TABLE migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, migration TEXT); INSERT INTO migrations (migration) VALUES ('0000000009-gone.sql')")
        db.close()
        return { exitCode: 0, output: '' }
      })).rejects.toThrow('0000000009-gone.sql')
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// stacksjs/stacks#3368: the scripts a page loads as /assets/scripts/x.ts are
// bundled for the browser, by the URL the page asks for.
describe('appClientScripts', () => {
  test('bundles each script a page names, with what it imports, and nothing it does not name', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stacks-client-scripts-'))
    const out = mkdtempSync(join(tmpdir(), 'stacks-client-scripts-out-'))
    try {
      const put = (path: string, body: string) => {
        mkdirSync(dirname(join(root, path)), { recursive: true })
        writeFileSync(join(root, path), body)
      }
      put('resources/layouts/default.stx', '<script type="module" src="/assets/scripts/app.ts"></script>\n')
      put('resources/views/editor.stx', "<script type='module' src='/assets/scripts/editor/main.ts'></script>\n")
      put('resources/assets/scripts/app.ts', "import { greet } from './greet'\ndocument.title = greet('desk')\n")
      put('resources/assets/scripts/greet.ts', 'export const greet = (who: string): string => `hello ${who}`\n')
      put('resources/assets/scripts/editor/main.ts', 'const lines: number = 3\nconsole.log(lines)\n')
      put('resources/assets/scripts/unused.ts', 'console.log("never")\n')

      const scripts = await appClientScripts(root, out)

      expect(Object.keys(scripts).sort()).toEqual(['/assets/scripts/app.ts', '/assets/scripts/editor/main.ts'])
      const app = readFileSync(scripts['/assets/scripts/app.ts']!, 'utf8')
      expect(app).toContain('hello')
      expect(app).not.toContain('./greet')
      expect(scripts['/assets/scripts/app.ts']!.endsWith('.js')).toBe(true)
      // Type annotations are gone: it is JavaScript.
      expect(readFileSync(scripts['/assets/scripts/editor/main.ts']!, 'utf8')).not.toContain(': number')
    }
    finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(out, { recursive: true, force: true })
    }
  })

  test('keeps deferred TypeScript modules at their browser URLs, including nested and cyclic references', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stacks-client-scripts-'))
    try {
      const put = (path: string, contents: string) => {
        const file = join(root, 'resources', path)
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, contents)
      }
      put('views/home.stx', '<script type="module" src="/assets/scripts/main.ts"></script>')
      put('assets/scripts/main.ts', `
        import { editor } from './helper'
        document.addEventListener('click', () => {
          void import(editor.href)
          void import('/assets/scripts/direct.ts')
        })
      `)
      put('assets/scripts/helper.ts', `
        export const editor = new URL('/assets/scripts/nested/editor.ts', import.meta.url)
      `)
      put('assets/scripts/direct.ts', `export const label: string = 'deferred browser module'`)
      put('assets/scripts/nested/editor.ts', `
        export const again = () => import('/assets/scripts/main.ts')
        export const controls = () => import('/assets/scripts/nested/controls.ts')
      `)
      put('assets/scripts/nested/controls.ts', 'export const limit: number = 3')
      put('assets/scripts/unused.ts', 'throw new Error("Unreferenced script")')

      const scripts = await appClientScripts(root, join(root, 'out'))
      expect(Object.keys(scripts).sort()).toEqual([
        '/assets/scripts/direct.ts',
        '/assets/scripts/main.ts',
        '/assets/scripts/nested/controls.ts',
        '/assets/scripts/nested/editor.ts',
      ])
      const main = readFileSync(scripts['/assets/scripts/main.ts']!, 'utf8')
      expect(main).toContain('/assets/scripts/nested/editor.ts')
      expect(main).toContain('/assets/scripts/direct.ts')
      expect(main).not.toContain('deferred browser module')
      expect(readFileSync(scripts['/assets/scripts/direct.ts']!, 'utf8')).toContain('deferred browser module')
      expect(readFileSync(scripts['/assets/scripts/nested/controls.ts']!, 'utf8')).not.toContain(': number')
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('discovers optional asset imports inside client scripts owned by a view', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stacks-view-client-scripts-'))
    try {
      const put = (path: string, contents: string) => {
        const file = join(root, 'resources', path)
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, contents)
      }
      put('views/editor.stx', `
        <script server>
          const initial = 'title'
          const load = () => import('/assets/scripts/server-only.ts')
        </script>
        <script client>
          import type { Format } from '/assets/scripts/types-only.ts'
          import { type Options } from '/assets/scripts/named-type-import.ts'
          export { type Word } from '/assets/scripts/named-type-export.ts'
          const title: string = {{ initial }}
          const editor = new URL('/assets/scripts/editor.ts', import.meta.url)
          const launch = () => import(editor.href)
          const preview = () => import('/assets/scripts/preview.ts')
        </script>
        <script type="application/json">{"path":"/assets/scripts/data-only.ts"}</script>
        <script>
          const share = () => import('/assets/scripts/share.ts')
        </script>
      `)
      for (const name of ['editor', 'preview', 'share'])
        put(`assets/scripts/${name}.ts`, `export const value: string = '${name}'`)

      const scripts = await appClientScripts(root, join(root, 'out'))
      expect(Object.keys(scripts).sort()).toEqual([
        '/assets/scripts/editor.ts', '/assets/scripts/preview.ts', '/assets/scripts/share.ts',
      ])
      expect(readFileSync(scripts['/assets/scripts/editor.ts']!, 'utf8')).not.toContain(': string')
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('fails the build when a page names a script that is not there', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stacks-client-scripts-'))
    try {
      mkdirSync(join(root, 'resources/views'), { recursive: true })
      writeFileSync(join(root, 'resources/views/home.stx'), '<script type="module" src="/assets/scripts/missing.ts"></script>\n')
      await expect(appClientScripts(root, join(root, 'out'))).rejects.toThrow('resources/assets/scripts/missing.ts')
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
describe('macOS AppKit executable deployment target', () => {
  test('requires each built architecture to support the declared minimum', () => {
    expect(macosHostMinimumVersionProblem('  minos 13.0\n    sdk 27.2\n', '13')).toBeUndefined()
    expect(macosHostMinimumVersionProblem('  minos 13.0\n  minos 12.6\n', '13.0.0')).toBeUndefined()
    expect(macosHostMinimumVersionProblem('  minos 13.0\n  minos 14.1\n', '13.0')).toContain('requires macOS 14.1')
    expect(macosHostMinimumVersionProblem('  minos 13.0.1\n', '13.0')).toContain('requires macOS 13.0.1')
    expect(macosHostMinimumVersionProblem('no build version', '13.0')).toContain('could not be verified')
  })
})
