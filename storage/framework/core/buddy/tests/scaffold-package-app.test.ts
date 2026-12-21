// What `buddy new` leaves in a package-based app, measured against this
// repository's real files: the app is a download of this repository, so a
// script, preload or import added here later is exactly what a new app gets.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  adoptPackagedDefaults,
  appPackageOverrides,
  appPackageScripts,
  applyAppPackageOverrides,
  applyPackageAppTsconfig,
  defaultsSpecifier,
  FRAMEWORK_ONLY_PATHS,
  ignoreDefaults,
  PACKAGED_FRAMEWORK_TSCONFIG,
  pruneFrameworkOnlyFiles,
  prunePackagedFrameworkFiles,
  rewriteDefaultsImports,
  rewriteCoreContentPaths,
  rewriteDefaultsModulePaths,
  stripFrameworkManifestCredits,
  unignoreDefaults,
} from '../src/scaffold-package-app'

const REPO = join(import.meta.dir, '../../../../..')

let app: string

beforeEach(() => {
  app = mkdtempSync(join(tmpdir(), 'stacks-scaffold-package-app-'))
})

afterEach(() => {
  rmSync(app, { recursive: true, force: true })
})

function copy(path: string): void {
  cpSync(join(REPO, path), join(app, path), { recursive: true })
}

function write(path: string, contents: string): void {
  mkdirSync(join(app, path, '..'), { recursive: true })
  writeFileSync(join(app, path), contents)
}

describe('framework-only files', () => {
  test('drops framework scan exceptions and keeps the app security config', () => {
    copy('.security-ignore.json')
    copy('config/security.ts')

    expect(pruneFrameworkOnlyFiles(app)).toEqual(['.security-ignore.json'])
    expect(existsSync(join(app, 'config/security.ts'))).toBe(true)
  })

  test('strips the framework changelog repository from current and older templates', () => {
    copy('config/changelog.ts')
    write('logsmith.config.ts', 'export default { repo: "stacksjs/stacks" }')
    expect(pruneFrameworkOnlyFiles(app)).toEqual(['config/changelog.ts', 'logsmith.config.ts'])
  })

  test('every listed path still exists in the repository', () => {
    // A path that moved would silently start shipping to apps again.
    expect(FRAMEWORK_ONLY_PATHS.filter(path => !existsSync(join(REPO, path)))).toEqual([])
  })

  test('the scripts an app keeps do not reach into what it no longer has', () => {
    const { scripts } = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'))
    const { scripts: kept, removed } = appPackageScripts(scripts)

    expect(removed.length).toBeGreaterThan(0)
    const broken = Object.entries(kept).filter(([, command]) =>
      /\bbench\/|\.github\/scripts|tsconfig\.(?:framework|defaults|type-tests)\.json|storage\/framework\/(?:core|defaults|scripts\/publish)/.test(command))
    expect(broken).toEqual([])

    expect(kept.typecheck).toBe('bun run typecheck:app')
    expect(kept.dev).toBe(scripts.dev)
    expect(kept.test).toBe(scripts.test)
    expect(Object.keys(kept).some(name => name.startsWith('docs:') || name.startsWith('bench'))).toBe(false)
  })
})

