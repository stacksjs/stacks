import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { deployAllComputeSites } from '@stacksjs/ts-cloud'
import { cloudFormationDeployProblem } from '@stacksjs/actions/deploy/mode'
import { shipBoxRelease } from '../src/commands/deploy'
import { driverBoxRemote, resolveDeployPipeline, resolveDeploymentMode } from '../src/commands/deploy-box-pipeline'

/**
 * AWS in server mode deploys the project, not a stub (stacksjs/stacks#3579).
 *
 * The deploy used to route AWS to CloudFormation, which provisioned an EC2
 * instance and installed a hardcoded subscribers API on it as
 * `stacks-api.service`. These tests drive the box pipeline with a fake AWS
 * driver and assert that what reaches the box is the project's own sites,
 * shipped through ts-cloud's real per-site deploy.
 */

interface UploadCall { remoteKey: string, localPath: string }

/** A fake of the public CloudDriver surface, named 'aws', that records what it is asked to do. */
function fakeAwsDriver() {
  const uploads: UploadCall[] = []
  const scripts: string[] = []
  const target = { id: 'i-0123456789abcdef0', publicIp: '203.0.113.10', status: 'running' }
  const driver = {
    name: 'aws' as const,
    usesCloudFormation: true,
    async provisionComputeInfrastructure() {
      return { appInstanceId: target.id, appPublicIp: target.publicIp, sshUser: 'ubuntu', deployStoragePath: '/var/ts-cloud/staging' }
    },
    async getComputeOutputs() {
      return { appInstanceId: target.id, appPublicIp: target.publicIp, deployBucketName: 'acme-production-deploy', deployStoragePath: '/var/ts-cloud/staging' }
    },
    async findComputeTargets() {
      return [target]
    },
    async uploadRelease(options: { localPath: string, remoteKey: string }) {
      uploads.push({ remoteKey: options.remoteKey, localPath: options.localPath })
      return { artifactRef: `s3://acme-production-deploy/${options.remoteKey}` }
    },
    async runRemoteDeploy(options: { targets: Array<{ id: string }>, commands: string[] }) {
      scripts.push(options.commands.join('\n'))
      return {
        success: true,
        instanceCount: options.targets.length || 1,
        perInstance: (options.targets.length ? options.targets : [target]).map(t => ({ instanceId: t.id, status: 'Success', output: '' })),
      }
    },
  }
  return { driver, uploads, scripts, target }
}

const silent = { info: () => {}, warn: () => {}, error: () => {}, step: () => {}, success: () => {} }

describe('aws server mode takes the box pipeline', () => {
  it('routes a server-mode aws config to the box, and only serverless to CloudFormation', () => {
    expect(resolveDeployPipeline('aws', resolveDeploymentMode({ mode: 'server' }))).toBe('box')
    // Unset mode is server, the default the deploy has always applied.
    expect(resolveDeployPipeline('aws', resolveDeploymentMode({}))).toBe('box')
    expect(resolveDeployPipeline('aws', resolveDeploymentMode({ mode: 'serverless' }))).toBe('cloudformation')
  })

  it('refuses a server-mode config on the CloudFormation path', () => {
    expect(cloudFormationDeployProblem('aws', 'server')).toContain('box pipeline')
    expect(cloudFormationDeployProblem('aws', 'serverless')).toBeUndefined()
  })
})

