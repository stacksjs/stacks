import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let project: string

beforeAll(() => {
  project = mkdtempSync(join(tmpdir(), 'stacks-deploy-state-'))
  mkdirSync(join(project, 'config'))
  writeFileSync(join(project, 'bunfig.toml'), '# no preload\n')
  writeFileSync(join(project, 'config/cloud.ts'), `export const tsCloud = {
  project: { name: 'acme', slug: 'acme', region: 'us-east-1' },
  mode: 'serverless',
  environments: { production: { type: 'production' }, staging: { type: 'staging' } },
  infrastructure: { containers: { api: { port: 3000 } } },
}
export default {}
`)
})

afterAll(() => rmSync(project, { recursive: true, force: true }))

async function run(action: 'deploy' | 'undeploy', answer: 'missing' | 'running' | 'expired'): Promise<{ calls: string[], error?: string, runsImage: boolean }> {
  const child = Bun.spawn([process.execPath, `--config=${join(project, 'bunfig.toml')}`, '--no-env-file', join(import.meta.dir, 'fixtures/deploy-stack.ts'), action, answer], {
    cwd: project,
    env: { ...process.env, APP_ENV: 'staging', AWS_REGION: '', AWS_ACCOUNT_ID: '123456789012' },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  const line = stdout.trim().split('\n').reverse().find(candidate => candidate.startsWith('{"calls"'))
  if (code !== 0 || !line)
    throw new Error(`fixture exited ${code}\n${stdout}\n${stderr}`)
  return JSON.parse(line)
}

describe('deploying a stack', () => {
  test('creates it when there is none, running the pushed image, and empties no bucket', async () => {
    const result = await run('deploy', 'missing')
    expect(result.error).toBeUndefined()
    expect(result.calls).toEqual(['create acme-staging-cloud'])
    expect(result.runsImage).toBe(true)
  }, 60_000)

  test('updates it when it is there', async () => {
    expect((await run('deploy', 'running')).calls).toEqual(['update acme-staging-cloud'])
  }, 60_000)

  test('touches nothing when AWS cannot be asked', async () => {
    const result = await run('deploy', 'expired')
    expect(result.calls).toEqual([])
    expect(result.error).toContain('security token')
  }, 60_000)
})

describe('removing a stack', () => {
  test('fails when AWS cannot be asked, instead of reporting nothing to remove', async () => {
    const result = await run('undeploy', 'expired')
    expect(result.calls).toEqual([])
    expect(result.error).toContain('security token')
  }, 60_000)

  test('is done when there is none', async () => {
    expect(await run('undeploy', 'missing')).toEqual({ calls: [], runsImage: false })
  }, 60_000)
})