describe('the framework defaults', () => {
  test('the app\'s own imports of the tree become package specifiers', () => {
    copy('app/Routes.ts')
    copy('config/remote.ts')
    const has = (path: string) => existsSync(join(REPO, 'storage/framework/defaults', path))

    const touched = rewriteDefaultsImports(app, has)

    expect(touched.sort()).toEqual(['app/Routes.ts', 'config/remote.ts'])
    const routes = readFileSync(join(app, 'app/Routes.ts'), 'utf8')
    expect(routes).toContain('from \'@stacksjs/defaults/app/Routes.ts\'')
    expect(routes).not.toContain('storage/framework/defaults/app/Routes\'')
    expect(readFileSync(join(app, 'config/remote.ts'), 'utf8'))
      .toContain('from \'@stacksjs/defaults/app/Actions/Dashboard/Remote/remote-commands.ts\'')
  })

  test('a path in a comment or a glob is not an import, and is left alone', () => {
    write('config/css.ts', [
      '// see storage/framework/defaults/resources/views',
      'export default { content: [\'./storage/framework/defaults/resources/views/**/*.stx\'] }',
      'import x from \'~/storage/framework/defaults/functions/toasts\'',
    ].join('\n'))

    rewriteDefaultsImports(app, path => path === 'functions/toasts.ts')

    expect(readFileSync(join(app, 'config/css.ts'), 'utf8').split('\n')).toEqual([
      '// see storage/framework/defaults/resources/views',
      'export default { content: [\'./storage/framework/defaults/resources/views/**/*.stx\'] }',
      'import x from \'@stacksjs/defaults/functions/toasts.ts\'',
    ])
  })

  test('adds .ts only where the package has that file', () => {
    expect(defaultsSpecifier('app/Routes', () => true)).toBe('@stacksjs/defaults/app/Routes.ts')
    expect(defaultsSpecifier('app/Routes.ts', () => true)).toBe('@stacksjs/defaults/app/Routes.ts')
    expect(defaultsSpecifier('resources/plugins/preloader', () => false)).toBe('@stacksjs/defaults/resources/plugins/preloader')
  })

  test('the preloader and the stx plugin are named by package', () => {
    copy('bunfig.toml')
    copy('config/ui.ts')

    // Fails if either file stops naming the tree the way the rewrite expects.
    expect(rewriteDefaultsModulePaths(app).sort()).toEqual(['bunfig.toml', 'config/ui.ts'])
    expect(readFileSync(join(app, 'bunfig.toml'), 'utf8')).toContain('"@stacksjs/defaults/resources/plugins/preloader"')
    expect(readFileSync(join(app, 'bunfig.toml'), 'utf8')).not.toContain('storage/framework/defaults')
    expect(readFileSync(join(app, 'config/ui.ts'), 'utf8')).toContain('\'@stacksjs/defaults/stx-components-plugin.ts\'')
  })

  test('the gitignore entry is added once and can be taken back out', () => {
    write('.gitignore', 'node_modules\n')

    expect(ignoreDefaults(app)).toBe(true)
    expect(ignoreDefaults(app)).toBe(false)
    expect(readFileSync(join(app, '.gitignore'), 'utf8').match(/^\/storage\/framework\/defaults$/gm)).toHaveLength(1)

    expect(unignoreDefaults(app)).toBe(true)
    expect(readFileSync(join(app, '.gitignore'), 'utf8')).not.toContain('storage/framework/defaults')
    expect(readFileSync(join(app, '.gitignore'), 'utf8')).toContain('node_modules')
  })

  test('the vendored tree is replaced by a link to the installed package', () => {
    write('package.json', '{"name":"app"}')
    write('node_modules/@stacksjs/defaults/package.json', '{"name":"@stacksjs/defaults","version":"1.0.0"}')
    write('node_modules/@stacksjs/defaults/app/Routes.ts', 'export default {}\n')
    write('storage/framework/defaults/app/Routes.ts', 'export default {}\n')
    write('app/Routes.ts', 'export { default } from \'../storage/framework/defaults/app/Routes\'\n')
    write('.gitignore', '')

    const adopted = adoptPackagedDefaults(app)

    const link = join(app, 'storage/framework/defaults')
    expect(adopted.removedTree).toBe(true)
    expect(adopted.linked).toBe(true)
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(readlinkSync(link)).toBe('../../node_modules/@stacksjs/defaults')
    expect(readFileSync(join(app, 'app/Routes.ts'), 'utf8')).toContain('\'@stacksjs/defaults/app/Routes.ts\'')
    expect(readFileSync(join(app, '.gitignore'), 'utf8')).toContain('/storage/framework/defaults')
    // The package itself is untouched.
    expect(existsSync(join(app, 'node_modules/@stacksjs/defaults/app/Routes.ts'))).toBe(true)
  })

  test('nothing in the defaults tree imports it through the project root', () => {
    // `~/storage/framework/defaults/...` exists only while the tree or its link
    // does. `@stacksjs/defaults/...` resolves in every layout.
    const offenders = Bun.spawnSync(['grep', '-rln', '~/storage/framework/defaults/', join(REPO, 'storage/framework/defaults'), '--include=*.ts', '--include=*.stx'])
      .stdout.toString().trim().split('\n').filter(Boolean)
    expect(offenders).toEqual([])
  })
})

test('a template import gets no .ts extension, which stx typecheck rejects', () => {
  write('resources/views/index.stx', '<script client>\nimport { useToasts } from \'~/storage/framework/defaults/functions/toasts\'\n</script>\n')

  rewriteDefaultsImports(app, () => true)

  expect(readFileSync(join(app, 'resources/views/index.stx'), 'utf8')).toContain('from \'@stacksjs/defaults/functions/toasts\'')
})

