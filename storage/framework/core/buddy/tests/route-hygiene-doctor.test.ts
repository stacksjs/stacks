import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  checkAutoImportsParity,
  checkDependencyHygiene,
  checkNativeShimDuplication,
  checkRouteFileHygiene,
  checkTestSetupHygiene,
} from '../src/doctor-checks'

describe('checkRouteFileHygiene()', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'stacks-route-hygiene-'))
    mkdirSync(join(root, 'routes'), { recursive: true })
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  test('passes when route files use clean 1-line Action registrations', () => {
    writeFileSync(join(root, 'routes/api.ts'), `import { route } from '@stacksjs/router'

route.get('/projects', 'Actions/Projects/ListProjectsAction').middleware('auth')
route.post('/projects', 'Actions/Projects/CreateProjectAction').middleware('auth')
route.health({ app: 'bughq' })
`)

    const result = checkRouteFileHygiene({ cwd: root })
    expect(result.status).toBe('pass')
    expect(result.message).toContain('1 route file(s)')
  })

  test('warns on multi-line inline route handlers, commented-only files, and relative defaults imports', () => {
    writeFileSync(join(root, 'routes/projects.ts'), `import { route } from '@stacksjs/router'
import defaults from '../storage/framework/defaults/app/Routes'

route.post('/projects', async (request) => {
  const name = request.get('name')
  const a = 1
  const b = 2
  const c = 3
  const d = 4
  const e = 5
  return Response.json({ name, a, b, c, d, e, defaults })
})
`)
    writeFileSync(join(root, 'routes/users.ts'), `// import { route } from '@stacksjs/router'\n// route.get('/:id', () => 'demo')\n`)
    mkdirSync(join(root, 'app'), { recursive: true })
    writeFileSync(join(root, 'app/Routes.ts'), `import defaults from '../storage/framework/defaults/app/Routes'\nexport default defaults\n`)

    const result = checkRouteFileHygiene({ cwd: root })
    expect(result.status).toBe('warn')
    expect(result.message).toContain('routes/projects.ts')
    expect(result.message).toContain('1 multi-line inline handler(s)')
    expect(result.message).toContain('@stacksjs/defaults/*')
    expect(result.message).toContain('routes/users.ts')
    expect(result.message).toContain('app/Routes.ts')
  })

  test('warns on unthrottled public auth/password POST routes', () => {
    writeFileSync(join(root, 'routes/auth.ts'), `import { route } from '@stacksjs/router'
route.post('/forgot', 'Actions/Auth/ForgotPasswordAction').skipCsrf()
route.post('/reset', 'Actions/Auth/ResetPasswordAction').skipCsrf().rateLimit(5, 'minute')
`)
    const result = checkRouteFileHygiene({ cwd: root })
    expect(result.status).toBe('warn')
    expect(result.message).toContain('/forgot')
    expect(result.message).not.toContain('/reset')
  })
})

describe('checkTestSetupHygiene()', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'stacks-test-hygiene-'))
    mkdirSync(join(root, 'tests'), { recursive: true })
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  test('passes when tests/setup.ts uses bootTestEnvironment()', () => {
    writeFileSync(join(root, 'tests/setup.ts'), `import { bootTestEnvironment } from '@stacksjs/testing'\nawait bootTestEnvironment()\n`)
    expect(checkTestSetupHygiene({ cwd: root }).status).toBe('pass')
  })

  test('warns when tests/setup.ts calls legacy setupTestEnvironment()', () => {
    writeFileSync(join(root, 'tests/setup.ts'), `import { setupTestEnvironment } from '@stacksjs/testing'\nsetupTestEnvironment()\n`)
    const result = checkTestSetupHygiene({ cwd: root })
    expect(result.status).toBe('warn')
    expect(result.message).toContain('bootTestEnvironment')
  })
})

