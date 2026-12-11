/**
 * `buddy deploy` reads `.env.<environment>` twice over: for itself (the SSH
 * identity, the cloud provider token, the DNS provider keys) and for the app
 * (everything the running process needs). It used to ship the whole file as
 * every site's `.env` on the box, so the credentials only the deploy uses sat
 * in the runtime environment of a process that never reads them - on a shared
 * box, one compromised tenant away from the key that deploys to it.
 *
 * Deploy-only keys stay on the machine that deploys.
 */

import { describe, expect, it } from 'bun:test'
import { mergeSiteDeployEnv } from '../src/commands/deploy'
import { DEPLOY_ONLY_ENV_KEYS, deployOnlyEnvOptions, partitionDeployOnlyEnv } from '../src/deploy-only-env'
import { splitFlyEnv } from '../src/commands/deploy-fly'

const resolved = {
  APP_NAME: 'hqorgs',
  APP_KEY: 'base64:runtime',
  AWS_ACCESS_KEY_ID: 'AKIA-runtime-mail',
  AWS_SECRET_ACCESS_KEY: 'runtime-mail-secret',
  DEPLOY_SSH_KEY: '-----BEGIN OPENSSH PRIVATE KEY-----',
  HCLOUD_TOKEN: 'hcloud',
  HETZNER_API_TOKEN: 'hcloud-alias',
  PORKBUN_API_KEY: 'pk1',
  PORKBUN_SECRET_KEY: 'sk1',
  CLOUDFLARE_API_TOKEN: 'cf',
  GODADDY_API_KEY: 'gd',
  GODADDY_API_SECRET: 'gd-secret',
  FLY_API_TOKEN: 'fly',
}

const DEPLOY_ONLY_IN_FIXTURE = [
  'DEPLOY_SSH_KEY',
  'HCLOUD_TOKEN',
  'HETZNER_API_TOKEN',
  'PORKBUN_API_KEY',
  'PORKBUN_SECRET_KEY',
  'CLOUDFLARE_API_TOKEN',
  'GODADDY_API_KEY',
  'GODADDY_API_SECRET',
  'FLY_API_TOKEN',
]