describe('shipping a release to an EC2 box with a fake aws driver', () => {
  let dir: string
  const previousUiDisable = process.env.TS_CLOUD_UI_DISABLE

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'stacks-aws-box-'))
    process.env.TS_CLOUD_UI_DISABLE = '1'
  })

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
    if (previousUiDisable === undefined)
      delete process.env.TS_CLOUD_UI_DISABLE
    else
      process.env.TS_CLOUD_UI_DISABLE = previousUiDisable
  })

  it('deploys the project\'s sites and nothing else', async () => {
    const { driver, uploads, scripts } = fakeAwsDriver()
    const sites = {
      main: { domain: 'maps.example.com', root: '.', start: 'bun run serve', port: 3000 },
      tiles: { domain: 'tiles.example.com', root: 'dist/tiles', deploy: 'server' as const },
    }
    const tarballs = new Map<string, string>()
    for (const name of Object.keys(sites)) {
      const path = join(dir, `${name}.tar.gz`)
      writeFileSync(path, 'release')
      tarballs.set(name, path)
    }

    const { ok, deployConfig } = await shipBoxRelease({
      deployAllComputeSites,
      driver,
      tsCloudConfig: {
        project: { name: 'Acme Maps', slug: 'acme', region: 'us-east-1' },
        cloud: { provider: 'aws' },
        mode: 'server',
        infrastructure: { compute: { server: { instanceType: 'm7g.xlarge' } } } as never,
        sites,
      },
      sites,
      environment: 'production',
      sha: 'abc1234',
      holdPublicTls: false,
      tarballs,
      logger: silent,
    })

    expect(ok).toBe(true)
    expect(Object.keys(deployConfig.sites ?? {}).sort()).toEqual(['main', 'tiles'])

    // Every uploaded release is one of the project's own tarballs.
    expect(uploads.length).toBeGreaterThan(0)
    for (const upload of uploads)
      expect([...tarballs.values()]).toContain(upload.localPath)
    expect(uploads.some(upload => upload.localPath === tarballs.get('main'))).toBe(true)

    // The box runs the project's start command as its own unit, and nothing
    // the old stub installed is anywhere in what was sent.
    const sent = scripts.join('\n')
    expect(sent).toContain('bun run serve')
    expect(sent).toContain('acme-main')
    expect(sent).not.toContain('stacks-api')
    expect(sent).not.toContain('subscribers')
  })

  it('ships only the named site on a --site deploy', async () => {
    const { driver, uploads } = fakeAwsDriver()
    const sites = {
      main: { domain: 'maps.example.com', root: '.', start: 'bun run serve', port: 3000 },
      api: { domain: 'api.example.com', root: '.', start: 'bun run api', port: 3001 },
    }
    const tarballs = new Map([['api', join(dir, 'api.tar.gz')]])
    writeFileSync(tarballs.get('api')!, 'release')

    const { ok, deployConfig, rpxConfig } = await shipBoxRelease({
      deployAllComputeSites,
      driver,
      tsCloudConfig: { project: { slug: 'acme' }, cloud: { provider: 'aws' }, sites },
      sites,
      onlySite: 'api',
      environment: 'production',
      sha: 'abc1234',
      holdPublicTls: false,
      tarballs,
      logger: silent,
    })

    expect(ok).toBe(true)
    expect(Object.keys(deployConfig.sites ?? {})).toEqual(['api'])
    // The gateway is still built from every site, so `main` keeps its route.
    expect(Object.keys(rpxConfig.sites ?? {}).sort()).toEqual(['api', 'main'])
    expect(uploads.map(upload => upload.localPath)).toEqual([tarballs.get('api')!])
  })
})

describe('the driver remote channel (SSM on AWS)', () => {
  it('sends commands to the instance through runRemoteDeploy and returns its output', async () => {
    const calls: Array<{ targets: Array<{ id: string }>, commands: string[] }> = []
    const remote = driverBoxRemote({
      async runRemoteDeploy(options) {
        calls.push(options)
        return { success: true, perInstance: [{ instanceId: 'i-1', status: 'Success', output: 'ready\n' }] }
      },
    }, { id: 'i-1', publicIp: '203.0.113.10' })

    expect(remote.channel).toBe('driver')
    expect(await remote.run('test -x /usr/local/bin/bun')).toBe('ready\n')
    expect(calls).toEqual([{ targets: [{ id: 'i-1', publicIp: '203.0.113.10' }], commands: ['test -x /usr/local/bin/bun'], comment: 'buddy deploy' }])
  })

  it('throws with the remote error so readiness polling can report it', async () => {
    const remote = driverBoxRemote({
      async runRemoteDeploy() {
        return { success: false, error: 'One or more SSM command invocations failed', perInstance: [{ instanceId: 'i-1', status: 'Failed', error: 'bun: not found' }] }
      },
    }, { id: 'i-1' })

    await expect(remote.run('bun --version')).rejects.toThrow('bun: not found')
  })

  it('throws when SSM has not registered the instance yet', async () => {
    const remote = driverBoxRemote({
      async runRemoteDeploy() {
        throw new Error('InvalidInstanceId: Instances not in a valid state for account')
      },
    }, { id: 'i-1' })

    await expect(remote.run('true')).rejects.toThrow('InvalidInstanceId')
  })

  it('names the instance profile when the box never answers', () => {
    const remote = driverBoxRemote({ runRemoteDeploy: async () => ({ success: true, perInstance: [] }) }, { id: 'i-1' }, 'EC2 instance')
    const message = remote.unreachableMessage({ waitSecs: 480, elapsedSecs: 481, detail: 'InvalidInstanceId' })
    expect(message).toContain('EC2 instance i-1')
    expect(message).toContain('iamInstanceProfile')
    // The agent's policy that reads no parameters, not the one that reads all of them.
    expect(message).toContain('AmazonSSMManagedEC2InstanceDefaultPolicy')
    expect(message).not.toContain('AmazonSSMManagedInstanceCore')
    expect(message).toContain('Last attempt: InvalidInstanceId')
  })
})
