import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const projects: string[] = []
afterAll(() => projects.forEach(dir => rmSync(dir, { recursive: true, force: true })))

const ROUTER_SRC = join(import.meta.dir, '../src/stacks-router.ts')

async function loadAliasesInProject(files: Record<string, string>): Promise<{ aliases?: Record<string, string>, error?: string }> {
  const cwd = mkdtempSync(join(tmpdir(), 'stacks-router-defaults-cache-'))
  projects.push(cwd)
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true })
    writeFileSync(join(cwd, file), content)
  }

  const probe = `
    const { middlewareAliases } = await import(${JSON.stringify(ROUTER_SRC)})
    try {
      const aliases = await middlewareAliases()
      console.log('PROBE ' + JSON.stringify({ aliases }))
    }
    catch (error) {
      console.log('PROBE ' + JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
    }
    process.exit(0)
  `

  const child = Bun.spawn([process.execPath, '-e', probe], {
    cwd,
    env: { ...process.env, APP_ENV: 'test' },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const line = out.split('\n').find(text => text.startsWith('PROBE '))
  if (!line)
    throw new Error(`no probe output: ${out}${err}`)
  return JSON.parse(line.slice('PROBE '.length)) as { aliases?: Record<string, string>, error?: string }
}

describe('router frameworkDefaultsPath ignores Bun auto-install cache', () => {
  test('does not load stale @stacksjs/defaults from Bun install cache in an isolated project', async () => {
    const result = await loadAliasesInProject({
      'package.json': '{"name":"isolated-no-defaults"}',
      // Mirror partial vendored fixtures like dashboard-model-access.ts
      'storage/framework/defaults/app/Models/User.ts': 'export default {}\n',
    })

    expect(result.error).toBeUndefined()
    expect(result.aliases).toEqual({})
  }, 20_000)

  test('loads defaults aliases from an installed node_modules/@stacksjs/defaults package', async () => {
    const result = await loadAliasesInProject({
      'package.json': '{"name":"installed-defaults-app"}',
      'node_modules/@stacksjs/defaults/package.json': '{"name":"@stacksjs/defaults","version":"0.0.0"}',
      'node_modules/@stacksjs/defaults/app/Middleware.ts': "export default { 'installed-probe': 'InstalledProbe' }\n",
      'app/Middleware.ts': "export default { 'app-probe': 'AppProbe' }\n",
    })

    expect(result.error).toBeUndefined()
    expect(result.aliases).toEqual({
      'installed-probe': 'InstalledProbe',
      'app-probe': 'AppProbe',
    })
  }, 20_000)
})
