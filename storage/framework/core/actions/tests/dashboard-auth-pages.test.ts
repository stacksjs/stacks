import { Database } from 'bun:sqlite'
import { afterAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const checkout = resolve(import.meta.dir, '../../../../..')
const dashboardEntry = join(checkout, 'storage/framework/core/actions/src/serve/dashboard.ts')
const projects: { directory: string, server: ReturnType<typeof Bun.spawn> }[] = []

/**
 * Start the production dashboard in a scratch project. `schema`, when given,
 * is the SQL its own SQLite database starts with.
 */
async function startDashboard(selfRegistration: boolean, schema?: string): Promise<string> {
  const directory = mkdtempSync(join(tmpdir(), 'stacks-dashboard-auth-pages-'))
  mkdirSync(join(directory, 'config'))
  mkdirSync(join(directory, 'storage/framework'), { recursive: true })
  symlinkSync(join(checkout, 'node_modules'), join(directory, 'node_modules'), 'junction')
  symlinkSync(join(checkout, 'storage/framework/defaults'), join(directory, 'storage/framework/defaults'), 'junction')
  writeFileSync(join(directory, 'package.json'), '{"name":"dashboard-auth-pages-test","private":true}')
  if (selfRegistration)
    writeFileSync(join(directory, 'config/dashboard.ts'), 'export default { selfRegistration: true }')
  const sqlitePath = join(directory, 'dashboard.sqlite')
  if (schema) {
    const sqlite = new Database(sqlitePath)
    sqlite.exec(schema)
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
      ...(schema ? { DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: sqlitePath } : {}),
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
  expect((await forgot.text()).includes('<title>Forgot Password - Stacks Admin Panel</title>')).toBe(true)

  const reset = await fetch(`${origin}/password/reset/example-token?email=user%40example.test`, { redirect: 'manual' })
  expect(reset.status).toBe(200)
  expect((await reset.text()).includes('<title>Reset Password - Stacks Admin Panel</title>')).toBe(true)

  const registration = await fetch(`${origin}/register`, { redirect: 'manual' })
  expect(registration.status).toBe(selfRegistration ? 200 : 302)
  if (selfRegistration) {
    expect((await registration.text()).includes('<title>Register - Stacks Admin Panel</title>')).toBe(true)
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
  const origin = await startDashboard(false, 'CREATE TABLE users (id INTEGER PRIMARY KEY)')
  const login = await fetch(`${origin}/login`)
  expect(login.status).toBe(200)
  const html = await login.text()
  expect(html.includes('This admin panel has no accounts yet.'), await Bun.file(join(projects.at(-1)!.directory, 'dashboard.log')).text()).toBe(true)
  expect(html.includes('buddy admin:setup')).toBe(true)
  expect(html.includes('name="password"')).toBe(false)
}, 45_000)

test('a sign-in the database cannot check answers 503, not the sign-in page', async () => {
  // The token table is a view that fails every read, the way a database that
  // is locked or restarting fails the lookup. The visitor may well be signed
  // in, so the sign-in page would be the wrong answer.
  const origin = await startDashboard(false, `
    CREATE TABLE users (id INTEGER PRIMARY KEY);
    CREATE TABLE oauth_access_tokens_kept (id INTEGER PRIMARY KEY, user_id INTEGER, oauth_client_id INTEGER, name TEXT, token TEXT, scopes TEXT, tokenable_type TEXT, tokenable_id INTEGER, revoked INTEGER, expires_at TEXT, created_at TEXT, updated_at TEXT);
    CREATE VIEW oauth_access_tokens AS SELECT * FROM oauth_access_tokens_kept WHERE abs(-9223372036854775808) > 0;
  `)
  const signedOut = await fetch(origin, { redirect: 'manual' })
  expect(signedOut.status).toBe(302)
  const page = await fetch(origin, { redirect: 'manual', headers: { cookie: 'auth-token=a-token-the-database-cannot-check' } })
  const log = await Bun.file(join(projects.at(-1)!.directory, 'dashboard.log')).text()
  expect(page.status, log).toBe(503)
  expect(page.headers.get('location')).toBeNull()
  expect(page.headers.get('retry-after')).toBe('5')
  expect(page.headers.get('cache-control')).toContain('no-store')
  expect(await page.text()).toContain('Reload the page to try again.')
}, 45_000)

test('a signed-in non-admin receives an HTML 403 page with a link to sign in with another account', async () => {
  const plainToken = 'non-admin-valid-browser-token'
  const tokenHash = new Bun.CryptoHasher('sha256').update(plainToken).digest('hex')
  const origin = await startDashboard(false, `
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email TEXT, password TEXT, disabled_at TEXT, password_change_required_at TEXT);
    INSERT INTO users (id, name, email, password) VALUES (1, 'Customer', 'customer@example.test', 'x');
    CREATE TABLE roles (id INTEGER PRIMARY KEY, name TEXT, guard_name TEXT, description TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE user_roles (user_id INTEGER, role_id INTEGER, scope_key TEXT DEFAULT '');
    CREATE TABLE oauth_clients (id INTEGER PRIMARY KEY, user_id INTEGER, name TEXT, secret TEXT, provider TEXT, redirect TEXT, personal_access_client INTEGER, password_client INTEGER, revoked INTEGER, created_at TEXT, updated_at TEXT);
    INSERT INTO oauth_clients (id, name, personal_access_client, password_client, revoked) VALUES (1, 'Personal Access', 1, 0, 0);
    CREATE TABLE oauth_access_tokens (id INTEGER PRIMARY KEY, user_id INTEGER, oauth_client_id INTEGER, name TEXT, token TEXT, scopes TEXT, oauth_grant_id TEXT, resources TEXT, audiences TEXT, workspace_id TEXT, tokenable_type TEXT, tokenable_id INTEGER, revoked INTEGER, expires_at TEXT, last_used_at TEXT, created_at TEXT, updated_at TEXT);
    INSERT INTO oauth_access_tokens (id, user_id, oauth_client_id, name, token, scopes, tokenable_type, tokenable_id, revoked, expires_at) VALUES (1, 1, 1, 'auth-token', '${tokenHash}', '["*"]', 'users', 1, 0, '2099-01-01 00:00:00');
  `)
  const htmlRes = await fetch(`${origin}/models/user`, {
    redirect: 'manual',
    headers: { cookie: `auth-token=${plainToken}`, accept: 'text/html' },
  })
  const log = await Bun.file(join(projects.at(-1)!.directory, 'dashboard.log')).text()
  expect(htmlRes.status, log).toBe(403)
  expect(htmlRes.headers.get('content-type')).toContain('text/html')
  expect(htmlRes.headers.get('cache-control')).toContain('no-store')
  const body = await htmlRes.text()
  expect(body).toContain('Access denied')
  expect(body).toContain('/login?next=%2Fmodels%2Fuser')

  const textRes = await fetch(`${origin}/models/user`, {
    redirect: 'manual',
    headers: { cookie: `auth-token=${plainToken}`, accept: 'application/json' },
  })
  expect(textRes.status).toBe(403)
  expect(await textRes.text()).toBe('Forbidden')
}, 45_000)
