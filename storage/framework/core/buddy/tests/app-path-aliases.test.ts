/**
 * An app's path aliases have to resolve in Bun, not only in `tsc`.
 *
 * The shipped `tsconfig.app.json` declares them with `${configDir}`, which Bun
 * does not expand, and new apps extend it by package name, which Bun does not
 * follow. Every aliased import typechecked and then failed at run time with
 * "Cannot find module", so these run the import instead of reading the config.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { APP_PATH_ALIASES, dropAppPathAliases, migrateAppPathAliases, stateAppPathAliases } from '../../actions/src/upgrade/package-project'
import { applyPackageAppTsconfig, PACKAGED_FRAMEWORK_TSCONFIG } from '../src/scaffold-package-app'

const REPO = resolve(import.meta.dir, '../../../../..')
const SHIPPED = join(REPO, 'storage/framework/tsconfig.package-app.json')
const LOCAL_FRAMEWORK_TSCONFIG = './storage/framework/tsconfig.app.json'

interface Tsconfig {
  files?: string[]
  compilerOptions: { rootDir?: string, paths: Record<string, string[]> }
}

const shipped = Bun.JSONC.parse(readFileSync(SHIPPED, 'utf8')) as Tsconfig

let app: string

function write(path: string, contents: string): void {
  const full = join(app, path)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, contents)
}

/** The framework config as `buddy upgrade` or the npm package delivers it. */
function installFrameworkTsconfig(directory: string): void {
  mkdirSync(join(app, directory), { recursive: true })
  cpSync(SHIPPED, join(app, directory, 'tsconfig.app.json'))
  cpSync(join(REPO, 'storage/framework/tsconfig.base.json'), join(app, directory, 'tsconfig.base.json'))
  for (const file of shipped.files ?? [])
    write(join(directory, file), 'export {}\n')
}

const IMPORTS = [
  `import { home } from '~/app/home'`,
  `import { greet } from '@/functions/greet'`,
  `import action from 'Actions/HelloAction'`,
  `import model from '@stacksjs/defaults/app/Models/User'`,
  `console.log([home, greet, action, model].join(' '))`,
  '',
].join('\n')

function run(file: string): string {
  const { stdout, stderr } = Bun.spawnSync([process.execPath, file], { cwd: app, stdout: 'pipe', stderr: 'pipe' })
  return `${stdout}${stderr}`.trim()
}

beforeEach(() => {
  app = realpathSync(mkdtempSync(join(tmpdir(), 'stacks-app-aliases-')))
  write('app/home.ts', `export const home = 'home'\n`)
  write('app/Actions/HelloAction.ts', `export default 'action'\n`)
  write('resources/functions/greet.ts', `export const greet = 'greet'\n`)
  write('node_modules/@stacksjs/defaults/package.json', '{"name":"@stacksjs/defaults","version":"0.0.0"}\n')
  write('node_modules/@stacksjs/defaults/app/Models/User.ts', `export default 'model'\n`)
  write('run.ts', IMPORTS)
  write('tests/run.ts', IMPORTS)
  write('tests/tsconfig.json', '{ "extends": "../tsconfig.json", "include": ["../app/**/*.ts", "./**/*.ts"], "exclude": [] }\n')
})

afterEach(() => {
  rmSync(app, { recursive: true, force: true })
})

/** Aliases resolve at run time and in tsc, from the root and a nested config. */
function expectAliasesToResolve(): void {
  expect(run('run.ts')).toBe('home greet action model')
  expect(run('tests/run.ts')).toBe('home greet action model')

  const tsc = join(REPO, 'node_modules/typescript/bin/tsc')
  for (const project of ['tsconfig.json', 'tests/tsconfig.json']) {
    const { stdout, exitCode } = Bun.spawnSync(
      [process.execPath, tsc, '--noEmit', '-p', project, '--types', '', '--pretty', 'false'],
      { cwd: app, stdout: 'pipe', stderr: 'pipe' },
    )
    expect(`${stdout}`).toBe('')
    expect(exitCode).toBe(0)
  }
}

