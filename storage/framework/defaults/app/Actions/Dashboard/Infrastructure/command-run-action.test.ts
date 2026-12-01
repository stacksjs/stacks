import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import CommandIndexAction from './CommandIndexAction'
import CommandRunAction from './CommandRunAction'

/**
 * The Commands page's run endpoint, against a project whose one command is
 * `hello` and whose `./buddy` echoes what it is asked to run.
 */
const root = mkdtempSync(join(tmpdir(), 'stacks-command-run-action-'))
const originalCwd = process.cwd()
const originalEnv = { APP_ENV: process.env.APP_ENV, APP_URL: process.env.APP_URL, NODE_ENV: process.env.NODE_ENV }

const developer = { id: 1, email: 'developer@example.com' }

function request(body: Record<string, unknown>, user: unknown = developer): any {
  return { get: (key: string) => body[key], user: async () => user ?? undefined }
}

async function run(body: Record<string, unknown>, user: unknown = developer): Promise<{ status: number, json: any }> {
  const result = await (CommandRunAction as any).handle(request(body, user))
  return { status: result.status, json: await result.json() }
}

function deployment(env: 'local' | 'production'): void {
  process.env.APP_ENV = env
  process.env.APP_URL = env === 'local' ? 'http://localhost:3000' : 'https://example.com'
}

beforeAll(() => {
  mkdirSync(join(root, 'app/Commands'), { recursive: true })
  writeFileSync(join(root, 'app/Commands/Hello.ts'), [
    'import { defineCommand } from \'@stacksjs/cli\'',
    'export default defineCommand((cli) => {',
    '  cli.command(\'hello\', \'Say hello\').option(\'--loud\', \'Shout it\').action(() => {})',
    '})',
    '',
  ].join('\n'))
  writeFileSync(join(root, 'buddy'), '#!/bin/sh\nprintf "%s|" "$@"\n')
  chmodSync(join(root, 'buddy'), 0o755)
  process.chdir(root)
})

afterEach(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

afterAll(() => {
  process.chdir(originalCwd)
  rmSync(root, { recursive: true, force: true })
})

describe('running a command from the dashboard', () => {
  test('nobody signed in, nothing runs, even locally', async () => {
    deployment('local')
    const refused = await run({ name: 'hello', arguments: '' }, null)
    expect(refused.status).toBe(401)
    expect(refused.json.message).toBe('Sign in to the dashboard to run commands.')
  })

  test('the route keeps auth on a local deployment', () => {
    const routes = readFileSync(join(import.meta.dir, '../../../../routes/dashboard-api.ts'), 'utf8')
    const line = routes.split('\n').find(entry => entry.includes('Infrastructure/CommandRunAction'))
    expect(line).toContain('authenticatedGuard(route.post(\'/source/commands/run\'')
    expect(line).not.toMatch(/(?<!authenticated)guard\(route/)
  })

  test('a hosted dashboard refuses, to anyone, and the inventory says why', async () => {
    deployment('production')
    const refused = await run({ name: 'hello', arguments: '' })
    expect(refused.status).toBe(403)
    expect(refused.json.message).toContain('only when it runs locally')
    const inventory = await (CommandIndexAction as any).handle()
    expect(inventory.run).toEqual({ allowed: false, reason: expect.stringContaining('only when it runs locally') })
    expect(inventory.items.map((item: { name: string }) => item.name)).toEqual(['hello'])
  })

  test('locally, a listed command runs with its arguments as separate words', async () => {
    deployment('local')
    const inventory = await (CommandIndexAction as any).handle()
    expect(inventory.run).toEqual({ allowed: true, reason: null })
    const ran = await run({ name: 'hello', arguments: '--loud "Ada Lovelace" $(id)' })
    expect(ran.status).toBe(200)
    expect(ran.json).toMatchObject({ command: 'hello', args: ['--loud', 'Ada Lovelace', '$(id)'], exitCode: 0, stdout: 'hello|--loud|Ada Lovelace|$(id)|', timedOut: false })
  })

  test('only the commands the inventory lists can run', async () => {
    deployment('local')
    const ran = await run({ name: 'rm', arguments: '-rf /' })
    expect(ran.status).toBe(404)
    expect(ran.json.message).toBe('rm is not one of this application\'s commands.')
  })

  test('arguments that do not parse are refused with the reason', async () => {
    deployment('local')
    const ran = await run({ name: 'hello', arguments: '--name "Ada' })
    expect(ran.status).toBe(422)
    expect(ran.json.errors.arguments).toContain('Close the double quote')
    expect((await run({ name: '' })).status).toBe(422)
  })
})
