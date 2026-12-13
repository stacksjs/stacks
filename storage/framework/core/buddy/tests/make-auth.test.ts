import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { AUTH_ACTIONS, AUTH_COMPONENTS, AUTH_PAGES, AUTH_STARTER_FILES, makeAuth } from '../src/make-auth'

// The real defaults tree: the set has to name files the framework ships.
const defaultsRoot = join(import.meta.dir, '../../../defaults')

let projectRoot: string
beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), 'stacks-make-auth-'))
})
afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true })
})

/** Every `from '.x'` in a file names a file that exists. */
function unresolvedRelativeImports(file: string): string[] {
  const source = readFileSync(file, 'utf-8')
  return [...source.matchAll(/from\s+['"](\.[^'"]+)['"]/g)]
    .map(match => match[1]!)
    .filter(specifier => ![`${specifier}`, `${specifier}.ts`, `${specifier}/index.ts`]
      .some(candidate => existsSync(resolve(dirname(file), candidate))))
}

describe('buddy make:auth', () => {
  test('copies the sign-in pages, starter home/AuthNav views, and actions to the paths the framework reads first', async () => {
    const result = await makeAuth({ projectRoot, defaultsRoot })

    expect(result.missing).toEqual([])
    expect(result.written).toEqual([
      ...AUTH_PAGES.map(page => `resources/views/${page}.stx`),
      ...AUTH_COMPONENTS.map(component => `resources/components/${component}.stx`),
      ...AUTH_STARTER_FILES,
      ...AUTH_ACTIONS.map(action => `app/Actions/${action}.ts`),
    ])
    for (const file of result.written)
      expect(existsSync(join(projectRoot, file))).toBeTrue()
  })

  test('points scaffolded login and register views at /home by default', async () => {
    await makeAuth({ projectRoot, defaultsRoot })

    expect(readFileSync(join(projectRoot, 'resources/views/login.stx'), 'utf-8')).toContain('default-redirect="/home"')
    expect(readFileSync(join(projectRoot, 'resources/views/register.stx'), 'utf-8')).toContain('default-redirect="/home"')
    expect(readFileSync(join(projectRoot, 'resources/views/home.stx'), 'utf-8')).toContain('You are logged in')
    expect(readFileSync(join(projectRoot, 'resources/components/AuthNav.stx'), 'utf-8')).toContain('href="/login"')
  })

  test('auto-configures STACKS_DEFAULT_ROUTES=auth and updates starter layout + welcome view in minimal apps', async () => {
    const scaffoldResources = join(defaultsRoot, 'scaffold/resources')
    mkdirSync(join(projectRoot, 'resources/views/layouts'), { recursive: true })
    writeFileSync(
      join(projectRoot, 'resources/views/layouts/default.stx'),
      readFileSync(join(scaffoldResources, 'views/layouts/default.stx'), 'utf-8'),
    )
    writeFileSync(
      join(projectRoot, 'resources/views/index.stx'),
      readFileSync(join(scaffoldResources, 'views/index.stx'), 'utf-8'),
    )
    writeFileSync(join(projectRoot, '.env'), 'APP_NAME=Minimal\n')
    writeFileSync(join(projectRoot, '.env.example'), 'APP_NAME=Minimal\nSTACKS_DEFAULT_ROUTES=cms\n')

    const result = await makeAuth({ projectRoot, defaultsRoot })

    expect(result.configured).toEqual(['.env.example', '.env'])
    expect(readFileSync(join(projectRoot, '.env'), 'utf-8')).toContain('STACKS_DEFAULT_ROUTES=auth')
    expect(readFileSync(join(projectRoot, '.env.example'), 'utf-8')).toContain('STACKS_DEFAULT_ROUTES=cms,auth')

    expect(result.updated).toEqual(['resources/views/layouts/default.stx', 'resources/views/index.stx'])
    expect(readFileSync(join(projectRoot, 'resources/views/layouts/default.stx'), 'utf-8')).toContain('<AuthNav />')
    const index = readFileSync(join(projectRoot, 'resources/views/index.stx'), 'utf-8')
    expect(index).toContain('href="/login"')
    expect(index).toContain('href="/register"')
    expect(index).toContain('Customize authentication')

    // Second run is completely idempotent: no duplicate navbar, links, or env lines.
    const again = await makeAuth({ projectRoot, defaultsRoot })
    expect(again.written).toEqual([])
    expect(again.updated).toEqual([])
    expect(again.configured).toEqual([])
  })

  test('a copied action runs where it lands: what it imports by relative path comes along without shadowing Csrf middleware', async () => {
    const result = await makeAuth({ projectRoot, defaultsRoot })

    expect(result.carried).toContain('app/password-policy.ts')
    expect(result.carried).not.toContain('app/Middleware/Csrf.ts')
    for (const file of [...result.written, ...result.carried].filter(file => file.endsWith('.ts')))
      expect({ file, unresolved: unresolvedRelativeImports(join(projectRoot, file)) }).toEqual({ file, unresolved: [] })
  })

  test('the components keep using the framework helpers they imported by relative path', async () => {
    await makeAuth({ projectRoot, defaultsRoot })
    const loginDashboard = readFileSync(join(projectRoot, 'resources/components/Dashboard/Auth/LoginDashboard.stx'), 'utf-8')

    expect(loginDashboard).toContain("from '@stacksjs/defaults/functions/auth'")
    expect(loginDashboard).not.toContain('../../../../functions/auth')
  })

  test('running it again keeps what the app has, edits included', async () => {
    await makeAuth({ projectRoot, defaultsRoot })
    const login = join(projectRoot, 'resources/views/login.stx')
    writeFileSync(login, '<p>our own login</p>\n')

    const again = await makeAuth({ projectRoot, defaultsRoot })

    expect(again.written).toEqual([])
    expect(again.kept.length).toBe(AUTH_PAGES.length + AUTH_COMPONENTS.length + AUTH_STARTER_FILES.length + AUTH_ACTIONS.length)
    expect(readFileSync(login, 'utf-8')).toBe('<p>our own login</p>\n')
  })

  test('force writes the framework copy over the app one', async () => {
    await makeAuth({ projectRoot, defaultsRoot })
    const login = join(projectRoot, 'resources/views/login.stx')
    // The copy as make:auth writes it: the same page, with any relative import
    // of a framework helper pointed at @stacksjs/defaults.
    const frameworkCopy = readFileSync(login, 'utf-8')
    writeFileSync(login, '<p>our own login</p>\n')

    const forced = await makeAuth({ projectRoot, defaultsRoot, force: true })

    expect(forced.written).toContain('resources/views/login.stx')
    expect(readFileSync(login, 'utf-8')).toBe(frameworkCopy)
  })

  test('the copied pages import the return helpers from @stacksjs/defaults', async () => {
    await makeAuth({ projectRoot, defaultsRoot })
    for (const page of ['resources/views/login.stx', 'resources/views/register.stx']) {
      const source = readFileSync(join(projectRoot, page), 'utf-8')
      expect(source).toContain("from '@stacksjs/defaults/functions/auth-return'")
      expect(source).not.toContain('../../functions/auth-return')
    }
  })

  test('api copies the actions and no pages or view edits', async () => {
    const result = await makeAuth({ projectRoot, defaultsRoot, api: true })

    expect(result.written).toEqual(AUTH_ACTIONS.map(action => `app/Actions/${action}.ts`))
    expect(result.updated).toEqual([])
    expect(existsSync(join(projectRoot, 'resources'))).toBeFalse()
  })

  test('a dry run names the files and writes none', async () => {
    writeFileSync(join(projectRoot, '.env'), 'APP_NAME=Minimal\n')
    const result = await makeAuth({ projectRoot, defaultsRoot, dryRun: true })

    expect(result.written.length).toBe(AUTH_PAGES.length + AUTH_COMPONENTS.length + AUTH_STARTER_FILES.length + AUTH_ACTIONS.length)
    expect(result.configured).toEqual(['.env'])
    expect(readFileSync(join(projectRoot, '.env'), 'utf-8')).toBe('APP_NAME=Minimal\n')
    expect(existsSync(join(projectRoot, 'app'))).toBeFalse()
    expect(existsSync(join(projectRoot, 'resources'))).toBeFalse()
  })
})
