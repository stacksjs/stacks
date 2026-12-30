import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULTS_SYNC_MARKER, installedDefaultsVersion } from '@stacksjs/path'
import {
  alignBunPins,
  detectProjectAiProviders,
  dropMissingFrameworkWorkspaces,
  measureDefaultsDrift,
  migrateAppGatesUser,
  migrateBuddyBotConfig,
  migratePackageProjectManifest,
  migratePackageProjectTsconfig,
  raiseBunPins,
  summarizeStructureChanges,
  syncPackageProjectFiles,
  vendorDefaultsTree,
} from '../src/upgrade/package-project'

let root: string
let defaultsRoot: string

function write(path: string, contents: string): void {
  const full = join(root, path)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, contents)
}

function writeDefault(path: string, contents: string): void {
  const full = join(defaultsRoot, path)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, contents)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'stacks-package-project-'))
  defaultsRoot = join(root, 'node_modules/@stacksjs/defaults')
  writeDefault('package.json', '{"name":"@stacksjs/defaults","version":"0.70.362"}')
  writeDefault('ai/skills/stacks-buddy/SKILL.md', 'current skill')
  writeDefault('project/buddy', '#!/bin/sh\n')
  writeDefault('project/bootstrap', '#!/bin/sh\n')
  writeDefault('project/storage/framework/tsconfig.app.json', '{"app":true}\n')
  writeDefault('project/storage/framework/tsconfig.base.json', '{"base":true}\n')
  writeDefault('project/storage/framework/server/tsconfig.docker.json', '{"docker":true}\n')
  // A vendored app, which is what every sync test below describes. The
  // package-based layout, with no tree or a link to the package, has its own.
  mkdirSync(join(root, 'storage/framework/defaults'), { recursive: true })
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('package project manifest migration', () => {
  it('repairs object-form workspaces while retaining other workspace settings', () => {
    const pkg = { workspaces: { packages: ['storage/framework', './storage/framework/core/*', 'apps/*'], nohoist: ['**/native'] } }
    expect(dropMissingFrameworkWorkspaces(root, pkg)).toHaveLength(1)
    expect(pkg.workspaces.packages).toEqual(['./storage/framework/core/*', 'apps/*'])
    migratePackageProjectManifest(pkg)
    expect(pkg.workspaces).toEqual({ packages: ['apps/*'], nohoist: ['**/native'] })
    expect(migratePackageProjectManifest(pkg)).toEqual([])
  })

  it('drops a storage/framework workspace whose manifest is gone, and nothing else', () => {
    const root = mkdtempSync(join(tmpdir(), 'stacks-stale-workspace-'))
    try {
      mkdirSync(join(root, 'storage/framework/libs/components/stx'), { recursive: true })
      writeFileSync(join(root, 'storage/framework/libs/components/stx/package.json'), '{}')
      const pkg = { workspaces: ['storage/framework', './storage/framework/server/', 'storage/framework/libs/components/stx', 'storage/framework/libs/*', 'storage/framework/views/*', 'packages/missing'] }
      expect(dropMissingFrameworkWorkspaces(root, pkg)).toEqual([{ path: 'package.json#workspaces', action: 'update' }])
      expect(pkg.workspaces).toEqual(['storage/framework/libs/components/stx', 'storage/framework/libs/*', 'storage/framework/views/*', 'packages/missing'])
      expect(dropMissingFrameworkWorkspaces(root, pkg)).toEqual([])
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps the storage/framework workspace while its manifest exists', () => {
    const root = mkdtempSync(join(tmpdir(), 'stacks-live-workspace-'))
    try {
      mkdirSync(join(root, 'storage/framework'), { recursive: true })
      writeFileSync(join(root, 'storage/framework/package.json'), '{}')
      const pkg = { workspaces: ['storage/framework'] }
      expect(dropMissingFrameworkWorkspaces(root, pkg)).toEqual([])
      expect(pkg.workspaces).toEqual(['storage/framework'])
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('retains app-owned launchers and reset scripts referencing framework assets', () => {
    const scripts = {
      buddy: 'bun tools/launcher.ts',
      'build:reset': 'bun tools/reset.ts storage/framework/assets',
    }
    const original = { ...scripts }
    migratePackageProjectManifest({ scripts })
    expect(scripts).toMatchObject(original)
  })

  it('keeps custom type generation and the checks that invoke it', () => {
    const scripts = {
      'build:framework-types': 'bun scripts/generate-types.ts',
      typecheck: 'bun run build:framework-types && bun tsc --noEmit',
    }
    const original = { ...scripts }
    migratePackageProjectManifest({ scripts })
    expect(scripts).toMatchObject(original)
  })

  it('preserves application type-check pipelines and aliases', () => {
    const scripts = {
      buddy: './buddy',
      typecheck: 'bun run typecheck:app && bun run typecheck:tools && bun run typecheck:views',
      'typecheck:app': 'bun x --bun tsc --noEmit -p tsconfig.json --pretty false',
      'types:check': 'bun run typecheck',
      'typecheck:tools': 'bun x --bun tsc --noEmit -p tsconfig.tools.json',
    }
    const original = { ...scripts }
    expect(migratePackageProjectManifest({ scripts })).toEqual([])
    expect(scripts).toEqual(original)
  })

  it('repairs checks that still target the removed framework source', () => {
    const pkg = { scripts: {
      typecheck: 'bun tsc --noEmit -p storage/framework/tsconfig.framework.json',
      'typecheck:app': 'bun tsc --noEmit -p storage/framework/core/tsconfig.json',
      'types:check': 'bun run build:framework-types && bun tsc --noEmit',
    } }
    migratePackageProjectManifest(pkg)
    expect(pkg.scripts.typecheck).toContain('-p tsconfig.json')
    expect(pkg.scripts['typecheck:app']).toContain('-p tsconfig.json')
    expect(pkg.scripts['types:check']).toBe('bun tsc --noEmit')
    expect(migratePackageProjectManifest(pkg)).toEqual([])
  })

  it('removes only obsolete steps from mixed application check pipelines', () => {
    const pkg = { scripts: {
      typecheck: 'bun run build:framework-types && bun run typecheck:app && bun run typecheck:views',
      'typecheck:app': 'bun tsc --noEmit -p storage/framework/tsconfig.framework.json && bun run custom-check',
      'types:check': 'bun run typecheck && bun run typecheck:tools',
      'build:framework-types': 'bun --filter core run build',
    } }
    migratePackageProjectManifest(pkg)
    expect(pkg.scripts.typecheck).toBe('bun run typecheck:app && bun run typecheck:views')
    expect(pkg.scripts['typecheck:app']).toBe('bun x --bun tsc --noEmit -p tsconfig.json --pretty false && bun run custom-check')
    expect(pkg.scripts['types:check']).toBe('bun run typecheck && bun run typecheck:tools')
    expect(pkg.scripts['build:framework-types']).toBeUndefined()
    expect(migratePackageProjectManifest(pkg)).toEqual([])
  })

  it('preserves quoted arguments and complex application shell commands', () => {
    const scripts = {
      typecheck: 'bun run build:framework-types && bun run check --label "app && views"',
      'typecheck:app': 'if test -f custom.json; then bun run build:framework-types; fi',
      'types:check': 'bun run typecheck',
      'build:framework-types': 'bun --filter core run build',
    }
    migratePackageProjectManifest({ scripts })
    expect(scripts.typecheck).toBe('bun run check --label "app && views"')
    expect(scripts['typecheck:app']).toBe('if test -f custom.json; then bun run build:framework-types; fi')
    expect(scripts['build:framework-types']).toBe('bun --filter core run build')
  })

  for (const suffix of [' > type-errors.txt', ' # application annotation']) {
    it(`preserves application shell syntax: ${suffix.trim()}`, () => {
      const typecheck = `bun tsc --noEmit -p storage/framework/core/tsconfig.json${suffix}`
      const pkg = { scripts: { typecheck } }
      migratePackageProjectManifest(pkg)
      expect(pkg.scripts.typecheck).toBe(typecheck)
    })
  }

  it('migrates local compiler commands while preserving view validation', () => {
    const pkg = { scripts: { typecheck: 'tsc --noEmit -p storage/framework/core/tsconfig.json && bun run typecheck:views' } }
    migratePackageProjectManifest(pkg)
    expect(pkg.scripts.typecheck).toBe('bun x --bun tsc --noEmit -p tsconfig.json --pretty false && bun run typecheck:views')
  })

  it('supplies missing app checks without replacing custom ones', () => {
    const pkg = { scripts: { typecheck: 'bun run custom-type-validation' } }
    migratePackageProjectManifest(pkg)
    expect(pkg.scripts.typecheck).toBe('bun run custom-type-validation')
    expect(pkg.scripts).toMatchObject({
      'typecheck:app': 'bun x --bun tsc --noEmit -p tsconfig.json --pretty false',
      'types:check': 'bun run typecheck',
    })
  })

  it('removes core workspaces and legacy framework build scripts', () => {
    const pkg = {
      scripts: {
        buddy: 'bun ./storage/framework/core/buddy/src/cli.ts',
        'build:reset': 'rm -rf node_modules && pantry install && cd storage/framework && bun run build && cd ../../',
        typecheck: 'bun run build:framework-types && bun x tsc --noEmit',
        'build:framework-types': 'bun --filter core run build',
      },
      workspaces: [
        'storage/framework',
        'storage/framework/core',
        'storage/framework/core/*',
      ],
    }

    const changes = migratePackageProjectManifest(pkg)

    expect(changes.length).toBeGreaterThan(0)
    expect(pkg.scripts.buddy).toBe('./buddy')
    expect(pkg.scripts['build:reset']).not.toContain('storage/framework')
    expect(pkg.scripts['build:reset']).not.toContain('pantry.lock')
    expect(pkg.scripts.typecheck).toBe('bun x tsc --noEmit')
    expect(pkg.scripts['build:framework-types']).toBeUndefined()
    expect(pkg.workspaces).toEqual(['storage/framework'])
  })

  it('repairs the previous generated reset command without discarding the Pantry graph', () => {
    const pkg = { scripts: { 'build:reset': 'rm -rf node_modules pantry.lock && bun install && ./buddy generate:types && ./buddy lint:fix' } }
    expect(migratePackageProjectManifest(pkg).some(change => change.path === 'package.json#scripts.build:reset')).toBe(true)
    expect(pkg.scripts['build:reset']).toBe('rm -rf node_modules && bun install && ./buddy generate:types && ./buddy lint:fix')
    expect(migratePackageProjectManifest(pkg)).toEqual([])
  })
})

describe('package project file sync', () => {
  it('delivers bundled skills and references to package-based apps', () => {
    const bundled = join(import.meta.dir, '../../../defaults/ai/skills')
    const formsSkill = join(import.meta.dir, '../../forms/skills/stacks-forms')
    const skills = ['stacks-humanizer', 'stacks-unslop', 'stacks-marketing-copywriting', 'stacks-implement-spec', 'stacks-marketing', 'stacks-flow', 'stacks-native', 'stacks-models']

    for (const name of skills)
      cpSync(join(bundled, name), join(defaultsRoot, 'ai/skills', name), { recursive: true })
    // Simulate `@stacksjs/defaults/build.ts` mirroring core package skills as fallback.
    cpSync(formsSkill, join(defaultsRoot, 'ai/skills/stacks-forms'), { recursive: true })

    syncPackageProjectFiles(root, defaultsRoot)

    const installed = join(root, 'storage/framework/defaults/ai/skills')
    for (const name of skills) {
      for (const file of ['SKILL.md', ...(existsSync(join(bundled, name, 'NOTICE.md')) ? ['NOTICE.md'] : [])]) {
        expect(readFileSync(join(installed, name, file), 'utf8'))
          .toBe(readFileSync(join(bundled, name, file), 'utf8'))
      }
    }
    expect(readFileSync(join(installed, 'stacks-forms/SKILL.md'), 'utf8'))
      .toBe(readFileSync(join(formsSkill, 'SKILL.md'), 'utf8'))
    expect(readFileSync(join(installed, 'stacks-humanizer/LICENSE'), 'utf8')).toContain('MIT License')
    for (const file of ['core-contract.md', 'voice.md', 'presets.md']) {
      expect(readFileSync(join(installed, 'stacks-unslop/references', file), 'utf8'))
        .toBe(readFileSync(join(bundled, 'stacks-unslop/references', file), 'utf8'))
    }
    for (const path of ['stacks-marketing-copywriting/PLAYBOOK.md', 'stacks-implement-spec/PLAYBOOK.md', 'stacks-flow/upstream-skills.json', 'stacks-flow/ENGINEERING.md', 'stacks-marketing/WORKFLOW.md', 'stacks-native/CATALOG.md', 'stacks-native/CAPABILITIES.md', 'stacks-native/RECIPES.md', 'stacks-models/references/model-capabilities.md']) {
      expect(readFileSync(join(installed, path), 'utf8')).toBe(readFileSync(join(bundled, path), 'utf8'))
    }
  })

  it('refreshes defaults, removes stale managed files, and installs support files', () => {
    write('storage/framework/defaults/ai/skills/stacks-buddy/SKILL.md', 'old skill')
    write('storage/framework/defaults/ai/skills/removed/SKILL.md', 'stale skill')
    write('storage/framework/defaults/.discovered-models.json', '{}')
    write('pantry.lock', 'existing canonical dependency graph')

    const changes = syncPackageProjectFiles(root, defaultsRoot)

    expect(changes.some(change => change.path === 'storage/framework/defaults/ai/skills/stacks-buddy/SKILL.md')).toBe(true)
    expect(readFileSync(join(root, 'storage/framework/defaults/ai/skills/stacks-buddy/SKILL.md'), 'utf8')).toBe('current skill')
    expect(existsSync(join(root, 'storage/framework/defaults/ai/skills/removed'))).toBe(false)
    expect(existsSync(join(root, 'storage/framework/defaults/.discovered-models.json'))).toBe(true)
    expect(readFileSync(join(root, 'pantry.lock'), 'utf8')).toBe('existing canonical dependency graph')
    expect(changes.some(change => change.path === 'pantry.lock')).toBe(false)
    expect(readFileSync(join(root, 'storage/framework/tsconfig.app.json'), 'utf8')).toContain('"app"')
    expect(readFileSync(join(root, 'storage/framework/server/tsconfig.docker.json'), 'utf8')).toContain('"docker"')
    expect(lstatSync(join(root, 'buddy')).mode & 0o111).not.toBe(0)
  })

  it('previews lost executable permissions and repairs the launcher on sync', () => {
    write('buddy', '#!/bin/sh\n')
    const launcher = join(root, 'buddy')
    const preview = syncPackageProjectFiles(root, defaultsRoot, { dryRun: true })
    expect(preview).toContainEqual({ path: 'buddy', action: 'update' })
    expect(lstatSync(launcher).mode & 0o111).toBe(0)
    expect(syncPackageProjectFiles(root, defaultsRoot)).toEqual(preview)
    expect(lstatSync(launcher).mode & 0o111).not.toBe(0)
    expect(syncPackageProjectFiles(root, defaultsRoot)).toEqual([])
  })

  it('reports a dry run without writing any project files', () => {
    const changes = syncPackageProjectFiles(root, defaultsRoot, { dryRun: true })

    expect(changes.length).toBeGreaterThan(0)
    expect(readdirSync(join(root, 'storage/framework/defaults'))).toEqual([])
    expect(existsSync(join(root, 'buddy'))).toBe(false)
  })

  it.each([false, true])('preserves the complete Pantry lock during scaffold sync (vendored defaults: %s)', (vendorDefaults) => {
    const original = Buffer.from('# canonical lock with platform entries\nlinux = "retained"\nmacos = "retained"\n')
    writeFileSync(join(root, 'pantry.lock'), original)
    for (const dryRun of [true, false]) {
      const changes = syncPackageProjectFiles(root, defaultsRoot, { vendorDefaults, dryRun })
      expect(changes.some(change => change.path === 'pantry.lock')).toBe(false)
      expect(readFileSync(join(root, 'pantry.lock')).equals(original)).toBe(true)
    }
  })
})

describe('package project file sync without a vendored tree', () => {
  it('does not create storage/framework/defaults, but still installs support files', () => {
    rmSync(join(root, 'storage/framework/defaults'), { recursive: true })

    const changes = syncPackageProjectFiles(root, defaultsRoot)

    expect(existsSync(join(root, 'storage/framework/defaults'))).toBe(false)
    expect(changes.some(change => change.path.startsWith('storage/framework/defaults'))).toBe(false)
    expect(readFileSync(join(root, 'storage/framework/tsconfig.app.json'), 'utf8')).toContain('"app"')
    expect(measureDefaultsDrift(root)?.some(change => change.path.startsWith('storage/framework/defaults'))).toBe(false)
  })

  it('never writes through the link into the installed package', () => {
    rmSync(join(root, 'storage/framework/defaults'), { recursive: true })
    symlinkSync('../../node_modules/@stacksjs/defaults', join(root, 'storage/framework/defaults'), 'dir')

    const changes = syncPackageProjectFiles(root, defaultsRoot)

    expect(changes.some(change => change.path.startsWith('storage/framework/defaults'))).toBe(false)
    expect(existsSync(join(defaultsRoot, DEFAULTS_SYNC_MARKER))).toBe(false)
    expect(readdirSync(defaultsRoot).sort()).toEqual(['ai', 'package.json', 'project'])
  })
})

describe('the VS Code extension in the defaults', () => {
  // wildloop, stacks 0.75.62: the extension's sources and tests reached the app
  // through the sync, and its root `bun test` failed on imports that exist only
  // in the framework repository, which stopped every deploy.
  it('stay out of the defaults package, apart from the settings and manifest', () => {
    const build = readFileSync(join(import.meta.dir, '../../defaults/build.ts'), 'utf8')
    expect(build).toContain(`join(defaults, 'ide/vscode', path)`)
    for (const path of ['\'src\'', '\'tests\'', '\'scripts\'', '\'build.ts\'', '\'tsconfig.json\''])
      expect(build).toContain(path)
    expect(build).toContain('filter: shipsToApps')
  })

  it('are removed from an app once the package stops shipping them', () => {
    writeDefault('ide/vscode/package.json', '{"name":"stacks"}')
    writeDefault('ide/vscode/.vscode/settings.json', '{}')
    write('storage/framework/defaults/ide/vscode/package.json', '{"name":"stacks"}')
    write('storage/framework/defaults/ide/vscode/.vscode/settings.json', '{}')
    write('storage/framework/defaults/ide/vscode/src/extension.ts', 'import \'../../../../core/actions/src/lint/files\'\n')
    write('storage/framework/defaults/ide/vscode/tests/manifest.test.ts', 'test\n')
    write('storage/framework/defaults/ide/vscode/build.ts', 'build\n')

    const changes = syncPackageProjectFiles(root, defaultsRoot)

    expect(existsSync(join(root, 'storage/framework/defaults/ide/vscode/src'))).toBe(false)
    expect(existsSync(join(root, 'storage/framework/defaults/ide/vscode/tests'))).toBe(false)
    expect(existsSync(join(root, 'storage/framework/defaults/ide/vscode/build.ts'))).toBe(false)
    expect(existsSync(join(root, 'storage/framework/defaults/ide/vscode/.vscode/settings.json'))).toBe(true)
    expect(changes).toContainEqual({ path: 'storage/framework/defaults/ide/vscode/tests', action: 'remove' })
  })
})

describe('framework type declarations', () => {
  it.each([false, true])('retires obsolete trait request declarations (vendored: %s)', (vendorDefaults) => {
    // These described the removed Request class, including a string `body`
    // and synchronous validation. No current generator or caller uses them.
    const retired = 'storage/framework/types/traits.d.ts'
    write(retired, "import { Request } from '../core/router/src/request'\n")
    write('storage/framework/types/custom.d.ts', 'export interface Campaign { seed: number }\n')

    const preview = syncPackageProjectFiles(root, defaultsRoot, { vendorDefaults, dryRun: true })
    expect(preview).toContainEqual({ path: retired, action: 'remove' })
    expect(existsSync(join(root, retired))).toBe(true)

    const applied = syncPackageProjectFiles(root, defaultsRoot, { vendorDefaults })
    expect(applied).toContainEqual({ path: retired, action: 'remove' })
    expect(existsSync(join(root, retired))).toBe(false)
    expect(readFileSync(join(root, 'storage/framework/types/custom.d.ts'), 'utf8'))
      .toBe('export interface Campaign { seed: number }\n')
    expect(syncPackageProjectFiles(root, defaultsRoot, { vendorDefaults })).toEqual([])
  })

  // trifitla upgraded 0.72.57 -> 0.75.11 and its own app/Events.ts stopped
  // typechecking: `'user:created'` lives on AppEvents through
  // storage/framework/types/model-events.d.ts, which `buddy new` ships and
  // `buddy upgrade` never delivered.
  it('adds and updates them, leaving generated and legacy files alone', () => {
    writeDefault('project/storage/framework/types/model-events.d.ts', 'model events\n')
    writeDefault('project/storage/framework/types/env.d.ts', 'current env\n')
    writeDefault('project/storage/framework/types/src/auth.ts', 'auth\n')
    writeDefault('project/storage/framework/types/server-auto-imports.d.ts', 'the framework\'s own\n')
    write('storage/framework/types/env.d.ts', 'old env\n')
    write('storage/framework/types/server-auto-imports.d.ts', 'this app\'s globals\n')
    write('storage/framework/types/events.ts', 'legacy generated events\n')

    const changes = syncPackageProjectFiles(root, defaultsRoot)

    expect(readFileSync(join(root, 'storage/framework/types/model-events.d.ts'), 'utf8')).toBe('model events\n')
    expect(readFileSync(join(root, 'storage/framework/types/env.d.ts'), 'utf8')).toBe('current env\n')
    expect(readFileSync(join(root, 'storage/framework/types/src/auth.ts'), 'utf8')).toBe('auth\n')
    expect(readFileSync(join(root, 'storage/framework/types/server-auto-imports.d.ts'), 'utf8')).toBe('this app\'s globals\n')
    expect(readFileSync(join(root, 'storage/framework/types/events.ts'), 'utf8')).toBe('legacy generated events\n')

    expect(changes).toContainEqual({ path: 'storage/framework/types/model-events.d.ts', action: 'add' })
    expect(changes).toContainEqual({ path: 'storage/framework/types/env.d.ts', action: 'update' })
    expect(changes.some(change => change.path.endsWith('server-auto-imports.d.ts'))).toBe(false)
    expect(changes.some(change => change.action === 'remove' && change.path.startsWith('storage/framework/types'))).toBe(false)

    expect(syncPackageProjectFiles(root, defaultsRoot).filter(change => change.path.startsWith('storage/framework/types'))).toEqual([])
  })

  it('are a managed path for vendored apps too, minus the generated ones', async () => {
    const { MANAGED_PATHS } = await import('../src/upgrade/framework-utils')
    const types = MANAGED_PATHS.find(managed => managed.localPath === 'storage/framework/types')
    expect(types?.subPath).toBe('storage/framework/types')
    expect(types?.skip).toEqual(expect.arrayContaining(['server-auto-imports.d.ts', 'browser-auto-imports.d.ts']))
  })

  it('still delivers local framework types when the packaged config is only mentioned in a comment', () => {
    write('tsconfig.json', '{\n  // @stacksjs/defaults/project/storage/framework/tsconfig.app.json\n  "extends": "./storage/framework/tsconfig.app.json",\n}')
    writeDefault('project/storage/framework/types/demo.d.ts', 'export {}')
    syncPackageProjectFiles(root, defaultsRoot)
    expect(existsSync(join(root, 'storage/framework/types/demo.d.ts'))).toBe(true)
  })

  it('skips copying framework tsconfig and types when tsconfig.json extends @stacksjs/defaults directly', () => {
    write('tsconfig.json', '{\n  "extends": "@stacksjs/defaults/project/storage/framework/tsconfig.app.json"\n}\n')
    writeDefault('project/storage/framework/types/model-events.d.ts', 'model events\n')
    writeDefault('project/storage/framework/tsconfig.app.json', '{"app":true}\n')
    writeDefault('project/storage/framework/tsconfig.base.json', '{"base":true}\n')

    const changes = syncPackageProjectFiles(root, defaultsRoot, { vendorDefaults: false })

    expect(existsSync(join(root, 'storage/framework/types/model-events.d.ts'))).toBe(false)
    expect(existsSync(join(root, 'storage/framework/tsconfig.app.json'))).toBe(false)
    expect(existsSync(join(root, 'storage/framework/tsconfig.base.json'))).toBe(false)
    expect(changes.some(c => c.path.startsWith('storage/framework/'))).toBe(false)
    // Root launchers still sync normally
    expect(existsSync(join(root, 'buddy'))).toBe(true)
  })

  it('ship in the defaults package, minus the generated ones', () => {
    const build = readFileSync(join(import.meta.dir, '../../defaults/build.ts'), 'utf8')
    expect(build).toContain(`join(here, 'project/storage/framework/types')`)
    expect(build).toContain('server-auto-imports.d.ts')
    expect(existsSync(join(import.meta.dir, '../../../types/model-events.d.ts'))).toBe(true)
  })

  it('syncs __stxServeContext in request-context.d.ts so buddy upgrade keeps typecheck:views green (#3785)', () => {
    const repoRoot = join(import.meta.dir, '../../../../..')
    const sourceRequestContext = readFileSync(join(repoRoot, 'storage/framework/types/request-context.d.ts'), 'utf8')
    expect(sourceRequestContext).toContain("const __stxServeContext: import('bun-plugin-stx/serve').ServeRequestContext | undefined")

    // Mirror `@stacksjs/defaults/build.ts` rewriting the workspace-relative config path.
    const packagedRequestContext = sourceRequestContext.replace('../core/config/src/request-context', '@stacksjs/config')
    writeDefault('project/storage/framework/types/request-context.d.ts', packagedRequestContext)
    write('storage/framework/types/request-context.d.ts', '// stale pre-upgrade declaration\nexport {}\n')

    const changes = syncPackageProjectFiles(root, defaultsRoot)
    expect(changes).toContainEqual({ path: 'storage/framework/types/request-context.d.ts', action: 'update' })

    const syncedLib = join(root, 'storage/framework/types/request-context.d.ts')
    expect(readFileSync(syncedLib, 'utf8')).toContain("const __stxServeContext: import('bun-plugin-stx/serve').ServeRequestContext | undefined")

    write('resources/views/serve-context-probe.stx', [
      '<script server>',
      'const req: Request | undefined = __stxServeContext?.request',
      'const currentPath: string | undefined = __stxServeContext?.path',
      'const currentCookies: Record<string, string> | undefined = __stxServeContext?.cookies',
      'export { req, currentPath, currentCookies }',
      '</script>',
      '<div>{{ currentPath ?? \'\' }}</div>',
      '',
    ].join('\n'))
    write('resources/views/serve-context-bad.stx', [
      '<script server>',
      'const bad: number | undefined = __stxServeContext?.url',
      'export { bad }',
      '</script>',
      '<div>{{ bad }}</div>',
      '',
    ].join('\n'))

    const stxBin = join(repoRoot, 'node_modules/.bin/stx')
    symlinkSync(join(repoRoot, 'node_modules/bun-plugin-stx'), join(root, 'node_modules/bun-plugin-stx'), 'dir')
    const good = Bun.spawnSync(
      [stxBin, 'typecheck', '--lib', syncedLib, join(root, 'resources/views/serve-context-probe.stx')],
      { cwd: root, stdout: 'pipe', stderr: 'pipe' },
    )
    expect(good.exitCode, `${good.stdout.toString()}\n${good.stderr.toString()}`).toBe(0)

    const bad = Bun.spawnSync(
      [stxBin, 'typecheck', '--lib', syncedLib, join(root, 'resources/views/serve-context-bad.stx')],
      { cwd: root, stdout: 'pipe', stderr: 'pipe' },
    )
    expect(bad.exitCode).not.toBe(0)
    expect(`${bad.stdout.toString()}\n${bad.stderr.toString()}`).toContain('TS2322')
  }, 30000)
})

describe('framework defaults provenance', () => {
  const markerPath = (): string => join(root, 'storage/framework/defaults', DEFAULTS_SYNC_MARKER)

  it('stamps the tree with the version it was synced from', () => {
    syncPackageProjectFiles(root, defaultsRoot)

    const marker = JSON.parse(readFileSync(markerPath(), 'utf8'))
    expect(marker.version).toBe('0.70.362')
    expect(Number.isNaN(Date.parse(marker.syncedAt))).toBe(false)
    expect(installedDefaultsVersion(root)).toBe('0.70.362')
  })

  it('leaves the stamp alone on a later sync, and never counts it as drift', () => {
    syncPackageProjectFiles(root, defaultsRoot)
    const changes = syncPackageProjectFiles(root, defaultsRoot)

    expect(changes.filter(change => change.path.endsWith(DEFAULTS_SYNC_MARKER))).toEqual([])
    expect(existsSync(markerPath())).toBe(true)
    expect(measureDefaultsDrift(root)).toEqual([])
  })

  it('writes no stamp on a dry run', () => {
    syncPackageProjectFiles(root, defaultsRoot, { dryRun: true })

    expect(existsSync(markerPath())).toBe(false)
  })

  it('measures what a plain dependency bump left behind', () => {
    syncPackageProjectFiles(root, defaultsRoot)

    // What `bun install` does on its own: the package advances, and nothing
    // touches storage/framework/defaults.
    writeDefault('package.json', '{"name":"@stacksjs/defaults","version":"0.70.400"}')
    writeDefault('ai/skills/stacks-buddy/SKILL.md', 'newer skill')

    expect(installedDefaultsVersion(root)).toBe('0.70.400')
    expect(summarizeStructureChanges(measureDefaultsDrift(root) ?? [])).toBe('+0 ~1 -0')
  })

  it('has nothing to measure without an installed package', () => {
    write('storage/framework/defaults/ai/skills/stacks-buddy/SKILL.md', 'old skill')
    rmSync(defaultsRoot, { recursive: true, force: true })

    expect(measureDefaultsDrift(root)).toBeNull()
  })

  it('finds drift by size alone, for the boot-time probe', () => {
    syncPackageProjectFiles(root, defaultsRoot)
    writeDefault('ai/skills/stacks-buddy/SKILL.md', 'a skill of a different length entirely')

    expect(summarizeStructureChanges(measureDefaultsDrift(root, { shallow: true }) ?? [])).toBe('+0 ~1 -0')
  })

  it('does not read contents when probing shallow', () => {
    syncPackageProjectFiles(root, defaultsRoot)
    // Same length, different bytes: a full comparison sees it, sizes do not.
    writeDefault('ai/skills/stacks-buddy/SKILL.md', 'CURRENT SKILL')

    expect(measureDefaultsDrift(root, { shallow: true })).toEqual([])
    expect(summarizeStructureChanges(measureDefaultsDrift(root) ?? [])).toBe('+0 ~1 -0')
  })
})

describe('package project TypeScript migration', () => {
  it('moves the root config off the deleted core config', () => {
    write('tsconfig.json', '{\n  "extends": "./storage/framework/core/tsconfig.json"\n}\n')

    expect(migratePackageProjectTsconfig(root)).toHaveLength(1)
    expect(readFileSync(join(root, 'tsconfig.json'), 'utf8'))
      .toContain('"extends": "./storage/framework/tsconfig.app.json"')
  })
})

describe('AI provider refresh detection', () => {
  it('always seeds AGENTS.md and refreshes providers already in use', () => {
    mkdirSync(join(root, '.claude'), { recursive: true })
    mkdirSync(join(root, '.cursor'), { recursive: true })
    write('GEMINI.md', 'instructions')

    expect(detectProjectAiProviders(root)).toEqual(['codex', 'claude', 'cursor', 'gemini'])
  })
})

describe('Bun pins in CI and containers', () => {
  const workflow = [
    'env:',
    '  BUN_VERSION: 1.3.14',
    'jobs:',
    '  test:',
    '    steps:',
    '      - uses: oven-sh/setup-bun@v2',
    '        with:',
    '          bun-version: ${{ env.BUN_VERSION }}',
    '      - uses: pantry-pm/pantry/packages/action@main',
    '        with:',
    '          packages: bun.sh@1.3.14 bun-plugin-stx@0.2.1',
    '',
  ].join('\n')

  it('raises exact pins and leaves expressions, ranges and other packages alone', () => {
    expect(raiseBunPins(workflow, '1.4.2')).toBe(workflow
      .replace('BUN_VERSION: 1.3.14', 'BUN_VERSION: 1.4.2')
      .replace('bun.sh@1.3.14', 'bun.sh@1.4.2'))
    expect(raiseBunPins('bun-version: "1.3.10"\n', '1.4.2')).toBe('bun-version: "1.4.2"\n')
    expect(raiseBunPins('FROM oven/bun:1.3.14\n', '1.4.2')).toBe('FROM oven/bun:1.4.2\n')
    expect(raiseBunPins('ARG BUN_VERSION=1.3.14\nFROM oven/bun:${BUN_VERSION}-alpine\n', '1.4.2'))
      .toBe('ARG BUN_VERSION=1.4.2\nFROM oven/bun:${BUN_VERSION}-alpine\n')
    expect(raiseBunPins('bun.com: ^1.3.0\n', '1.4.2')).toBe('bun.com: ^1.3.0\n')
  })

  it('keeps prereleases, digests and version expressions intact when raising CI pins', () => {
    const pins = [
      'bun-version: "1.3.2-canary.5"',
      'BUN_VERSION: 1.3.2 || 1.4.0',
      'packages: bun.sh@1.3.2-beta.1',
      'FROM oven/bun:1.3.2@sha256:abc123',
      'ARG BUN_VERSION=1.3.2-dev',
    ]
    for (const pin of pins)
      expect(raiseBunPins(pin, '1.4.2')).toBe(pin)
    expect(raiseBunPins('FROM oven/bun:1.3.2-alpine AS build', '1.4.2')).toBe('FROM oven/bun:1.4.2-alpine AS build')
  })

  it('never lowers a newer pin', () => {
    expect(raiseBunPins('FROM oven/bun:1.5.0\n', '1.4.2')).toBe('FROM oven/bun:1.5.0\n')
    expect(raiseBunPins('  BUN_VERSION: 1.10.0\n', '1.4.2')).toBe('  BUN_VERSION: 1.10.0\n')
  })

  it('skips directory names matching pin files without interrupting sync', () => {
    mkdirSync(join(root, 'Dockerfile.templates'))
    mkdirSync(join(root, '.github/workflows/archive.yml'), { recursive: true })
    write('Dockerfile', 'FROM oven/bun:1.3.2')
    expect(alignBunPins(root, '1.4.2')).toEqual([{ path: 'Dockerfile', action: 'update' }])
    expect(readFileSync(join(root, 'Dockerfile'), 'utf8')).toBe('FROM oven/bun:1.4.2')
  })

  it('updates workflows and Dockerfiles when the defaults ship a newer Bun', () => {
    write('.github/workflows/ci.yml', workflow)
    write('Dockerfile', 'FROM oven/bun:1.3.14\n')
    write('storage/framework/server/Dockerfile', 'FROM oven/bun:1.3.14\n')
    write('README.md', 'Bun 1.3.14\n')
    writeDefault('project/bun-version', '1.4.2\n')

    const changes = syncPackageProjectFiles(root, defaultsRoot)
    expect(changes.map(change => change.path).filter(path => path.endsWith('Dockerfile') || path.endsWith('.yml')).sort())
      .toEqual(['.github/workflows/ci.yml', 'Dockerfile', 'storage/framework/server/Dockerfile'])
    expect(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')).toContain('BUN_VERSION: 1.4.2')
    expect(readFileSync(join(root, 'Dockerfile'), 'utf8')).toBe('FROM oven/bun:1.4.2\n')
    expect(readFileSync(join(root, 'README.md'), 'utf8')).toBe('Bun 1.3.14\n')
  })

  it('reports without writing on a dry run', () => {
    write('Dockerfile', 'FROM oven/bun:1.3.14\n')
    expect(alignBunPins(root, '1.4.2', [], { dryRun: true })).toEqual([{ path: 'Dockerfile', action: 'update' }])
    expect(readFileSync(join(root, 'Dockerfile'), 'utf8')).toBe('FROM oven/bun:1.3.14\n')
  })
})

describe('vendoring the defaults alone', () => {
  it('copies and stamps the tree, and touches nothing an upgrade would', () => {
    rmSync(join(root, 'storage/framework/defaults'), { recursive: true })
    write('pantry.lock', 'the app\'s lock')

    const changes = vendorDefaultsTree(root, defaultsRoot)

    expect(readFileSync(join(root, 'storage/framework/defaults/ai/skills/stacks-buddy/SKILL.md'), 'utf8')).toBe('current skill')
    expect(existsSync(join(root, 'storage/framework/defaults', DEFAULTS_SYNC_MARKER))).toBe(true)
    expect(changes.every(change => change.path.startsWith('storage/framework/defaults/'))).toBe(true)
    expect(readFileSync(join(root, 'pantry.lock'), 'utf8')).toBe('the app\'s lock')
    expect(existsSync(join(root, 'buddy'))).toBe(false)
  })
})

describe('app/Gates.ts moves to GateUser', () => {
  // The gates as every app was scaffolded before stacksjs/stacks#3314.
  const scaffolded = [
    `import type { UserModel } from '@stacksjs/orm'`,
    `import { defineGates } from '@stacksjs/auth'`,
    ``,
    `export default defineGates({`,
    `  gates: {`,
    `    'access-admin': (user: UserModel | null) => {`,
    `      return user?.email?.endsWith('@stacksjs.com') ?? false`,
    `    },`,
    `    'edit-post': (user: UserModel, post: { userId: number }) => user.id === post.userId,`,
    `  },`,
    `})`,
    ``,
  ].join('\n')

  it('rewrites the gates as scaffolded', () => {
    write('app/Gates.ts', scaffolded)
    expect(migrateAppGatesUser(root)).toEqual([{ path: 'app/Gates.ts', action: 'update' }])

    const migrated = readFileSync(join(root, 'app/Gates.ts'), 'utf8')
    expect(migrated).toStartWith(`import type { GateUser } from '@stacksjs/auth'\nimport { defineGates } from '@stacksjs/auth'\n`)
    expect(migrated).toContain(`'access-admin': (user: GateUser | null) => {`)
    expect(migrated).toContain(`'edit-post': (user: GateUser, post: { userId: number })`)
    expect(migrated).not.toContain('UserModel')
    // Done once.
    expect(migrateAppGatesUser(root)).toEqual([])
  })

  it('leaves a file that uses UserModel for anything else to its author', () => {
    const own = scaffolded.replace(`return user?.email`, `return (user as UserModel | null)?.email`)
    write('app/Gates.ts', own)
    expect(migrateAppGatesUser(root)).toEqual([])
    expect(readFileSync(join(root, 'app/Gates.ts'), 'utf8')).toBe(own)
  })

  it('writes nothing in a dry run, and nothing where there is nothing to move', () => {
    write('app/Gates.ts', scaffolded)
    expect(migrateAppGatesUser(root, { dryRun: true })).toHaveLength(1)
    expect(readFileSync(join(root, 'app/Gates.ts'), 'utf8')).toBe(scaffolded)

    write('app/Gates.ts', scaffolded.replace(`import type { UserModel } from '@stacksjs/orm'`, `import type { GateUser } from '@stacksjs/auth'`).replaceAll('UserModel', 'GateUser'))
    expect(migrateAppGatesUser(root)).toEqual([])
  })
})

describe('config/buddy-bot.ts migrates away from standalone bot packages to @stacksjs/types', () => {
  const legacyBuddyBot = `import type { BuddyBotConfig } from 'buddy-bot'\n\nexport default {\n  repository: { provider: 'github' },\n} satisfies BuddyBotConfig\n`
  const legacyBuddySh = `import type { BuddyConfig } from '@buddysh/buddy'\n\nexport default {\n  repository: { provider: 'github' },\n} satisfies BuddyConfig\n`
  const expected = `import type { BuddyBotConfig } from '@stacksjs/types'\n\nexport default {\n  repository: { provider: 'github' },\n} satisfies BuddyBotConfig\n`

  it('imports BuddyBotConfig from @stacksjs/types from either legacy form, once', () => {
    write('config/buddy-bot.ts', legacyBuddyBot)
    expect(migrateBuddyBotConfig(root)).toEqual([{ path: 'config/buddy-bot.ts', action: 'update' }])
    expect(readFileSync(join(root, 'config/buddy-bot.ts'), 'utf8')).toBe(expected)
    expect(migrateBuddyBotConfig(root)).toEqual([])

    write('config/buddy-bot.ts', legacyBuddySh)
    expect(migrateBuddyBotConfig(root)).toEqual([{ path: 'config/buddy-bot.ts', action: 'update' }])
    expect(readFileSync(join(root, 'config/buddy-bot.ts'), 'utf8')).toBe(expected)
    expect(migrateBuddyBotConfig(root)).toEqual([])
  })

  it('writes nothing in a dry run or without a config', () => {
    expect(migrateBuddyBotConfig(root)).toEqual([])
    write('config/buddy-bot.ts', legacyBuddyBot)
    expect(migrateBuddyBotConfig(root, { dryRun: true })).toHaveLength(1)
    expect(readFileSync(join(root, 'config/buddy-bot.ts'), 'utf8')).toBe(legacyBuddyBot)
  })
})
