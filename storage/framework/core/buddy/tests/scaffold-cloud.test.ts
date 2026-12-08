import { afterAll, describe, expect, test } from 'bun:test'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { appIdentity } from '../src/scaffold-app'
import {
  applyProviderDeployWorkflow,
  applyProviderEnvExample,
  applyScaffoldProvider,
  cloudTemplatePath,
  parseScaffoldProvider,
  providerNextSteps,
  resolveScaffoldProvider,
  scaffoldProviders,
} from '../src/scaffold-cloud'

/**
 * `buddy new --provider` (stacksjs/stacks#3570): the scaffolded config/cloud.ts,
 * .env.example and deploy workflow follow the chosen provider, and omitting the
 * flag in a non-interactive shell produces what it always did.
 */
const repo = join(import.meta.dir, '../../../../..')
const read = (relative: string) => readFileSync(join(repo, relative), 'utf8')

/** A top-level section of a cloud template, from `  <key>: {` to its closing `  },`. */
function section(source: string, key: string): string {
  const start = source.indexOf(`\n  ${key}: {\n`)
  expect(start).toBeGreaterThan(-1)
  const end = source.indexOf('\n  },\n', start)
  return source.slice(start, end)
}

describe('choosing the provider', () => {
  test('parses the three providers and rejects anything else', () => {
    expect(scaffoldProviders).toEqual(['hetzner', 'aws', 'ssh'])
    expect(parseScaffoldProvider('AWS')).toBe('aws')
    expect(() => parseScaffoldProvider('gcp')).toThrow('hetzner, aws, ssh')
  })

  test('uses the flag, else prompts in a terminal, else keeps hetzner', async () => {
    const never = async () => {
      throw new Error('prompted')
    }
    expect(await resolveScaffoldProvider('ssh', { interactive: true, prompt: never })).toBe('ssh')
    expect(await resolveScaffoldProvider(undefined, { interactive: false, prompt: never })).toBe('hetzner')
    expect(await resolveScaffoldProvider(undefined, { interactive: true, prompt: async () => 'aws' })).toBe('aws')
  })

  test('prints next steps for each provider', () => {
    expect(providerNextSteps('aws').join(' ')).toContain('iamInstanceProfile')
    expect(providerNextSteps('aws').join(' ')).not.toContain('AmazonSSMManagedInstanceCore')
    expect(providerNextSteps('ssh').join(' ')).toContain('ssh.hosts')
    expect(providerNextSteps('hetzner').join(' ')).toContain('HCLOUD_TOKEN')
  })
})

describe('the provider templates', () => {
  const templates = Object.fromEntries(scaffoldProviders.map(provider => [provider, read(cloudTemplatePath(provider))]))

  test('each names its provider', () => {
    for (const provider of scaffoldProviders)
      expect(templates[provider]).toContain(`provider: '${provider}'`)
  })

  test('share the project, environments and sites sections verbatim', () => {
    for (const key of ['project', 'environments', 'sites']) {
      expect(section(templates.aws, key)).toBe(section(templates.hetzner, key))
      expect(section(templates.ssh, key)).toBe(section(templates.hetzner, key))
    }
  })

  test('the aws template is a server-mode config with the fields the driver reads', () => {
    expect(templates.aws).toContain('mode: \'server\'')
    expect(templates.aws).toContain('instanceType:')
  })

  // The deploy creates a role for the box that reaches this app's own releases
  // and nothing else in the account (stacksjs/stacks#3624). A profile named in
  // the template replaces that role, and the one it used to name had to be
  // made by hand, with a policy that reads every parameter in the account.
  test('the aws template leaves the box\'s role to the deploy', () => {
    const settings = templates.aws.split('\n').filter(line => !line.trim().startsWith('//')).join('\n')
    expect(settings).not.toContain('iamInstanceProfile')
    expect(templates.aws).not.toContain('AmazonSSMManagedInstanceCore')
  })
})