test('defaults migration preserves nested clones and worktrees while updating this application', () => {
  const source = 'export { default } from \'../storage/framework/defaults/app/Routes\'\n'
  write('.git', 'gitdir: /synthetic/outer-worktree\n')
  write('app/Routes.ts', source)
  write('packages/shared/app/Routes.ts', source)
  write('.claude/worktrees/other/.git', 'gitdir: /synthetic/other-worktree\n')
  write('.claude/worktrees/other/app/Routes.ts', source)
  write('examples/other-clone/.git/config', '[core]\n')
  write('examples/other-clone/app/Routes.ts', source)

  expect(rewriteDefaultsImports(app, () => true).sort()).toEqual(['app/Routes.ts', 'packages/shared/app/Routes.ts'])
  for (const file of ['.claude/worktrees/other/app/Routes.ts', 'examples/other-clone/app/Routes.ts'])
    expect(readFileSync(join(app, file), 'utf8')).toBe(source)
  expect(readFileSync(join(app, 'app/Routes.ts'), 'utf8')).toContain('@stacksjs/defaults/app/Routes.ts')
  expect(readFileSync(join(app, 'packages/shared/app/Routes.ts'), 'utf8')).toContain('@stacksjs/defaults/app/Routes.ts')
})

test('content globs into the core point at the published package', () => {
  copy('config/css.ts')

  // Fails if config/css.ts stops naming the core path the rewrite expects.
  expect(rewriteCoreContentPaths(app)).toEqual(['config/css.ts'])
  const css = readFileSync(join(app, 'config/css.ts'), 'utf8')
  expect(css).not.toContain('storage/framework/core')
  expect(css).toContain('./node_modules/@stacksjs/error-handling/dist/views/**/*.{stx,html}')
})

test('the framework manifests an app keeps lose the framework\'s credits', () => {
  for (const dir of ['storage/framework', 'storage/framework/server', 'storage/framework/cloud', 'storage/framework/orm'])
    copy(`${dir}/package.json`)
  write('storage/framework/core/router/package.json', '{"name":"@stacksjs/router","author":"Chris Breuer"}')

  const touched = stripFrameworkManifestCredits(app)

  expect(touched).toContain('storage/framework/package.json')
  expect(touched).toContain('storage/framework/server/package.json')
  for (const file of touched) {
    const text = readFileSync(join(app, file), 'utf8')
    expect(text).not.toContain('chrisbbreuer')
    expect(text).not.toContain('github.com/stacksjs/stacks')
    // What the workspace runs on survives.
    expect(JSON.parse(text).name).toBeTruthy()
  }
  // A vendored framework package keeps its own.
  expect(readFileSync(join(app, 'storage/framework/core/router/package.json'), 'utf8')).toContain('Chris Breuer')
})