describe('checkDependencyHygiene()', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'stacks-dep-hygiene-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  test('passes when better-dx has no overlapping devDependencies and bunfig is hoisted', () => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      dependencies: { stacks: '^0.75.803' },
      devDependencies: { 'better-dx': '^0.2.0' },
    }))
    writeFileSync(join(root, 'bunfig.toml'), `[install]\nlinker = "hoisted"\n`)
    expect(checkDependencyHygiene({ cwd: root }).status).toBe('pass')
  })

  test('warns on better-dx overlap, catalog: protocol, and missing hoisted linker', () => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      dependencies: { foo: 'catalog:default' },
      devDependencies: { 'better-dx': '^0.2.0', 'pickier': '^0.4.0', 'typescript': '^5.8.0' },
    }))
    writeFileSync(join(root, 'bunfig.toml'), `[test]\npreload = ["./tests/setup.ts"]\n`)
    const result = checkDependencyHygiene({ cwd: root })
    expect(result.status).toBe('warn')
    expect(result.message).toContain('catalog:')
    expect(result.message).toContain('pickier')
    expect(result.message).toContain('linker = "hoisted"')
  })
})

describe('checkNativeShimDuplication()', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'stacks-shim-hygiene-'))
    mkdirSync(join(root, 'app/Support'), { recursive: true })
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  test('passes when no duplicated framework shims exist', () => {
    writeFileSync(join(root, 'app/Support/domain.ts'), `export function formatTitle(s: string) { return s.trim() }\n`)
    expect(checkNativeShimDuplication({ cwd: root }).status).toBe('pass')
  })

  test('warns on duplicated authCookie, signup-guard, and health shims even when comments mention the native API', () => {
    writeFileSync(join(root, 'app/Support/authCookie.ts'), `export function buildAuthCookie(t: string) { return t }\n`)
    writeFileSync(join(root, 'app/Support/signup-guard.ts'), `// Stacks ships nameContainsLink in @stacksjs/forms/spam\nexport function nameContainsLink(v: unknown) { return Boolean(v) }\n`)
    writeFileSync(join(root, 'app/Support/health.ts'), `// The framework ships route.health()\nexport async function healthResponse() { return new Response('ok') }\n`)

    const result = checkNativeShimDuplication({ cwd: root })
    expect(result.status).toBe('warn')
    expect(result.message).toContain('@stacksjs/auth/cookie')
    expect(result.message).toContain('@stacksjs/forms/spam')
    expect(result.message).toContain('route.health')
  })

  test('warns on duplicated resources/data/connect-return.ts', () => {
    mkdirSync(join(root, 'resources/data'), { recursive: true })
    writeFileSync(join(root, 'resources/data/connect-return.ts'), `export function connectReturn(next: unknown) { return String(next ?? '') }\n`)
    const result = checkNativeShimDuplication({ cwd: root })
    expect(result.status).toBe('warn')
    expect(result.message).toContain('@stacksjs/hq/connect-return')
  })
})

describe('checkAutoImportsParity()', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'stacks-auto-imports-parity-'))
    mkdirSync(join(root, 'storage/framework/auto-imports'), { recursive: true })
    mkdirSync(join(root, 'node_modules/@stacksjs/defaults/functions'), { recursive: true })
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  test('passes when all @stacksjs/defaults imports exist', () => {
    writeFileSync(join(root, 'node_modules/@stacksjs/defaults/functions/api.ts'), 'export const api = true\n')
    writeFileSync(join(root, 'storage/framework/auto-imports/functions.ts'), `export { api } from '@stacksjs/defaults/functions/api.ts'\n`)
    expect(checkAutoImportsParity({ cwd: root }).status).toBe('pass')
  })

  test('warns when generated auto-imports point at removed @stacksjs/defaults files', () => {
    writeFileSync(join(root, 'storage/framework/auto-imports/functions.ts'), `export { posts } from '@stacksjs/defaults/functions/cms/removed.ts'\n`)
    const result = checkAutoImportsParity({ cwd: root })
    expect(result.status).toBe('warn')
    expect(result.message).toContain('functions/cms/removed.ts')
    expect(result.message).toContain('./buddy generate')
  })
})
