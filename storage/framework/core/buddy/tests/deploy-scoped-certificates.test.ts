import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gatewayHostnames } from '@stacksjs/ts-cloud'
import { publicationEnvironment } from '../../actions/tests/helpers/publication-environment'
import { resolveScopedCertificateHostnames, shipBoxRelease } from '../src/commands/deploy'

interface ScopedRunCapture {
  provisionCalls: Array<{ holdPublicTls?: boolean, deferInitialCertificateIssuance?: boolean }>
  deployCalls: Array<{
    holdPublicTls?: boolean
    deferInitialCertificateIssuance?: boolean
    deploySites: string[]
    rpxSites: string[]
  }>
  renewCalls: Array<{
    deploySites: string[]
    rpxSites: string[]
    domains?: string[]
  }>
}

async function runDeployScenario(options: {
  onlySite?: string
  holdPublicTls?: boolean
  withScopedHelper?: boolean
  autoWww?: boolean
}): Promise<ScopedRunCapture> {

  const checkout = resolve(import.meta.dir, '../../../../..')
  const root = mkdtempSync(join(tmpdir(), 'stacks-scoped-certs-'))

  try {
    mkdirSync(join(root, 'config'))
    writeFileSync(join(root, 'package.json'), '{"name":"scoped-cert-fixture"}')
    writeFileSync(join(root, '.env.production'), 'APP_ENV=production\n')
    writeFileSync(join(root, 'capture.ts'), `
import { mock } from 'bun:test'
import * as processes from 'node:child_process'
import * as cloud from ${JSON.stringify(join(checkout, 'node_modules/@stacksjs/ts-cloud/dist/index.js'))}

const execLocal = processes.execSync
mock.module('node:child_process', () => ({
  ...processes,
  execSync(command, opts) {
    if (command.startsWith('tar '))
      return execLocal(command, opts)
    if (command.startsWith('git '))
      return Buffer.from('abc1234')
    if (command.startsWith('ssh '))
      return ''
    throw new Error('Unexpected external process: ' + command)
  },
  execFileSync(file, args, opts) {
    if (file === 'ssh')
      return ''
    if (file === 'git')
      return Buffer.from('abc1234')
    if (file === 'tar')
      return execLocal([file, ...(args ?? [])].join(' '), opts)
    throw new Error('Unexpected external process: ' + file)
  },
}))
mock.module('@stacksjs/ts-cloud', () => ({
  ...cloud,
  sshExecOrThrow: async () => '',
}))
globalThis.fetch = async () => {
  throw new Error('No external network requests allowed in unit fixture')
}

const { overridesReady } = await import('@stacksjs/config/overrides')
await overridesReady
const { runSshDeploy } = await import(${JSON.stringify(join(checkout, 'storage/framework/core/buddy/src/commands/deploy.ts'))})

const provisionCalls = []
const deployCalls = []
const renewCalls = []

const driver = {
  provisionComputeInfrastructure: async (req) => {
    provisionCalls.push({
      holdPublicTls: req.holdPublicTls,
      deferInitialCertificateIssuance: req.deferInitialCertificateIssuance,
    })
    return { appPublicIp: '203.0.113.42', deployStoragePath: '/var/ts-cloud/staging' }
  },
  getComputeOutputs: async () => ({ appPublicIp: '203.0.113.42', deployStoragePath: '/var/ts-cloud/staging' }),
  findComputeTargets: async () => [{ id: 'box-1', publicIp: '203.0.113.42' }],
  uploadRelease: async () => ({ artifactRef: '/var/ts-cloud/staging/release.tar.gz' }),
  runRemoteDeploy: async () => ({ success: true, instanceCount: 1, perInstance: [{ instanceId: 'box-1', status: 'Success', output: '' }] }),
}

const sites = {
  main: { start: 'bun run start', port: 3000, domain: 'app.example.test' },
  api: { start: 'bun run api', port: 3001, domain: 'api.example.test', aliases: ['edge.example.test'] },
}

const autoWww = ${options.autoWww === undefined ? 'undefined' : JSON.stringify(options.autoWww)}

await runSshDeploy({
  environment: 'production',
  tsCloudConfig: {
    project: { name: 'ScopedFixture', slug: 'scoped-fixture' },
    cloud: { provider: 'ssh' },
    ssh: { publishDns: true, publicIp: '203.0.113.42' },
    ...(autoWww !== undefined ? { infrastructure: { compute: { proxy: { autoWww } } } } : {}),
    sites,
  },
  provider: 'ssh',
  sshTarget: { host: '203.0.113.42', user: 'root', port: 22 },
  verbose: false,
  docker: false,
  onlySite: ${options.onlySite ? JSON.stringify(options.onlySite) : 'undefined'},
  holdPublicTls: ${options.holdPublicTls === true ? 'true' : 'false'},
  createCloudDriver: () => driver,
  deployAllComputeSites: async (req) => {
    deployCalls.push({
      holdPublicTls: req.holdPublicTls,
      deferInitialCertificateIssuance: req.deferInitialCertificateIssuance,
      deploySites: Object.keys(req.config?.sites ?? {}).sort(),
      rpxSites: Object.keys(req.rpxConfig?.sites ?? {}).sort(),
    })
    return true
  },
  renewRpxCertificates: async (req) => {
    renewCalls.push({
      deploySites: Object.keys(req.config?.sites ?? {}).sort(),
      rpxSites: Object.keys(req.rpxConfig?.sites ?? {}).sort(),
      domains: req.domains,
    })
    return true
  },
  scopedCertificateHostnames: ${options.withScopedHelper ? 'cloud.gatewayHostnames' : 'undefined'},
  resolveSiteKind: cloud.resolveSiteKind,
  shipsARelease: cloud.shipsARelease,
})

await Bun.write('capture.json', JSON.stringify({ provisionCalls, deployCalls, renewCalls }))
`)

    const child = Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        '--tsconfig-override',
        join(checkout, 'storage/framework/tsconfig.framework.json'),
        join(root, 'capture.ts'),
      ],
      {
        cwd: root,
        env: { ...publicationEnvironment(), TS_CLOUD_GITHUB_DEPLOYMENTS: '0', TS_CLOUD_SSH_PUBLISH_DNS: '1' },
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 30_000,
      },
    )
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(code, stdout + stderr).toBe(0)
    return JSON.parse(readFileSync(join(root, 'capture.json'), 'utf8')) as ScopedRunCapture
  }
  finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe('single-site scoped certificate issuance', () => {
  it('enables scoped hostnames only when ts-cloud advertises both TLS hold and scoped issuance v1', () => {
    const fakeRenew = async () => true
    expect(resolveScopedCertificateHostnames({
      RPX_PUBLIC_TLS_HOLD_VERSION: 1,
      RPX_SCOPED_CERTIFICATE_ISSUANCE_VERSION: 1,
      renewRpxCertificates: fakeRenew,
      gatewayHostnames,
    })).toBe(gatewayHostnames)

    expect(resolveScopedCertificateHostnames({
      RPX_PUBLIC_TLS_HOLD_VERSION: 1,
      renewRpxCertificates: fakeRenew,
      gatewayHostnames,
    })).toBeUndefined()

    expect(resolveScopedCertificateHostnames({
      RPX_SCOPED_CERTIFICATE_ISSUANCE_VERSION: 1,
      renewRpxCertificates: fakeRenew,
      gatewayHostnames,
    })).toBeUndefined()
  })

  it('forwards deferInitialCertificateIssuance through shipBoxRelease while keeping full rpxConfig', async () => {
    const captured: Array<Record<string, unknown>> = []
    const sites = {
      main: { domain: 'app.example.test', start: 'bun run start', port: 3000 },
      api: { domain: 'api.example.test', start: 'bun run api', port: 3001 },
    }
    const tarballs = new Map([['api', '/tmp/api.tar.gz']])

    await shipBoxRelease({
      deployAllComputeSites: (async (req: Record<string, unknown>) => {
        captured.push(req)
        return true
      }) as never,
      driver: {},
      tsCloudConfig: { project: { slug: 'acme' }, cloud: { provider: 'ssh' }, sites },
      sites,
      onlySite: 'api',
      environment: 'production',
      sha: 'abc1234',
      holdPublicTls: false,
      deferInitialCertificateIssuance: true,
      tarballs,
      logger: { info: () => {}, warn: () => {}, error: () => {}, step: () => {}, success: () => {} },
    })

    expect(captured).toHaveLength(1)
    expect(captured[0]?.deferInitialCertificateIssuance).toBe(true)
    expect(Object.keys((captured[0]?.config as { sites: Record<string, unknown> }).sites)).toEqual(['api'])
    expect(Object.keys((captured[0]?.rpxConfig as { sites: Record<string, unknown> }).sites).sort()).toEqual(['api', 'main'])
  })

  it('defers bootstrap issuance and scopes post-DNS renewal domains on --site deploys', async () => {
    const capture = await runDeployScenario({
      onlySite: 'api',
      withScopedHelper: true,
      autoWww: false,
    })

    expect(capture.provisionCalls).toEqual([{ holdPublicTls: false, deferInitialCertificateIssuance: true }])
    expect(capture.deployCalls).toEqual([{
      holdPublicTls: false,
      deferInitialCertificateIssuance: true,
      deploySites: ['api'],
      rpxSites: ['api', 'main'],
    }])
    expect(capture.renewCalls).toHaveLength(1)
    expect(capture.renewCalls[0]?.deploySites).toEqual(['api'])
    expect(capture.renewCalls[0]?.rpxSites).toEqual(['api', 'main'])
    expect(capture.renewCalls[0]?.domains).toEqual(['api.example.test', 'edge.example.test'])
  }, 30_000)

  it('keeps full deploys and older ts-cloud builds on the unscoped certificate flow', async () => {
    const fullDeploy = await runDeployScenario({
      withScopedHelper: true,
      autoWww: false,
    })
    expect(fullDeploy.provisionCalls).toEqual([{ holdPublicTls: false, deferInitialCertificateIssuance: false }])
    expect(fullDeploy.deployCalls[0]?.deferInitialCertificateIssuance).toBe(false)
    expect(fullDeploy.renewCalls[0]?.domains).toBeUndefined()

    const legacyDriver = await runDeployScenario({
      onlySite: 'api',
      withScopedHelper: false,
      autoWww: false,
    })
    expect(legacyDriver.provisionCalls).toEqual([{ holdPublicTls: false, deferInitialCertificateIssuance: false }])
    expect(legacyDriver.deployCalls[0]?.deferInitialCertificateIssuance).toBe(false)
    expect(legacyDriver.renewCalls[0]?.domains).toBeUndefined()

    const heldTls = await runDeployScenario({
      onlySite: 'api',
      holdPublicTls: true,
      withScopedHelper: true,
    })
    expect(heldTls.provisionCalls).toEqual([{ holdPublicTls: true, deferInitialCertificateIssuance: false }])
    expect(heldTls.deployCalls[0]?.deferInitialCertificateIssuance).toBe(false)
    expect(heldTls.renewCalls).toEqual([])
  }, 45_000)
})