describe('app path aliases at run time', () => {
  test('a new app, extending the installed package', () => {
    installFrameworkTsconfig('node_modules/@stacksjs/defaults/project/storage/framework')
    cpSync(join(REPO, 'tsconfig.json'), join(app, 'tsconfig.json'))

    expect(applyPackageAppTsconfig(app)).toBe(true)
    expect(readFileSync(join(app, 'tsconfig.json'), 'utf8')).toContain(`"extends": "${PACKAGED_FRAMEWORK_TSCONFIG}"`)
    expectAliasesToResolve()
  })

  test('a new app created with --vendor-defaults, extending its own copy', () => {
    installFrameworkTsconfig('storage/framework')
    cpSync(SHIPPED, join(app, 'storage/framework/tsconfig.package-app.json'))
    cpSync(join(REPO, 'storage/framework/tsconfig.app.json'), join(app, 'storage/framework/tsconfig.app.json'))
    cpSync(join(REPO, 'tsconfig.json'), join(app, 'tsconfig.json'))

    expect(applyPackageAppTsconfig(app, { extendPackagedDefaults: false })).toBe(true)
    expect(existsSync(join(app, 'storage/framework/tsconfig.package-app.json'))).toBe(false)
    expectAliasesToResolve()
  })

  test.each([
    ['the installed package', PACKAGED_FRAMEWORK_TSCONFIG, 'node_modules/@stacksjs/defaults/project/storage/framework'],
    ['its own copy', LOCAL_FRAMEWORK_TSCONFIG, 'storage/framework'],
  ])('an existing app upgraded while extending %s', (_, base, directory) => {
    installFrameworkTsconfig(directory)
    write('tsconfig.json', `{\n  "extends": "${base}"\n}\n`)

    expect(migrateAppPathAliases(app, { dryRun: true })).toEqual([{ path: 'tsconfig.json', action: 'update' }])
    expect(readFileSync(join(app, 'tsconfig.json'), 'utf8')).not.toContain('paths')
    expect(migrateAppPathAliases(app)).toEqual([{ path: 'tsconfig.json', action: 'update' }])
    expectAliasesToResolve()
    expect(migrateAppPathAliases(app)).toEqual([])
  })
})

describe('the alias block', () => {
  test('states exactly the aliases the shipped config declares', () => {
    const { paths } = shipped.compilerOptions
    expect(Object.keys(APP_PATH_ALIASES)).toEqual(Object.keys(paths))
    for (const [alias, targets] of Object.entries(APP_PATH_ALIASES))
      expect(targets[0]).toBe(paths[alias]![0]!.replace('${configDir}/', './'))
  })

  test('the shipped config sets no rootDir for a nested config to inherit', () => {
    expect(shipped.compilerOptions.rootDir).toBeUndefined()
  })

  test.each([
    ['no compilerOptions', `{\n  // mine\n  "extends": ["x", "y"],\n  "include": ["app"]\n}\n`],
    ['empty compilerOptions', `{\n  "compilerOptions": {},\n  "extends": "x"\n}\n`],
    ['options and comments', readFileSync(join(REPO, 'tsconfig.json'), 'utf8')],
  ])('is added and dropped without touching the rest: %s', (_, raw) => {
    const stated = stateAppPathAliases(raw)
    const before = Bun.JSONC.parse(raw) as Partial<Tsconfig>
    expect(Bun.JSONC.parse(stated)).toEqual({
      ...before,
      compilerOptions: { ...before.compilerOptions, paths: APP_PATH_ALIASES },
    })
    expect(stateAppPathAliases(stated)).toBe(stated)
    expect(dropAppPathAliases(stated)).toBe(raw)
  })

  test('leaves a config it cannot edit safely alone', () => {
    const raw = `{\n  // "compilerOptions": { was here\n  "extends": "x",\n  "compilerOptions": { "strict": true }\n}\n`
    expect(stateAppPathAliases(raw)).toBe(raw)
    expect(stateAppPathAliases('{ not json')).toBe('{ not json')
  })

  test('leaves an app\'s own paths, another base, and a source-mapping base alone', () => {
    installFrameworkTsconfig('storage/framework')
    for (const raw of [
      `{ "extends": "${LOCAL_FRAMEWORK_TSCONFIG}", "compilerOptions": { "paths": { "~/*": ["./src/*"] } } }`,
      `{ "extends": "./tsconfig.mine.json" }`,
      `{ "compilerOptions": {} }`,
    ]) {
      write('tsconfig.json', raw)
      expect(migrateAppPathAliases(app)).toEqual([])
      expect(readFileSync(join(app, 'tsconfig.json'), 'utf8')).toBe(raw)
    }

    // The framework checkout and `--with-core` apps: this file maps @stacksjs/*
    // to source, which a root `paths` block would replace.
    cpSync(join(REPO, 'storage/framework/tsconfig.app.json'), join(app, 'storage/framework/tsconfig.app.json'))
    write('tsconfig.json', `{ "extends": "${LOCAL_FRAMEWORK_TSCONFIG}" }`)
    expect(migrateAppPathAliases(app)).toEqual([])
  })
})