describe('scaffolding each provider', () => {
  const root = mkdtempSync(join(repo, 'storage/framework/core/buddy/tests/.scaffold-cloud-'))
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  function app(provider: string): string {
    const dir = join(root, provider)
    mkdirSync(join(dir, 'config'), { recursive: true })
    mkdirSync(join(dir, '.github/workflows'), { recursive: true })
    cpSync(join(repo, 'storage/framework/defaults/scaffold'), join(dir, 'storage/framework/defaults/scaffold'), { recursive: true })
    writeFileSync(join(dir, 'config/cloud.ts'), read('storage/framework/defaults/scaffold/config/cloud.ts'))
    writeFileSync(join(dir, '.env.example'), read('.env.example'))
    writeFileSync(join(dir, '.github/workflows/deploy.yml'), read('storage/framework/defaults/vcs/github/workflows/deploy.yml'))
    return dir
  }

  test('hetzner changes nothing', () => {
    const dir = app('hetzner')
    const before = readFileSync(join(dir, 'config/cloud.ts'), 'utf8')
    expect(applyScaffoldProvider(dir, 'hetzner', appIdentity(join(root, 'maps-app')))).toEqual([])
    expect(readFileSync(join(dir, 'config/cloud.ts'), 'utf8')).toBe(before)
  })

  test('aws writes an aws config, its env note and an SSH-free deploy workflow', () => {
    const dir = app('aws')
    const changed = applyScaffoldProvider(dir, 'aws', appIdentity(join(root, 'maps-app')))
    expect(changed).toEqual(['config/cloud.ts', '.env.example', '.github/workflows/deploy.yml'])

    const cloud = readFileSync(join(dir, 'config/cloud.ts'), 'utf8')
    expect(cloud).toContain('provider: \'aws\'')
    expect(cloud).not.toContain('__APP_SLUG__')

    const env = readFileSync(join(dir, '.env.example'), 'utf8')
    expect(env).toContain('AWS_ACCESS_KEY_ID=')
    expect(env).not.toContain('TS_CLOUD_SSH_HOST')
    expect(env).not.toContain('HCLOUD_TOKEN')

    const workflow = readFileSync(join(dir, '.github/workflows/deploy.yml'), 'utf8')
    expect(workflow).not.toContain('DEPLOY_SSH_KEY')
    expect(workflow).not.toContain('ssh-agent')
    expect(workflow).toContain('DOTENV_PRIVATE_KEY_PRODUCTION')
    expect(workflow).toContain('- name: Deploy\n')
  })

  test('ssh writes an ssh config and keeps the ssh env block and deploy key', () => {
    const dir = app('ssh')
    expect(applyScaffoldProvider(dir, 'ssh', appIdentity(join(root, 'maps-app')))).toEqual(['config/cloud.ts'])
    expect(readFileSync(join(dir, 'config/cloud.ts'), 'utf8')).toContain('provider: \'ssh\'')
    expect(readFileSync(join(dir, '.env.example'), 'utf8')).toContain('TS_CLOUD_SSH_HOST')
  })

  test('every scaffolded config/cloud.ts type-checks', () => {
    const files: string[] = []
    for (const provider of scaffoldProviders) {
      const dir = app(`typecheck-${provider}`)
      applyScaffoldProvider(dir, provider, appIdentity(join(root, 'maps-app')))
      files.push(join(dir, 'config/cloud.ts'))
    }
    const tsconfig = join(root, 'tsconfig.json')
    writeFileSync(tsconfig, JSON.stringify({
      extends: join(repo, 'storage/framework/tsconfig.defaults.json'),
      compilerOptions: { noEmit: true, rootDir: repo, tsBuildInfoFile: join(root, 'tsbuildinfo') },
      include: files,
    }))
    const result = Bun.spawnSync([process.execPath, 'x', '--bun', 'tsc', '-p', tsconfig, '--pretty', 'false'], { cwd: repo, stdout: 'pipe', stderr: 'pipe' })
    const output = `${result.stdout}${result.stderr}`.split('\n').filter(line => line.includes('error TS')).join('\n')
    expect(output).toBe('')
    expect(result.exitCode).toBe(0)
  }, 300_000)
})

describe('the env and workflow transforms', () => {
  test('leave the file alone for providers that need nothing different', () => {
    const env = read('.env.example')
    const workflow = read('storage/framework/defaults/vcs/github/workflows/deploy.yml')
    expect(applyProviderEnvExample(env, 'hetzner')).toBe(env)
    expect(applyProviderEnvExample(env, 'ssh')).toBe(env)
    expect(applyProviderDeployWorkflow(workflow, 'hetzner')).toBe(workflow)
    expect(applyProviderDeployWorkflow(workflow, 'ssh')).toBe(workflow)
  })

  test('fail loudly when the template they edit changes shape', () => {
    expect(() => applyProviderEnvExample('APP_NAME=x\n', 'aws')).toThrow('scaffold-cloud.ts')
    expect(() => applyProviderDeployWorkflow('name: Deploy\n', 'aws')).toThrow('scaffold-cloud.ts')
  })
})