describe('deploy-only env keys', () => {
  it('the built-in list covers the deploy identity, the cloud provider and the DNS providers', () => {
    for (const key of DEPLOY_ONLY_IN_FIXTURE)
      expect(DEPLOY_ONLY_ENV_KEYS).toContain(key)
  })

  it('leaves AWS credentials alone: the running app sends mail and reads buckets with them', () => {
    expect(DEPLOY_ONLY_ENV_KEYS).not.toContain('AWS_ACCESS_KEY_ID')
    expect(DEPLOY_ONLY_ENV_KEYS).not.toContain('AWS_SECRET_ACCESS_KEY')
  })

  it('holds back the deploy\'s own AWS key, which the server never needs', () => {
    const { runtime, deployOnly } = partitionDeployOnlyEnv({ AWS_ACCESS_KEY_ID: 'box', DEPLOY_AWS_ACCESS_KEY_ID: 'deploy', DEPLOY_AWS_SECRET_ACCESS_KEY: 'deploy-secret' })
    expect(runtime).toEqual({ AWS_ACCESS_KEY_ID: 'box' })
    expect(deployOnly.sort()).toEqual(['DEPLOY_AWS_ACCESS_KEY_ID', 'DEPLOY_AWS_SECRET_ACCESS_KEY'])
  })

  it('splits an env map into what the app runs with and what only the deploy uses', () => {
    const { runtime, deployOnly } = partitionDeployOnlyEnv(resolved)

    expect(Object.keys(runtime).sort()).toEqual(['APP_KEY', 'APP_NAME', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'])
    expect(deployOnly.sort()).toEqual([...DEPLOY_ONLY_IN_FIXTURE].sort())
  })

  it('an app adds its own keys, and keeps a built-in one its running code needs', () => {
    const { runtime, deployOnly } = partitionDeployOnlyEnv(
      { ...resolved, SENTRY_RELEASE_TOKEN: 'ci-only' },
      { keys: ['SENTRY_RELEASE_TOKEN'], keep: ['CLOUDFLARE_API_TOKEN'] },
    )

    expect(runtime.SENTRY_RELEASE_TOKEN).toBeUndefined()
    expect(deployOnly).toContain('SENTRY_RELEASE_TOKEN')
    expect(runtime.CLOUDFLARE_API_TOKEN).toBe('cf')
    expect(deployOnly).not.toContain('CLOUDFLARE_API_TOKEN')
  })

  it('reads the option from config/cloud.ts and ignores anything that is not a key name', () => {
    expect(deployOnlyEnvOptions({ deployOnlyEnv: { keys: ['A_TOKEN', '', 7, ' B_TOKEN '], keep: ['HCLOUD_TOKEN'] } }))
      .toEqual({ keys: ['A_TOKEN', 'B_TOKEN'], keep: ['HCLOUD_TOKEN'] })
    expect(deployOnlyEnvOptions({ deployOnlyEnv: ['A_TOKEN'] })).toEqual({ keys: ['A_TOKEN'], keep: [] })
    expect(deployOnlyEnvOptions(undefined)).toEqual({ keys: [], keep: [] })
    expect(deployOnlyEnvOptions({ deployOnlyEnv: 'nonsense' })).toEqual({ keys: [], keep: [] })
  })
})

describe('mergeSiteDeployEnv keeps deploy-only keys off the box', () => {
  it('ships none of them in a site\'s .env', () => {
    const merged = mergeSiteDeployEnv({ main: { root: '.', start: 'bun serve', port: 3000 } }, resolved)

    for (const key of DEPLOY_ONLY_IN_FIXTURE)
      expect(merged.main.env[key]).toBeUndefined()
    expect(merged.main.env.APP_KEY).toBe('base64:runtime')
    expect(merged.main.env.AWS_ACCESS_KEY_ID).toBe('AKIA-runtime-mail')
  })

  it('honours the app\'s own additions and exemptions', () => {
    const merged = mergeSiteDeployEnv(
      { main: { root: '.', start: 'bun serve', port: 3000 } },
      { ...resolved, SENTRY_RELEASE_TOKEN: 'ci-only' },
      { keys: ['SENTRY_RELEASE_TOKEN'], keep: ['CLOUDFLARE_API_TOKEN'] },
    )

    expect(merged.main.env.SENTRY_RELEASE_TOKEN).toBeUndefined()
    expect(merged.main.env.CLOUDFLARE_API_TOKEN).toBe('cf')
    expect(merged.main.env.HCLOUD_TOKEN).toBeUndefined()
  })

  it('a site that sets one explicitly in its own env still gets it', () => {
    const merged = mergeSiteDeployEnv(
      { ops: { root: '.', start: 'bun ops', port: 3010, env: { HCLOUD_TOKEN: 'read-only-token' } } },
      resolved,
    )

    expect(merged.ops.env.HCLOUD_TOKEN).toBe('read-only-token')
    expect(merged.ops.env.DEPLOY_SSH_KEY).toBeUndefined()
  })

  it('keeps the Porkbun keys on the one site whose wildcard certificate renews with them', () => {
    // ts-cloud's renewal unit reads PORKBUN_API_KEY / PORKBUN_SECRET_KEY from
    // the shared .env of the site that declares the wildcard alias, and from
    // nowhere else.
    const merged = mergeSiteDeployEnv({
      main: { root: '.', start: 'bun serve', port: 3000, domain: 'example.com', aliases: ['*.example.com'] },
      api: { root: '.', start: 'bun api', port: 3008, domain: 'api.example.com', aliases: ['api2.example.com'] },
    }, resolved)

    expect(merged.main.env.PORKBUN_API_KEY).toBe('pk1')
    expect(merged.main.env.PORKBUN_SECRET_KEY).toBe('sk1')
    expect(merged.main.env.HCLOUD_TOKEN).toBeUndefined()
    expect(merged.main.env.DEPLOY_SSH_KEY).toBeUndefined()
    expect(merged.api.env.PORKBUN_API_KEY).toBeUndefined()
    expect(merged.api.env.PORKBUN_SECRET_KEY).toBeUndefined()
  })
})

describe('Fly secrets', () => {
  it('a Fly deploy does not store its own API token, or any other deploy-only key, as an app secret', () => {
    const { secrets, env } = splitFlyEnv(partitionDeployOnlyEnv(resolved).runtime, 'production')
    const shipped = { ...secrets, ...env }

    for (const key of DEPLOY_ONLY_IN_FIXTURE)
      expect(shipped[key]).toBeUndefined()
  })
})
