import { Database } from 'bun:sqlite'
import { afterAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const checkout = resolve(import.meta.dir, '../../../../..')
const dashboardEntry = join(checkout, 'storage/framework/core/actions/src/serve/dashboard.ts')
const projects: { directory: string, server: ReturnType<typeof Bun.spawn> }[] = []

async function startDashboard(selfRegistration: boolean, emptyAccounts = false): Promise<string> {
  const directory = mkdtempSync(join(tmpdir(), 'stacks-dashboard-auth-pages-'))
  mkdirSync(join(directory, 'config'))
  mkdirSync(join(directory, 'storage/framework'), { recursive: true })
  symlinkSync(join(checkout, 'node_modules'), join(directory, 'node_modules'), 'junction')
  symlinkSync(join(checkout, 'storage/framework/defaults'), join(directory, 'storage/framework/defaults'), 'junction')
  writeFileSync(join(directory, 'package.json'), '{"name":"dashboard-auth-pages-test","private":true}')
  if (selfRegistration)
    writeFileSync(join(directory, 'config/dashboard.ts'), 'export default { selfRegistration: true }')
  const sqlitePath = join(directory, 'dashboard.sqlite')
  if (emptyAccounts) {
    const sqlite = new Database(sqlitePath)
    sqlite.exec('CREATE TABLE users (id INTEGER PRIMARY KEY)')
    sqlite.close()
    writeFileSync(join(directory, 'config/database.ts'), `export default { default: 'sqlite', connections: { sqlite: { database: ${JSON.stringify(sqlitePath)} } } }`)
  }

  const reservation = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
  const port = reservation.port!
  await reservation.stop(true)
  const origin = `http://127.0.0.1:${port}`
  const log = Bun.file(join(directory, 'dashboard.log'))
  const server = Bun.spawn([process.execPath, '--no-env-file', '--tsconfig-override', join(checkout, 'tsconfig.json'), dashboardEntry], {
    cwd: directory,
    env: {
      PATH: process.env.PATH,
      APP_ENV: 'production',
      NODE_ENV: 'production',
      PORT_DASHBOARD: String(port),
      STACKS_DEFAULT_ROUTES: 'auth,dashboard',
      ...(emptyAccounts ? { DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: sqlitePath } : {}),
    },
    stderr: log,
    stdout: log,
  })
  projects.push({ directory, server })

  const deadline = performance.now() + 30_000
  while (performance.now() < deadline && server.exitCode === null) {
    // Liveness here needs no auth view compilation. The test below verifies the pages.
    if (await fetch(`${origin}/`, { redirect: 'manual', signal: AbortSignal.timeout(1000) }).then(() => true, () => false))
      return origin
    await Bun.sleep(100)
  }
  throw new Error(await log.text())
}

afterAll(async () => {
  await Promise.all(projects.map(async ({ directory, server }) => {
    server.kill()
    await server.exited
    rmSync(directory, { recursive: true, force: true })
  }))
})

test.each([false, true])('dashboard sign-in links match the production gate (self-registration: %p)', async (selfRegistration) => {
  const origin = await startDashboard(selfRegistration)
  const login = await fetch(`${origin}/login`)
  expect(login.status).toBe(200)

  const loginLinks: string[] = []
  const rewriter = new HTMLRewriter().on('a[href]', {
    element(element) {
      loginLinks.push(element.getAttribute('href')!)
    },
  })
  await rewriter.transform(login).text()

  expect(loginLinks).toContain('/forgot-password')
  expect(loginLinks.includes('/register')).toBe(selfRegistration)

  const forgot = await fetch(`${origin}/forgot-password`, { redirect: 'manual' })
  expect(forgot.status).toBe(200)
  expect((await forgot.text()).includes('<title>Forgot Password - Stacks Dashboard</title>')).toBe(true)

  const reset = await fetch(`${origin}/password/reset/example-token?email=user%40example.test`, { redirect: 'manual' })
  expect(reset.status).toBe(200)
  expect((await reset.text()).includes('<title>Reset Password - Stacks Dashboard</title>')).toBe(true)

  const registration = await fetch(`${origin}/register`, { redirect: 'manual' })
  expect(registration.status).toBe(selfRegistration ? 200 : 302)
  if (selfRegistration) {
    expect((await registration.text()).includes('<title>Register - Stacks Dashboard</title>')).toBe(true)
  }
  else {
    expect(registration.headers.get('location')).toBe('/login?next=%2Fregister')
    const submission = await fetch(`${origin}/register`, { method: 'POST', redirect: 'manual' })
    expect(submission.status).toBe(404)
    expect(await submission.json()).toEqual({ message: 'Dashboard self-registration is disabled.' })
  }

  const privatePage = await fetch(origin, { redirect: 'manual' })
  expect(privatePage.status).toBe(302)
  expect(privatePage.headers.get('location')).toBe('/login?next=%2F')
}, 45_000)

test('an empty deployed dashboard shows the operator how to create its first account', async () => {
  const origin = await startDashboard(false, true)
  const login = await fetch(`${origin}/login`)
  expect(login.status).toBe(200)
  const html = await login.text()
  expect(html.includes('This dashboard has no accounts yet.'), await Bun.file(join(projects.at(-1)!.directory, 'dashboard.log')).text()).toBe(true)
  expect(html.includes('buddy dashboard:setup')).toBe(true)
  expect(html.includes('name="password"')).toBe(false)
}, 45_000)