describe('an app does not inherit the framework\'s hold on STX', () => {
  // The framework repository overrides the STX packages to one release because
  // it is a workspace. `buddy new` copies its package.json, and with it the
  // override, which in an app only stops the app choosing a newer STX without
  // editing the override as well (stacksjs/stacks#3260).
  test('the STX overrides go, and anything else stays', () => {
    const template = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { overrides: Record<string, unknown> }
    const { overrides, removed } = appPackageOverrides(template.overrides)
    expect(removed.sort()).toEqual(['@stacksjs/components', '@stacksjs/desktop', '@stacksjs/sanitizer', '@stacksjs/stx', 'bun-plugin-stx'])
    expect(Object.keys(overrides).some(name => /stx|@stacksjs\/(?:components|desktop|sanitizer)$/.test(name))).toBe(false)
    // The template's other overrides are not this function's to judge.
    for (const [name, rule] of Object.entries(template.overrides)) {
      if (!removed.includes(name))
        expect(overrides[name]).toBe(rule)
    }
  })

  test('the app still declares the STX it runs, as ordinary dependencies', () => {
    // That is what keeps a new app on a tested release now that the framework
    // asks for "this release or newer": measured, an app that declares these
    // three installs one copy of all six at its own version.
    const template = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { dependencies: Record<string, string>, devDependencies: Record<string, string> }
    const declared = { ...template.devDependencies, ...template.dependencies }
    const version = declared['@stacksjs/stx']
    expect(version).toMatch(/^\d+\.\d+\.\d+$/)
    expect(declared['@stacksjs/components']).toBe(version)
    expect(declared['bun-plugin-stx']).toBe(version)
  })

  test('rewrites the manifest, and drops an overrides block it emptied', () => {
    const root = mkdtempSync(join(tmpdir(), 'stacks-app-overrides-'))
    try {
      const file = join(root, 'package.json')
      writeFileSync(file, JSON.stringify({ name: 'app', overrides: { '@stacksjs/stx': '0.2.842', 'bun-plugin-stx': '0.2.842', 'left-pad': '1.3.0' } }))
      expect(applyAppPackageOverrides(root).sort()).toEqual(['@stacksjs/stx', 'bun-plugin-stx'])
      expect(JSON.parse(readFileSync(file, 'utf8')).overrides).toEqual({ 'left-pad': '1.3.0' })

      writeFileSync(file, JSON.stringify({ name: 'app', overrides: { '@stacksjs/stx': '0.2.842' } }))
      expect(applyAppPackageOverrides(root)).toEqual(['@stacksjs/stx'])
      expect('overrides' in JSON.parse(readFileSync(file, 'utf8'))).toBe(false)

      // Nothing to remove: the file is not rewritten.
      const untouched = JSON.stringify({ name: 'app', overrides: { 'left-pad': '1.3.0' } })
      writeFileSync(file, untouched)
      expect(applyAppPackageOverrides(root)).toEqual([])
      expect(readFileSync(file, 'utf8')).toBe(untouched)
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('buddy new applies it when it trims the template', () => {
    const create = readFileSync(join(REPO, 'storage/framework/core/buddy/src/commands/create.ts'), 'utf8')
    expect(create).toContain('applyAppPackageOverrides(path)')
  })
})

describe('running storage/framework from installed packages (stacksjs/stacks#3689)', () => {
  test('applyPackageAppTsconfig points tsconfig.json at @stacksjs/defaults and removes copied tsconfigs', () => {
    writeFileSync(join(app, 'tsconfig.json'), '{\n  "extends": "./storage/framework/tsconfig.app.json"\n}\n')
    mkdirSync(join(app, 'storage/framework'), { recursive: true })
    writeFileSync(join(app, 'storage/framework/tsconfig.app.json'), '{}')
    writeFileSync(join(app, 'storage/framework/tsconfig.base.json'), '{}')
    writeFileSync(join(app, 'storage/framework/tsconfig.package-app.json'), '{}')

    expect(applyPackageAppTsconfig(app)).toBe(true)
    expect(readFileSync(join(app, 'tsconfig.json'), 'utf8')).toContain(`"extends": "${PACKAGED_FRAMEWORK_TSCONFIG}"`)
    expect(existsSync(join(app, 'storage/framework/tsconfig.app.json'))).toBe(false)
    expect(existsSync(join(app, 'storage/framework/tsconfig.base.json'))).toBe(false)
    expect(existsSync(join(app, 'storage/framework/tsconfig.package-app.json'))).toBe(false)
  })

  test('prunePackagedFrameworkFiles drops copied framework runtime files and gitignores staged server/', () => {
    for (const file of [
      'storage/framework/types/env.d.ts',
      'storage/framework/orm/routes.ts',
      'storage/framework/server/build.ts',
      'storage/framework/package.json',
      'storage/framework/browser-auto-imports.json',
      'storage/framework/Dockerfile',
      'storage/framework/.freezer',
      'storage/keys/.gitignore',
      'storage/logs/.gitignore',
    ]) {
      const full = join(app, file)
      mkdirSync(join(full, '..'), { recursive: true })
      writeFileSync(full, 'x')
    }

    const removed = prunePackagedFrameworkFiles(app)
    expect(removed).toEqual([
      'storage/framework/types',
      'storage/framework/orm',
      'storage/framework/server',
      'storage/framework/package.json',
      'storage/framework/browser-auto-imports.json',
      'storage/framework/Dockerfile',
      'storage/framework/.freezer',
    ])
    expect(existsSync(join(app, 'storage/framework/types'))).toBe(false)
    expect(existsSync(join(app, 'storage/framework/orm'))).toBe(false)
    expect(existsSync(join(app, 'storage/framework/server'))).toBe(false)
    expect(existsSync(join(app, 'storage/keys/.gitignore'))).toBe(true)
    expect(existsSync(join(app, 'storage/logs/.gitignore'))).toBe(true)
    expect(readFileSync(join(app, '.gitignore'), 'utf8')).toContain('/storage/framework/server')
  })

  test('prunePackagedFrameworkFiles takes the storage/framework workspace out of package.json and bun.lock with its manifest', () => {
    mkdirSync(join(app, 'storage/framework'), { recursive: true })
    writeFileSync(join(app, 'storage/framework/package.json'), '{ "name": "stacks-framework", "version": "1.2.3" }')
    writeFileSync(join(app, 'package.json'), `${JSON.stringify({ name: 'app', workspaces: ['storage/framework', 'storage/framework/libs/*', 'storage/framework/views/*'] }, null, 2)}\n`)
    writeFileSync(join(app, 'bun.lock'), [
      '{',
      '  "lockfileVersion": 1,',
      '  "workspaces": {',
      '    "": {',
      '      "name": "app",',
      '      "dependencies": {',
      '        "stacks": "^1.2.3",',
      '      },',
      '    },',
      '    "storage/framework": {',
      '      "name": "stacks-framework",',
      '      "version": "1.2.3",',
      '    },',
      '    "storage/framework/libs/components/stx": {',
      '      "name": "components",',
      '      "version": "0.0.0",',
      '    },',
      '  },',
      '  "packages": {',
      '    "stacks": ["stacks@1.2.3", "", {}, "sha512-x"],',
      '',
      '    "stacks-framework": ["stacks-framework@workspace:storage/framework"],',
      '',
      '    "components": ["components@workspace:storage/framework/libs/components/stx"],',
      '  }',
      '}',
      '',
    ].join('\n'))

    prunePackagedFrameworkFiles(app)

    const pkg = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'))
    expect(pkg.workspaces).toEqual(['storage/framework/libs/*', 'storage/framework/views/*'])
    const lock = readFileSync(join(app, 'bun.lock'), 'utf8')
    expect(lock).not.toContain('"storage/framework": {')
    expect(lock).not.toContain('stacks-framework')
    // Every other member, and every other package, is untouched.
    expect(lock).toContain('"storage/framework/libs/components/stx": {')
    expect(lock).toContain('"components": ["components@workspace:storage/framework/libs/components/stx"],')
    expect(lock).toContain('"stacks": ["stacks@1.2.3", "", {}, "sha512-x"],')
    expect(lock).not.toContain('\n\n\n')
  })

  test('prunePackagedFrameworkFiles leaves the workspaces alone when the manifest was never there', () => {
    const before = `${JSON.stringify({ name: 'app', workspaces: ['storage/framework', 'packages/*'] }, null, 2)}\n`
    writeFileSync(join(app, 'package.json'), before)
    prunePackagedFrameworkFiles(app)
    expect(readFileSync(join(app, 'package.json'), 'utf8')).toBe(before)
  })

  test('buddy new runs prunePackagedFrameworkFiles for package-based apps', () => {
    const create = readFileSync(join(REPO, 'storage/framework/core/buddy/src/commands/create.ts'), 'utf8')
    expect(create).toContain('prunePackagedFrameworkFiles(path)')
  })

  test('the dashboard chart URL resolves to the package bundled by the asset server', () => {
    const server = readFileSync(join(REPO, 'storage/framework/core/actions/src/dashboard-assets.ts'), 'utf8')
    const raw = readFileSync(join(REPO, 'storage/framework/tsconfig.package-app.json'), 'utf8')
    const { paths } = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, '')).compilerOptions
    expect(server).toContain("'/__deps/charts.js'")
    expect(server).toContain("Bun.resolveSync('@stacksjs/charts', import.meta.dir)")
    expect(paths['/__deps/charts.js']).toEqual(['${configDir}/node_modules/@stacksjs/charts'])
  })

  test('tsconfig.package-app.json lists every static framework declaration in files so exclude never drops them', () => {
    const { readdirSync } = require('node:fs') as typeof import('node:fs')
    const generated = new Set(['server-auto-imports.d.ts', 'browser-auto-imports.d.ts'])
    const staticDts = readdirSync(join(REPO, 'storage/framework/types'))
      .filter(file => file.endsWith('.d.ts') && !generated.has(file))
      .map(file => `./types/${file}`)
      .sort()
    const raw = readFileSync(join(REPO, 'storage/framework/tsconfig.package-app.json'), 'utf8')
    const stripped = raw.replace(/^\s*\/\/.*$/gm, '')
    const parsed = JSON.parse(stripped) as { files?: string[] }
    expect([...(parsed.files ?? [])].sort()).toEqual(staticDts)
  })
})
