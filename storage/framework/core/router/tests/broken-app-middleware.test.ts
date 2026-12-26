import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createStacksRouter, provideMiddleware } from '../src'

const projects: string[] = []
afterAll(() => projects.forEach(dir => rmSync(dir, { recursive: true, force: true })))

async function inProject(files: Record<string, string>): Promise<{ aliases: unknown, status: number, ran: boolean }> {
  const cwd = mkdtempSync(join(tmpdir(), 'stacks-broken-middleware-'))
  projects.push(cwd)
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true })
    writeFileSync(join(cwd, file), content)
  }
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'fixtures/broken-app-middleware.ts')], { cwd, env: { ...process.env, APP_ENV: 'test' }, stdout: 'pipe', stderr: 'pipe' })
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  const line = out.split('\n').find(text => text.startsWith('REPORT '))
  if (!line)
    throw new Error(`no report: ${out}${err}`)
  return JSON.parse(line.slice('REPORT '.length))
}

describe('application middleware that does not load', () => {
  test('a broken app/Middleware.ts is an error, not an empty alias map', async () => {
    const report = await inProject({ 'app/Middleware.ts': 'import \'./does-not-exist\'\nexport default { staff: \'Staff\' }\n' })
    expect(report.aliases).toContain('Could not load the middleware aliases')
    expect(report.aliases).toContain('does-not-exist')
    expect(report).toMatchObject({ status: 500, ran: false })
  }, 30_000)

  test('a missing app/Middleware.ts is not', async () => {
    const report = await inProject({ 'package.json': '{}' })
    expect(typeof report.aliases).toBe('number')
  }, 30_000)

  test('a broken app/Middleware/<Name>.ts is not replaced by the framework default', async () => {
    const report = await inProject({ 'app/Middleware/Logger.ts': 'import \'../does-not-exist\'\nexport default { handle() {} }\n' })
    expect(report).toMatchObject({ status: 500, ran: false })
  }, 30_000)
})

describe('negated middleware', () => {
  async function statusOf(thrown: () => unknown): Promise<number> {
    provideMiddleware({ 'NegationProbe.ts': async () => ({ default: { handle: () => { throw thrown() } } }) })
    const router = createStacksRouter({ csrf: false })
    router.get('/unless', () => ({ ok: true })).middleware('!NegationProbe' as never)
    return (await router.handleRequest(new Request('http://localhost/unless', { headers: { accept: 'application/json' } }))).status
  }

  test('lets the request in only when the middleware refused, not when it failed', async () => {
    expect(await statusOf(() => Object.assign(new Error('no'), { status: 403 }))).toBe(200)
    expect(await statusOf(() => new Response(null, { status: 302, headers: { Location: '/' } }))).toBe(200)
    expect(await statusOf(() => new Response('down for maintenance', { status: 503 }))).toBe(200)
    expect(await statusOf(() => Object.assign(new Error('database unavailable'), { status: 503 }))).toBe(503)
    expect(await statusOf(() => new Error('undefined is not an object'))).toBe(500)
  })
})
